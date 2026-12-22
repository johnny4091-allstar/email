# How the apps are built

One interface and one mail engine, wrapped by a small shell for each platform.

```
 interface (index.html, js/, css/)            the same screens everywhere, also the web preview
        |  js/backend.js                      requests, changes and events, as JSON
 engine (engine/src)                          accounts, sign-in, sync, sending, search, calendar, contacts
        |  host interface                     sockets, database, secrets, files, notifications
 shell   Windows: Electron (desktop/)         Android: Kotlin (android/)        iPhone later: Swift
```

- Mail goes straight from the device to the mail provider. There is no server of ours.
- The interface never sees a password or a token, and it has no network access of its own.
- On Windows the engine runs in a separate Node process. On Android it runs in a hidden WebView that shares nothing with the visible one, and also runs in the background to check for mail.

## Folders

| Path | What it holds |
| --- | --- |
| `index.html`, `js/`, `css/`, `vendor/` | The interface. Without a shell around it, it shows sample mail |
| `js/backend.js` | The interface's side of the protocol. `backend` is null in the preview |
| `engine/src/` | The engine. Plain JavaScript modules, no page code, platform access only through `host` |
| `engine/host/node.js` | Host for Windows and for tests |
| `engine/host/webview.js` | Host for Android: passes calls to Kotlin |
| `desktop/`, `android/` | The shells |
| `tools/build.mjs` | Bundles the engine and copies the interface into each shell |
| `tools/testserver/` | A real mail provider on this machine, for tests |
| `config/services.json` | Client ids for signing in with Google, Microsoft and Yahoo |

## Host interface

Everything the engine needs from the platform. All functions are async unless noted.

```js
host = {
  platform,                      // 'windows' | 'android' | 'test'
  version,                       // app version
  // One call is one transaction. Each statement: { sql, params }. Returns one { rows, changes, lastId } per statement.
  // Values: string, number, null, Uint8Array. SQLite with FTS5.
  db: { run(statements) },
  // Used by the net and tls stand-ins on Android; on Windows the engine uses Node's own modules.
  net: { connect({ host, port, tls, servername }, { onData, onEnd, onError }) },  // -> { write(bytes), startTls(servername), end() }
  http(url, { method, headers, body, timeout, redirect }),  // -> { status, headers, body: Uint8Array }; https only, except 127.0.0.1
  secrets: { get(key), set(key, value), remove(key) },   // encrypted by the operating system
  files: {
    write(id, bytes), read(id), remove(id),              // app-private storage for attachments and pictures
    pick({ multiple, images }),                          // -> [{ name, type, size, id }]
    save(id, name, type), open(id, name, type), share(id, name, type),
  },
  signIn(url, redirect),         // opens the provider's page in the system browser, -> the address it returned to
  googleToken({ email, scopes, ask }),  // Android only: a Google access token from the phone's own account chooser,
                                 // -> { accessToken, email, expires }. ask = false never shows anything and may fail with 'signin'
  services,                      // config/services.json: client ids, and in tests the addresses of the test provider
  redirectFor(provider),         // the redirect address registered for this platform
  resolve(name, type),           // DNS: 'MX' | 'SRV' -> records, [] when unavailable
  notify({ id, title, body, account, message, actions }), dismiss(id), badge(count),
  openExternal(url),             // https and mailto only
  online(),                      // sync; and events: host.on('online' | 'offline' | 'resume', fn)
  log(level, text),              // never message content, addresses or secrets
}
```

## Protocol between interface and engine

`backend.call(method, params)` returns a promise. Errors carry `code` and a sentence fit to show.
`backend.on(event, fn)` listens.

### Data

The interface keeps the collections it always had (`accounts messages categories contacts calendars events taskLists tasks rules templates blocked settings`). The engine owns the saved copy.

- `init` -> the full state, with the newest messages of each folder. A message in a list has everything except its text:
  `{ id, account, folder, thread, from, to, cc, bcc, replyAddress, subject, preview, date, size, unread, flagged, pinned, answered, importance, categories, bucket, tab, attachments, snoozedUntil, sendAt, hasRemote, unsubscribe, invite, mention, html: undefined }`.
  Folder ids are `inbox drafts sent archive junk trash outbox scheduled`, or the id of an entry in `accounts[].folders`.
- `commit { ops }`: every change made through `transact()` or `undo()`, in order.
  `{ kind: 'set', c, id, patch }`, `{ kind: 'add', c, item }`, `{ kind: 'remove', c, id }`.
  The engine saves the change at once, and carries it to the server from a queue that survives restarts and being offline.
- event `patch { ops }`: changes from the server, in the same form. The interface applies them without an Undo entry.

What a commit means for the server:

| Change | Server |
| --- | --- |
| `messages.set` with `unread`, `flagged`, `answered` | flags |
| `messages.set` with `folder` (and `account`) | move; to another account: upload there, then delete here |
| `messages.remove` | delete for good |
| `messages.add/set` with folder `drafts` | save the draft on the server, replacing the previous copy |
| folder `outbox` with `sendAt` | send at that time, then file in Sent (unless the provider does it) |
| folder `scheduled` with `sendAt` | the same, held on this device |
| `accounts.set` with `folders` | create, rename or delete folders |
| `events`, `contacts` | the account's calendar and address book, when synced |
| everything else | kept on this device |

### Methods

| Method | Result |
| --- | --- |
| `body { id }` | `{ html, text, designed, attachments, invite, headers }`, from the device or the server |
| `older { account, folder }` | loads older messages, sent as `patch`; `{ more }` |
| `search { query, account, folder }` | `{ ids, more }`; device first, then the server. New hits arrive as `patch` |
| `sync { account? }` | checks for mail now |
| `discover { email }` | how to connect: `{ provider, auth: 'oauth'\|'password', imap, smtp, dav, guessed, help }` |
| `signIn { provider, email }` | runs the provider's sign-in; `{ ticket, email, name }` |
| `test { email, user, password \| ticket, imap, smtp }` | checks both servers; `{ ok }` or which one failed and why |
| `addAccount { … }` | saves it and starts the first sync; `{ id }` |
| `updateAccount`, `removeAccount { id }` | |
| `attach { }` / `attachData { name, type, bytes }` | files for a draft: `[{ id, name, type, size }]` |
| `openFile`, `saveFile`, `shareFile { message, attachment }` | hands it to the system |
| `fileData { message, attachment }` | a `blob`-ready copy, for pictures and previews |
| `remotePicture { url }` | fetched without cookies or referrer, after the person allows it |
| `invite { message, response, comment }` | answers an invitation |
| `unsubscribe { message }` | one-click or by mail |
| `runRule { rule }` | |

### Events

`patch { ops }`, `status { account, state: 'idle'|'syncing'|'offline'|'signin'|'error', text, progress }`, `toast { text }`,
`open { message }` (a notification was tapped), `compose { to, cc, subject, body, attachments }` (a mailto link or a share).

## Rules everyone keeps

- Nothing a message contains is trusted: HTML is cleaned before it is shown, file names before they are used, addresses before they reach a header.
- TLS certificates are always checked. A server without TLS is refused, except on 127.0.0.1 (Proton Mail Bridge).
- Passwords and tokens live in `host.secrets` only. They are never logged, never sent to the interface and never part of an error text.
- No change may be lost: it is in the database before it is confirmed, and it leaves the queue only when the server has accepted it.
- A failure is told to the person in words they can act on.
