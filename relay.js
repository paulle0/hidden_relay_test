// The hidden relay: listens on rendezvous relays for requests and answers them.
"use strict";

const REQUEST_KIND = 24194;
const RESPONSE_KIND = 24195;
const MAX_CLOCK_DIFFERENCE = 120; // seconds
const HEARTBEAT = 60_000; // ms
// NIP-44 pads this to a content of about 55 kB, which fits the common 64 kB event limit.
const MAX_RESPONSE_BYTES = 40_000;
const MAX_EVENT_BYTES = MAX_RESPONSE_BYTES - 200; // leaves room for the response around it

const unixNow = () => Math.floor(Date.now() / 1000);
const byteLength = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

// "nrv1...": TLV with 0 = public key and 1 = rendezvous relay URL (repeated)
function encodeNrv(pubkey, urls) {
  const bytes = [0, 32, ...pubkey.match(/../g).map((hex) => parseInt(hex, 16))];
  for (const url of urls) bytes.push(1, url.length, ...new TextEncoder().encode(url));
  return NostrTools.nip19.encodeBytes("nrv", new Uint8Array(bytes));
}

// One rendezvous relay connection, which reconnects until it is closed.
class RendezvousConnection {
  constructor(url, pubkey, { onEvent, onStatus, onLog }) {
    Object.assign(this, { url, pubkey, onEvent, onStatus, onLog });
    this.retryDelay = 1000;
    this.connect();
  }

