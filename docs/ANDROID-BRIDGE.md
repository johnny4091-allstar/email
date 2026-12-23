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
Codes are those of `MailError` in `engine/src/util.js`, except for sockets: `connect`, `start-tls` and `socket-error` use the codes the mail libraries know from Node, see below.
Kotlin answers in any order, but what it posts about one socket or transfer keeps its order: the answer to `connect` or `start-tls` comes before any data read after it, `socket-end` after the last data.
`hello` starts from nothing: Kotlin closes sockets and transfers left over from an earlier page. A socket or transfer number is never used twice.

| name | args | result |
| --- | --- | --- |
| `hello` | | `{ version, services, online, background, today, update }`; `update` is `{ how, system, arch }`: `store` when Google Play installed the app, else `self`; the API level as text; the first of `Build.SUPPORTED_ABIS`; the engine asks this first. With `background: true` it makes no lasting connections and waits for `run`; with `false` it starts as if the interface were there |
| `db` | `statements` `[{ sql, params }]` | `[{ rows, changes, lastId }]`, one transaction. Bytes are `{ "$b": "base64" }` both ways. Codes a person can act on: `quota` (no space left), `broken` (damaged file) |
| `connect` | `{ host, port, tls, servername }` | `{ socket: n }` once connected (and the TLS handshake is done when `tls`) |
| `start-tls` | `n, servername` | after the handshake |
| `end`, `destroy` | `n` | `end` closes our side after everything written before it, reading goes on; `destroy` closes at once. No answer |
| `pause`, `resume` | `n` | stop and go on reading from the socket |
| `http` | `{ url, method, headers, body, timeout, redirect }`, `body` text or `{ "$b" }` | `{ status, headers, body: { "$b" } }`. The engine asks with `redirect: "manual"` and follows itself; any method, also `PROPFIND`, `REPORT`, `MKCALENDAR`. A connection that broke is tried again on a new line for up to 4.5 seconds: always when the request never left the phone, else only when it reads. `ENOTFOUND` and `ENETUNREACH` instead of `offline` mean that it never left, so a message may be sent again |
| `secret-get`, `secret-set`, `secret-remove` | `key[, value]` | |
| `file-read` `file-write` `file-remove` | `id[, { "$b" }]` | larger files use binary frames, see below |
| `file-pick`, `file-save`, `file-open`, `file-share` | as `host.files` | only while the app is visible, else `unsupported` |
| `file-stream` | `id, "read" \| "write"` | `{ transfer: n }`, see binary frames |
| `sign-in` | `url, redirect` | the address that came back; `cancelled` or `timeout` (10 minutes) when it did not, see "Signing in". A new `sign-in` ends the one before; `sign-in-cancel` (no answer) stops waiting |
| `redirect-for` | `provider` | |
| `google-token` | `{ email, scopes, ask, refused }` | `{ accessToken, email, expires }`; `refused` is a token Google did not accept, it is forgotten first. Without `email` and with `ask` the phone shows its account chooser |
| `resolve` | `name, type` | records in the form of Node's `dns.resolve` |
| `notify`, `dismiss`, `badge`, `browse`, `log` | as in the host interface; a `notify` with `account` and `message` is new mail of this account, unless its id begins with `send-` (a problem with sending); with `event` it is a reminder | no answer |
| `metered` | | `true` when Android calls the active network metered (`ConnectivityManager.isActiveNetworkMetered`) |
| `update-download` | `{ url, name, size, sha512 }` | `{ file }`, once size and SHA-512 fit: https only, redirects followed by hand, five at most and each only to https, before anything is asked there, into a private folder, never more than `size` bytes, going on where an earlier try stopped. `refused` and the file deleted when it is another one; `offline` when the connection broke. `update-progress` tells how far it is. `update-stop` (no answer) ends it |
| `update-install` | `{ file, version, code, size, sha512 }` | compares size and hash once more, hands the package to Android's `PackageInstaller` and answers `null` as soon as the session is committed, **not** when the person has decided: the engine saves nothing meanwhile. Only while the app is visible, else `unsupported`. What came of it, if not the new version: `update-ended` |
| `update-hold` | `file` or `null` | the package to keep; all other packages go. No answer |
| `alarm` | `at` (ms) or `null` | wake the engine at this time, for scheduled mail, snoozes and reminders |
| `ui` | `text, page` | hand this message to the interface; `page` is the number from `ui-open`, Kotlin drops a message for an earlier page (its request numbers start again from 1) |
| `done` | | nothing is left to do: once after `run` (also when two came close together, and when something failed) and once after `stop` |

