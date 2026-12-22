# The bridge between the engine and Kotlin

Two WebViews, both served by `WebViewAssetLoader`:

| WebView | Address | Bridge object | Talks to |
| --- | --- | --- | --- |
| Interface (visible) | `https://ui.aerogram.localhost/index.html` | `window.AerogramLink` | the engine, passed on by Kotlin unread |
| Engine (hidden, also runs in the background) | `https://engine.aerogram.localhost/engine.html` | `window.AerogramHost` | Kotlin |

Both objects come from `WebViewCompat.addWebMessageListener`, restricted to the one origin shown. They have `postMessage(string | ArrayBuffer)` and `onmessage`.
The interface's object carries only the text protocol of `docs/ARCHITECTURE.md`. It cannot reach sockets, files or secrets.

## Engine to Kotlin

Text: `{ "id": 7, "name": "db", "args": [ … ] }`. Kotlin answers `{ "id": 7, "result": … }` or `{ "id": 7, "error": { "code": "offline", "message": "…" } }`. Without an `id` no answer is wanted.
Codes are those of `MailError` in `engine/src/util.js`.

| name | args | result |
| --- | --- | --- |
| `hello` | | `{ version, services, online, background, today }`; the engine asks this first |
| `db` | `statements` `[{ sql, params }]` | `[{ rows, changes, lastId }]`, one transaction. Bytes are `{ "$b": "base64" }` both ways |
| `connect` | `{ host, port, tls, servername }` | `{ socket: n }` once connected (and the TLS handshake is done when `tls`) |
| `start-tls` | `n, servername` | after the handshake |
| `end`, `destroy` | `n` | |
| `pause`, `resume` | `n` | stop and go on reading from the socket |
| `http` | `{ url, method, headers, body, timeout, redirect }`, `body` text or `{ "$b" }` | `{ status, headers, body: { "$b" } }` |
| `secret-get`, `secret-set`, `secret-remove` | `key[, value]` | |
| `file-read` `file-write` `file-remove` | `id[, { "$b" }]` | larger files use binary frames, see below |
| `file-pick`, `file-save`, `file-open`, `file-share` | as `host.files` | only while the app is visible, else `unsupported` |
| `sign-in` | `url, redirect` | the address that came back |
| `redirect-for` | `provider` | |
| `google-token` | `{ email, scopes, ask }` | `{ accessToken, email, expires }` |
| `resolve` | `name, type` | records in the form of Node's `dns.resolve` |
| `notify`, `dismiss`, `badge`, `browse`, `log` | as in the host interface | no answer |
| `alarm` | `at` (ms) or `null` | wake the engine at this time, for scheduled mail, snoozes and reminders |
| `ui` | text | hand this message to the interface |
| `done` | | background run finished, the WebView may go |

## Kotlin to engine

`{ "event": name, "data": … }`:
`ui` (text from the interface), `ui-open`, `ui-closed`, `online`, `offline`, `resume`, `run` (`{ background: true }`), `notification` (`{ message, account, action }`),
`open` (`{ message }`), `compose` (`{ to, cc, bcc, subject, body, files: [{ id, name, type, size }] }`), `socket-end` (`{ socket }`), `socket-error` (`{ socket, code, message }`).

## Binary frames

`ArrayBuffer`, both ways: 4 bytes socket or transfer number (little endian), 1 byte kind, then the payload.

| kind | meaning |
| --- | --- |
| 0 | socket data |
| 1 | file part, 2 last file part (transfer number from `{ name: "file-stream", args: [id, "read" \| "write"] }` -> `{ transfer: n }`) |

Kotlin sends socket data in pieces of at most 64 KB and stops reading while more than 1 MB is waiting in the WebView (the engine confirms with `{ "name": "seen", "args": [n, bytes] }`).

## Time

- Visible app: the engine WebView lives as long as the process, with IDLE connections.
- Background: WorkManager starts it every 15 minutes at the earliest and on `alarm`, waits for `done` (at most 9 minutes), then destroys it.
- Never two engines at once: one process-wide holder owns the engine WebView and the database.
