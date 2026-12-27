// User interface
"use strict";

const $ = (id) => document.getElementById(id);
const DEFAULT_RELAYS = ["wss://nos.lol"];
const NSEC_KEY = "hidden-relay-nsec"; // localStorage key of the logged in nsec

let secretKey, pubkey, store, relay;

const lines = (id) => $(id).value.split(/[\s,]+/).filter(Boolean);

function parseRelayUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Not a relay URL: ${text}`);
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") throw new Error(`Must start with wss:// or ws://: ${text}`);
  url.hash = "";
  const href = url.pathname === "/" && !url.search ? url.href.replace(/\/$/, "") : url.href;
  if (href.length > 255) throw new Error("A relay URL can have at most 255 characters");
  return href;
}

function decodeKey(text, type) {
  try {
    const decoded = NostrTools.nip19.decode(text);
    if (decoded.type === type) return decoded.data;
  } catch {}
  // Never repeat the text of an nsec.
  throw new Error(type === "nsec" ? "This is not a valid nsec" : `Not a valid npub: ${text.startsWith("nsec") ? "(nsec)" : text}`);
}

function readSettings() {
  const urls = [...new Set(lines("relays").map(parseRelayUrl))];
  if (!urls.length) throw new Error("Enter at least one rendezvous relay");
  const whitelist = [...new Set(lines("whitelist").map((npub) => decodeKey(npub, "npub")))];
  return { urls, whitelist };
}

// Checks and saves the settings and updates the nrv. Returns undefined if they are invalid.
function applySettings() {
  let settings;
  try {
    settings = readSettings();
    localStorage.setItem(
      `hidden-relay-${pubkey}`,
      JSON.stringify({ relays: settings.urls, whitelist: settings.whitelist.map(NostrTools.nip19.npubEncode) }),
    );
    $("settings-error").textContent = "";
  } catch (error) {
    $("settings-error").textContent = error.message;
  }
  $("nrv").value = settings ? encodeNrv(pubkey, settings.urls) : "";
  $("copy").disabled = $("start").disabled = !settings;
  return settings;
}

function log(message) {
  const item = document.createElement("li");
  item.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  $("log").prepend(item);
  while ($("log").children.length > 200) $("log").lastChild.remove();
}

function showStatus(url, status) {
  let item = [...$("status").children].find((child) => child.dataset.url === url);
  if (!item) {
    item = document.createElement("li");
    item.dataset.url = url;
    $("status").append(item);
  }
  item.dataset.status = status;
  item.textContent = `${url}: ${status}`;
}

async function showCount() {
  $("count").textContent = await store.count();
}

function showRunning(running) {
  $("settings").disabled = running;
  $("start").hidden = running;
  $("stop").hidden = !running;
  $("state").textContent = running ? "Running" : "Stopped";
}

function start() {
  const settings = applySettings();
  if (!settings || relay) return;
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict the events
  $("status").replaceChildren();
  relay = new HiddenRelay({ secretKey, store, ...settings, onStatus: showStatus, onLog: log, onStored: showCount });
  showRunning(true);
  log(settings.whitelist.length ? "Started" : "Started, but the white-list is empty: no request will be answered");
}

function stop() {
  if (!relay) return;
  relay.stop();
  relay = undefined;
  $("status").replaceChildren();
  showRunning(false);
  log("Stopped");
}

async function login(nsec) {
  try {
    const key = decodeKey(nsec, "nsec");
    const publicKey = NostrTools.getPublicKey(key);
    const opened = await EventStore.open(publicKey);
    [secretKey, pubkey, store] = [key, publicKey, opened];
    const saved = JSON.parse(localStorage.getItem(`hidden-relay-${pubkey}`) ?? "{}");
    $("nsec").value = $("login-error").textContent = "";
    $("npub").textContent = NostrTools.nip19.npubEncode(pubkey);
    $("relays").value = (saved.relays ?? DEFAULT_RELAYS).join("\n");
    $("whitelist").value = (saved.whitelist ?? []).join("\n");
    applySettings();
    showRunning(false);
    await showCount();
    localStorage.setItem(NSEC_KEY, nsec);
    $("login").hidden = true;
    $("main").hidden = false;
  } catch (error) {
    $("login-error").textContent = error.message;
  }
}

$("login").onsubmit = (event) => {
  event.preventDefault();
  login($("nsec").value.trim());
};

$("logout").onclick = () => {
  stop();
  localStorage.removeItem(NSEC_KEY);
  store.close();
  secretKey = pubkey = store = undefined;
  $("log").replaceChildren();
  $("main").hidden = true;
  $("login").hidden = false;
};

$("relays").oninput = $("whitelist").oninput = applySettings;
$("start").onclick = start;
$("stop").onclick = stop;

$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("nrv").value);
  } catch {
    // The clipboard API is missing on plain http:// pages.
    $("nrv").select();
    document.execCommand("copy");
  }
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy"), 1500);
};

// Stay logged in across sessions, until Logout.
const savedNsec = localStorage.getItem(NSEC_KEY);
if (savedNsec) login(savedNsec);