## Kotlin to engine

`{ "event": name, "data": … }`:
`ui` (text from the interface), `ui-open` (`{ page: n }`, n grows with each page load, sent before the first `ui` of that page), `ui-closed` (the page is gone, not only out of sight; also when Android stopped the process that drew it), `online`, `offline` (also when Android gives the app no network for a while, as in the background), `resume` (the app is visible again, or the phone changed to another network), `run` (`{ background: true, reason: 'mail' | 'alarm' | 'notification' }`), `stop` (the run must end now: the engine closes its connections and sends `done`; Kotlin waits at most 5 seconds), `notification` (`{ message, account, action, text, key }`; `text` is what was typed for `reply`; it can come twice after a crash with the same `key`, so the engine remembers the keys it has done and never sends a reply twice; with the app closed Kotlin sends `run` after it),
`signed-in` (`{ url }`: the browser came back and nobody is waiting for the answer to `sign-in` any more, see "Signing in"),
`open` (`{ message }`), `compose` (`{ to, cc, bcc, subject, body, files: [{ id, name, type, size }] }`), `update-progress` (`{ bytes }`), `update-ended` (`{ code, message }`, `cancelled` when the person said no), `socket-end` (`{ socket }`), `socket-error` (`{ socket, code, message }`), `sent` (`{ socket, bytes }`, see binary frames), `file-done` (`{ transfer, error? }`).

