# hidden_relay_test

A hidden relay that runs in the browser. It implements the
[hidden relay NIP](https://github.com/paulle0/hidden_relay_nip_rpc/blob/main/hidden_relay_nip_rpc.md).

## Use

Open `index.html` from the file system, or put the files on any static web host. There is no build step.

1. Log in with the nsec of the hidden relay. Preferably use a separate key, not your personal one.
2. Set the rendezvous relays and the npubs that may use the hidden relay.
3. Copy the `nrv1…` address into your client.
4. Press Start and keep the tab open. The relay only answers while the page is running.

## Good to know

- The nsec is kept unencrypted in `localStorage` until you log out, so you stay logged in across sessions.
  Anyone with access to the browser profile, and any script on the same origin, can read it.
- Settings are kept in `localStorage`, events in IndexedDB, both per public key and unencrypted. Logging
  out does not delete them. The browser keeps them per origin, so a hosted copy does not see the events
  of a local copy.
- White-listed npubs can publish events by any author, as long as the signature is valid.
- A filter returns at most 1000 events (500 without `limit`), newest first.
- Events over about 40 kB are rejected, because their response would not fit the usual 64 kB event limit
  of rendezvous relays.
- Ephemeral events are rejected, because the NIP has no live subscriptions.
- Deletion requests (NIP-09) and expiration (NIP-40) have no effect. Such events are stored like any other.

## Files

- `index.html`, `app.js`: user interface
- `relay.js`: connections to the rendezvous relays, requests and responses
- `store.js`: IndexedDB
- `lib/nostr-tools.js`: [nostr-tools](https://github.com/nbd-wtf/nostr-tools) 2.27.0, unmodified browser
  bundle without the source map reference