  connect() {
    this.onStatus(this.url, "connecting");
    let ws;
    try {
      ws = this.ws = new WebSocket(this.url);
    } catch (error) {
      // For example ws:// on a page served by https://
      this.onStatus(this.url, "failed");
      return this.onLog(`${this.url}: ${error.message}`);
    }
    this.alive = true;
    // Also covers a connection attempt that hangs.
    this.heartbeat = setInterval(() => {
      if (!this.alive || ws.readyState !== WebSocket.OPEN) return this.reconnect();
      this.alive = false;
      this.subscribe(); // the relay answers this at least with EOSE
    }, HEARTBEAT);
    ws.onopen = () => this.subscribe();
    ws.onclose = () => this.reconnect();
    ws.onmessage = ({ data }) => {
      this.alive = true;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!Array.isArray(message)) return;
      const [type, id, value, reason] = message;
      if (type === "EVENT") this.onEvent(value);
      else if (type === "EOSE") {
        this.retryDelay = 1000;
        this.onStatus(this.url, "listening");
      } else if (type === "OK" && value === false) this.onLog(`${this.url} rejected a response: ${reason}`);
      else if (type === "NOTICE") this.onLog(`${this.url}: ${id}`);
      else if (type === "CLOSED") {
        this.onLog(`${this.url} refused the subscription: ${value}`);
        this.onStatus(this.url, "refused");
      }
    };
  }

  subscribe() {
    const filter = { kinds: [REQUEST_KIND], "#p": [this.pubkey], since: unixNow() - MAX_CLOCK_DIFFERENCE };
    this.send(["REQ", "requests", filter]);
  }

  send(message) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  reconnect() {
    this.close();
    this.onStatus(this.url, "reconnecting");
    this.retry = setTimeout(() => this.connect(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
  }

  close() {
    clearInterval(this.heartbeat);
    clearTimeout(this.retry);
    if (!this.ws) return;
    this.ws.onopen = this.ws.onclose = this.ws.onmessage = null;
    this.ws.close();
    this.ws = null;
  }
}

class HiddenRelay {
  constructor({ secretKey, store, urls, whitelist, onStatus, onLog, onStored }) {
    Object.assign(this, { secretKey, store, whitelist: new Set(whitelist), onLog, onStored });
    this.pubkey = NostrTools.getPublicKey(secretKey);
    const onEvent = (event) =>
      this.handleRequest(event).catch((error) => onLog(`Could not handle a request: ${error.message}`));
    this.connections = urls.map((url) => new RendezvousConnection(url, this.pubkey, { onEvent, onStatus, onLog }));
  }

  stop() {
    this.stopped = true;
    this.connections.forEach((connection) => connection.close());
  }

  async handleRequest(request) {
    if (this.stopped || request?.kind !== REQUEST_KIND || !this.whitelist.has(request.pubkey)) return;
    if (Math.abs(unixNow() - request.created_at) > MAX_CLOCK_DIFFERENCE) return;
    if (!NostrTools.verifyEvent(request)) return;
    const recipients = request.tags.filter((tag) => tag[0] === "p");
    if (recipients.length !== 1 || recipients[0][1] !== this.pubkey) return;
    if (!(await this.store.claimRequest(request.id))) return;

    const from = NostrTools.nip19.npubEncode(request.pubkey).slice(0, 12) + "…";
    if (request.tags.find((tag) => tag[0] === "encryption")?.[1] !== "nip44_v2") {
      return this.onLog(`${from}: ignored a request without nip44_v2 encryption`);
    }
    const key = NostrTools.nip44.getConversationKey(this.secretKey, request.pubkey);
    const text = NostrTools.nip44.decrypt(request.content, key);

    let method = "";
    let responses;
    try {
      const call = JSON.parse(text);
      if (typeof call?.method === "string") method = call.method;
      const results = await this.run(method, call?.params ?? {});
      responses = results.map((result) => ({ result_type: method, result }));
      this.onLog(`${from}: ${method}`);
    } catch (error) {
      responses = [{ result_type: method, error: { code: "ERROR", message: error.message } }];
      this.onLog(`${from}: ${method || "request"} failed: ${error.message}`);
    }
    if (this.stopped) return;
    for (const response of responses) this.respond(request, key, response);
  }

  respond(request, key, response) {
    const event = NostrTools.finalizeEvent(
      {
        kind: RESPONSE_KIND,
        created_at: unixNow(),
        tags: [["p", request.pubkey], ["e", request.id]],
        content: NostrTools.nip44.encrypt(JSON.stringify(response), key),
      },
      this.secretKey,
    );
    const sent = this.connections.filter((connection) => connection.send(["EVENT", event]));
    if (!sent.length) this.onLog("Could not send a response: no rendezvous relay is connected");
  }

  // Returns the list of results; each one is sent as its own response event.
  async run(method, params) {
    if (method === "request_events") {
      if (!Array.isArray(params.filters)) throw new Error("params.filters must be an array");
      return this.split(await this.store.query(params.filters));
    }
    if (method === "publish_events") {
      if (!Array.isArray(params.events)) throw new Error("params.events must be an array");
      const results = [];
      for (const event of params.events) {
        const [accepted, message] = await this.publish(event);
        results.push({ id: typeof event?.id === "string" ? event.id : "", accepted, message });
      }
      this.onStored();
      return [{ results }];
    }
    throw new Error(`unknown method "${method}"`);
  }

  async publish(input) {
    if (!input || typeof input !== "object") return [false, "invalid: not an event"];
    const { id, pubkey, created_at, kind, tags, content, sig } = input;
    const event = { id, pubkey, created_at, kind, tags, content, sig };
    if (!Number.isInteger(kind) || kind < 0 || kind > 65535) return [false, "invalid: bad kind"];
    if (!Number.isSafeInteger(created_at) || created_at < 0) return [false, "invalid: bad created_at"];
    if (!NostrTools.verifyEvent(event)) return [false, "invalid: bad event id or signature"];
    if (kind >= 20000 && kind < 30000) return [false, "blocked: ephemeral events are not stored"];
    if (byteLength(event) > MAX_EVENT_BYTES) return [false, `invalid: event is larger than ${MAX_EVENT_BYTES} bytes`];
    try {
      return await this.store.put(event);
    } catch (error) {
      return [false, `error: ${error.message}`];
    }
  }

  split(events) {
    const parts = [[]];
    let size = 0;
    for (const event of events) {
      const bytes = byteLength(event) + 1;
      if (size + bytes > MAX_EVENT_BYTES + 1) {
        parts.push([]);
        size = 0;
      }
      parts.at(-1).push(event);
      size += bytes;
    }
    return parts.map((part, seq) => ({ seq, total: parts.length, events: part }));
  }
}
