// Event storage in IndexedDB. Each hidden relay identity has its own database.
"use strict";

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

const requestDone = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const txDone = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });

// NIP-01: replaceable and addressable events are stored once per address.
function eventAddress({ kind, pubkey, tags }) {
  if (kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000)) return `${kind}:${pubkey}:`;
  if (kind >= 30000 && kind < 40000) return `${kind}:${pubkey}:${tags.find((t) => t[0] === "d")?.[1] ?? ""}`;
}

// NIP-01 order: newest first, lowest id first when the timestamps are equal.
const newestFirst = (a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function checkFilter(filter) {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Error("filter must be an object");
  for (const [key, value] of Object.entries(filter)) {
    if (["ids", "authors", "kinds"].includes(key) || key[0] === "#") {
      if (!Array.isArray(value)) throw new Error(`filter field "${key}" must be an array`);
    } else if (["since", "until", "limit"].includes(key)) {
      if (!Number.isInteger(value) || value < 0) throw new Error(`filter field "${key}" must be a non-negative integer`);
    }
  }
}

class EventStore {
  static async open(pubkey) {
    const req = indexedDB.open(`hidden-relay-${pubkey}`, 1);
    req.onupgradeneeded = () => {
      const events = req.result.createObjectStore("events", { keyPath: "id" });
      events.createIndex("created_at", "created_at");
      events.createIndex("address", "address");
      req.result.createObjectStore("requests", { keyPath: "id" }).createIndex("time", "time");
    };
    const store = new EventStore();
    store.db = await requestDone(req);
    return store;
  }

  close() {
    this.db.close();
  }

  count() {
    return requestDone(this.db.transaction("events").objectStore("events").count());
  }

  // Returns true only the first time a request id is seen. As this is kept in the
  // database, it also holds across page reloads and several open tabs.
  async claimRequest(id) {
    const now = Math.floor(Date.now() / 1000);
    const tx = this.db.transaction("requests", "readwrite");
    const done = txDone(tx);
    const requests = tx.objectStore("requests");
    const isNew = !(await requestDone(requests.get(id)));
    if (isNew) requests.add({ id, time: now });
    const old = requests.index("time").openCursor(IDBKeyRange.upperBound(now - 600));
    old.onsuccess = () => {
      if (!old.result) return;
      old.result.delete();
      old.result.continue();
    };
    await done;
    return isNew;
  }

  // Stores a verified event. Returns [accepted, message] as in a NIP-01 OK message.
  async put(event) {
    const tx = this.db.transaction("events", "readwrite");
    const done = txDone(tx);
    const events = tx.objectStore("events");
    const address = eventAddress(event);
    let answer = [true, ""];
    if (await requestDone(events.get(event.id))) {
      answer = [true, "duplicate: already have this event"];
    } else {
      const current = address && (await requestDone(events.index("address").get(address)));
      if (current && newestFirst(current.event, event) < 0) {
        answer = [false, "replaced: have newer event"];
      } else {
        if (current) events.delete(current.id);
        const record = { id: event.id, created_at: event.created_at, event };
        if (address) record.address = address;
        events.put(record);
      }
    }
    await done;
    return answer;
  }

  async query(filters) {
    filters.forEach(checkFilter);
    const found = new Map();
    for (const filter of filters) {
      for (const event of await this.queryOne(filter)) found.set(event.id, event);
    }
    return [...found.values()].sort(newestFirst);
  }

  async queryOne(filter) {
    const { since = 0, until = Number.MAX_SAFE_INTEGER, limit = DEFAULT_LIMIT } = filter;
    const max = Math.min(limit, MAX_LIMIT);
    if (max === 0 || since > until) return [];
    const matches = [];
    const cursor = this.db
      .transaction("events")
      .objectStore("events")
      .index("created_at")
      .openCursor(IDBKeyRange.bound(since, until), "prev");
    await new Promise((resolve, reject) => {
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const row = cursor.result;
        // Go on through events as old as the last match, so that ties sort correctly.
        if (!row || (matches.length >= max && row.value.created_at < matches.at(-1).created_at)) return resolve();
        if (NostrTools.matchFilter(filter, row.value.event)) matches.push(row.value.event);
        row.continue();
      };
    });
    return matches.sort(newestFirst).slice(0, max);
  }
}