Codes for sockets: `ENOTFOUND` (no such host), `ECONNREFUSED`, `ETIMEDOUT`, `ENETUNREACH` (no network), `ECONNRESET` (also when the server closes during the handshake), `EPIPE`,
`ERR_TLS_CERT_ALTNAME_INVALID` (certificate of another host), `CERT_HAS_EXPIRED`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` (issuer not trusted, also self-signed), `ERR_SSL_PROTOCOL_ERROR` (any other handshake failure).

## Binary frames

`ArrayBuffer`, both ways: 4 bytes socket or transfer number (little endian), 1 byte kind, then the payload.

| kind | meaning |
| --- | --- |
| 0 | socket data |
| 1 | file part, 2 last file part (may be empty), with the transfer number from `file-stream` |

Kotlin sends socket and file data in pieces of at most 64 KB and stops reading while more than 1 MB is waiting in the WebView (the engine confirms with `{ "name": "seen", "args": [n, bytes] }`; bytes are counted without the 5 bytes in front).
The other way round Kotlin confirms with the event `sent` how many bytes it has written to the socket or file (`socket` is then the socket or transfer number). The engine never has more than 1 MB on the way, so a slow line cannot fill the memory, and it knows a slow upload from a dead one.
A written file is complete with `file-done`. The same event with `error: { code, message }` ends a transfer that failed, in both directions.
A result that is bytes may also be `{ "$t": n }` instead of `{ "$b" }`: the bytes then come as file parts with this transfer number. Kotlin should use it for `http` answers and files above 1 MB.

STARTTLS: the thread that reads the plain socket must have stopped before the handshake begins, or it swallows the server's first bytes. Data that arrived in plain text after the server's OK is sent on as usual; the engine then drops the connection.

## Time

- Visible app: the engine WebView lives as long as the process, with IDLE connections.
- Background: WorkManager starts it every 15 minutes at the earliest and on `alarm`, waits for `done` (at most 9 minutes), then destroys it.
- The engine WebView is never attached to a window, and `onPause` and `pauseTimers` (which stops the timers of every WebView) are never called: a page that counts as hidden gets slow timers.
- `alarm` holds one time for all parts. Kotlin keeps it over a restart of the phone.
- `done` ends the background run. When the interface has opened meanwhile the WebView stays. When the interface opens after `stop`, it gets a new engine once the old one is gone.
- Never two engines at once: one process-wide holder owns the engine WebView and the database.
- `open`, `compose` and `signed-in` wait in Kotlin until the interface has sent its first text, so none is lost at a cold start.
- When the engine page dies by itself, Kotlin loads a new one and then loads the interface again (a new `ui-open`).
- Kotlin reads (never writes) `accounts` (`id`, `pos`, `json`) and `messages` (`id`, `account`, `folder`, `unread`, `date`, `json`, `deleted`, `snoozed`) for the widget, the names of the notification channels and to skip a background run without accounts.
  For the look without the page (below) also `accounts.private` (`auth`, `user`, `imap`), `folders` (`account`, `role`, `uidnext`), the setting `notifications` in `meta`, and the secret `<account>/password`.

## Signing in

The provider's page opens in a browser tab over the app (Custom Tabs), or in the whole browser when there are no tabs. While it is open Android may stop the app, only the engine's page, or only the screen.

- Before `sign-in` the engine notes in its secrets, under the key `sign-in`, what it needs to go on: `for` (`add`, `again` or `allow`), `service`, `wants`, `provider` or `account`, `email`, `redirect`, `state`, `nonce`, `verifier`, `started`.
  The note is good for 10 minutes and for one answer. It goes away when the sign-in ends in any way while the app lives, with `cancelSignIn`, and at the next start when it is too old.
- Kotlin remembers in its settings only which address it waits for and since when. Any other address is dropped.
- When the engine page and the interface that asked are both still there, the address is the answer to `sign-in`. Otherwise Kotlin sends `signed-in` as soon as an interface has spoken. The engine compares `state`, removes the note, exchanges the code and tells the interface (`signedIn` in `docs/ARCHITECTURE.md`).
- Any app can send such an address. One with a wrong or used `state` is refused and changes nothing: the note stays, and Kotlin still passes on the right one. (Only when the app is alive and waits, it ends the sign-in, because coming back to the app has closed the provider's page.) After 10 minutes the engine says that it took too long; after an hour Kotlin drops the address.
- The address holds a code that opens the mailbox. Neither side logs it.
- Closing the page without signing in: Android does not tell, but the app comes to the front without an answer. After a tab the wait ends 1.5 seconds later with `cancelled`. From a whole browser the person may have come back for a look, so there the app must stay in front for a minute.
- Google accounts of the phone (`google-token`) need no browser and no note. When Android stops the app under Google's own question, the person taps again; what was allowed stays allowed.

## When the background page does not start

Android does not document that a WebView works from WorkManager without an activity. It is the normal way here, but new mail must not depend on it alone:

- If the engine has not sent `hello` 25 seconds after its page was loaded in a background run, or its page dies twice (after the first time it gets a new one and the same events), Kotlin gives up on the page for this run and remembers it in its log.
- It then asks each mailbox itself, without the engine and without the database being written: one connection, `STATUS INBOX (UIDNEXT UNSEEN)` for accounts with a stored password. When there is something newer than the last time it says only "New mail in <account>", which opens the app. Accounts that sign in with a token are left out, because only the engine may renew tokens, and so are accounts whose notifications are off.
  A login the server refused is not tried again until the app was open, so a changed password cannot lock the mailbox. The hint goes away when the app opens or the engine has done a whole run.
- After three such runs in a row the interface is told once (`get()` answers `background: 'blocked'`), so the person knows that mail arrives when the app is opened.

## The interface and its shell

Kotlin puts this object into the interface before its own scripts run. `js/backend.js` finds `post` and `listen` there, as on Windows; `AerogramLink` is what it uses underneath.
A second message object, `AerogramShell`, carries the rest. It never touches mail.

```js
window.aerogram = {
  platform: 'android', post(text), listen(fn),
  shell: {
    look(look),                // 'dark' | 'light' | 'system': what Android is told about the app's look
    get(), set(patch),         // -> { version, webview, notifications: 'on' | 'off' | 'ask', background: 'free' | 'saving' | 'blocked' }; set({ look })
    print(html, title),        // as on Windows
    onBack(fn),                // Back was pressed: fn() closes the top layer, the reading pane or the drawer and returns true, or false when nothing is open (may be a promise)
    canGoBack(yes),            // optional: after canGoBack(false) Android leaves the app with its own animation and does not ask; canGoBack(true) when something opens
    on(event, fn),             // 'insets' { top, right, bottom, left } in CSS pixels | 'search' (app shortcut) | 'leaving' (save the letter being written now) | 'settings' (back in the app: ask get() again)
    behindBars(),              // the page draws behind the system bars and keeps the distances of 'insets'; until then Android keeps the page clear of them
    bars(top, bottom),         // what lies behind the bars now, 'night' (the start) or 'day': a full-screen white sheet in the light look needs dark icons. Only after behindBars()
    keep(text), kept(),        // up to 100 KB that survive when Android stops the app in the background: what was open, which draft. kept() -> text or null
    askNotifications(),        // -> 'on' | 'off'
    openPage(name),            // system pages: 'notifications' | 'battery' | 'app' | 'links'
  },
};
```

On the wire: interface to Kotlin `{ id, name, args }`, Kotlin to interface `{ id, result }` or `{ event, data }`. Back is `{ "event": "back", "ask": 5 }`, answered with `{ "answer": 5, "handled": true }` within 700 ms, else the app goes to the background.
