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
| `admin/` | The update server and its admin page. Runs on its own, see `ADMIN.md` |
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
  // Android only, used by nothing but engine/host/shims (stand-ins for Node's net and tls). On Windows the engine uses Node's own modules.
  net: { connect({ host, port, tls, servername }, { data, end, error, sent }) },  // -> { opened, listen, write, startTls, seen, end, destroy }
  // -> { status, headers, body: Uint8Array }; https only, except 127.0.0.1.
  // limit: bytes. Reading stops as soon as more has arrived and it fails with 'toobig', whatever length the server gives.
  // publicOnly: for every address that comes out of a message. Private addresses are refused with 'refused' while the line is
  // opened, so a name cannot change where it leads after it was checked. Redirects are then never followed.
  http(url, { method, headers, body, timeout, redirect, limit, publicOnly }),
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
  cancelSignIn(),                // stops the one that waits for the browser
  redirectFor(provider),         // the redirect address registered for this platform
  resolve(name, type),           // DNS: 'MX' | 'SRV' | 'TXT' | 'A' | 'AAAA' -> records as Node gives them, [] when unavailable
  wakeAt(key, at | null),        // every part may name one time at which it has work (scheduled mail, a snooze that ends, a reminder).
                                 // Then, also after a restart, comes the event 'wake' with { keys }. Listen for it while the part is made, not in start()
  notify({ id, title, body, account, message, actions }), dismiss(id), badge(count),
  openExternal(url),             // https and mailto only
  update: { … },                 // new versions of the app, described in docs/UPDATES.md. Missing where there is nothing to install
  online(),                      // sync; and events: host.on('online' | 'offline' | 'resume', fn)
  log(level, text),              // never message content, addresses or secrets
}
```

## Protocol between interface and engine

`backend.call(method, params)` returns a promise. Errors carry `code`, a sentence fit to show, and sometimes `reason` and `help { label, url, steps }`.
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
  After `removeAccount` it carries a `remove` for the account and for every message, calendar, event and contact that came from it.
- A `set` with a text (`html`) for a message that is not there any more becomes a new message when it names `account` and `folder`,
  so nothing somebody is typing gets lost.
- `accounts[].notifications: false` (or `muted: true`) keeps one account quiet: its mail is sorted and counted as always, but no
  notification is shown, and on Android its mail is not watched between two checks. Without the field an account notifies.
  `settings.notifications: false` does the same for all accounts.
- `buckets`: `{ id: address in lower case, bucket: 'focused' | 'other' }`, where mail from a sender always goes. See `alwaysTo`.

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
| `search { query, account, folder, limit, after, stop }` | `{ ids, messages, more, searching, failed? }` from the device; what the server finds follows as the event `search`. A search replaced by the next one ends with the code `cancelled` |
| `people { query, limit }` | people from mail and contacts: `[{ name, email, contact, got, sent, last }]` |
| `sync { account? }` | checks for mail now |
| `providers { }` | what each provider in the picker needs here: `{ [id]: { auth, signIn, password, cannot, listed } }` |
| `discover { email, provider? }` | how to connect: `{ email, provider, name, auth: 'oauth'\|'password'\|'none', signIn, password, cannot, imap, smtp, dav, savesSent, guessed, source, help, appPassword, bridge, moved, others }`. `guessed` servers must be shown to the person and passed back to `test` and `addAccount` |
| `cancelDiscover { }`, `cancelSignIn { ticket? }` | |
| `signIn { provider, email }` | runs the provider's sign-in; `{ ticket, email, name }` |
| `signedIn { url? }` | for a sign-in that outlived the app (Android). The shell gives the `url` the browser came back with. The interface asks without it, once, when it starts: how that sign-in ended, or `null`. For what comes back see the event `signedIn` |
| `test { provider, email, user, password \| ticket, imap, smtp }` | logs in to both servers; `{ ok: true, user, imap, smtp, fingerprint? }` or `{ ok: false, where, server, code, reason, message, help, moved? }` |
| `addAccount { email, provider, user, password \| ticket, name, label, color, imap, smtp, dav, sync: { days \| range, calendar, contacts } }` | saves it and starts the first sync; `{ id, needs }`: what to ask for next with `allow` |
| `allow { id, calendar, contacts, settings }` | asks the provider for more; `{ calendar, contacts, settings }` |
| `signInAgain { id, password?, user?, imap?, smtp? }` | `{ ok, needs }` |
| `updateAccount { id, imap, smtp, user, password, dav, sync }`, `removeAccount { id }` | `{ ok, needs }`, `{ ok }`. Removing cuts off a check for mail that is running; nothing is deleted on the server |
| `attach { }` / `attachData { name, type, bytes }` | files for a draft: `[{ id, name, type, size }]` |
| `openFile`, `saveFile`, `shareFile { message, attachment }` | hands it to the system |
| `fileData { message, attachment }` | a `blob`-ready copy, for pictures and previews |
| `remotePicture { url }` | fetched without cookies or referrer, after the person allows it |
| `invite { message, response, comment }` | answers an invitation |
| `unsubscribe { message }` | `{ done: true, by: 'web'\|'mail'\|'earlier' }`, or `{ done: false, url }`: open it after asking |
| `runRule { rule }` | over all mail on the device; `{ ops, matched, unknown }`. The ops, with `old` values, are already applied: record them for Undo |
| `alwaysTo { email \| emails, bucket }` | `focused` or `other`: remembers it for the sender, or for several, and moves what is in the inbox, in all accounts. `null` forgets it and moves nothing. `{ ops }` with `old` values, already applied: record them for Undo |
| `notificationAction { message, action, text?, key? }` | `archive`, `delete`, `read` or `reply`, from a button in a notification. `reply` sends `text` to the sender at once, with the usual quote. `key` belongs to one press of the button: the same key sends once. `notfound` when the message is gone |
| `update`, `checkUpdate`, `installUpdate`, `setUpdates { automatic, channel }` | new versions of the app, see docs/UPDATES.md |

### Events

`patch { ops }`, `status { account, state: 'idle'|'syncing'|'offline'|'signin'|'error', text, progress }`, `toast { text }`,
`counts { [account]: { [folder]: { unread, total } } }`, `search { query, account, folder, ids, messages, more, done, failed }`,
`signedIn` (Android stopped the app while the browser was open, and the sign-in is finished now): what `signIn`, `signInAgain` or `allow` would have answered, with
`{ for: 'add', provider, ticket, email, name }`, `{ for: 'again', id, ok, needs }` or `{ for: 'allow', id, calendar, contacts, settings }`, else `{ error: { code, message } }`. The last one is kept for ten minutes, until the interface asks with `signedIn {}`, so it can come both ways,
`update` (what the method of the same name answers), `open { message }` (a notification was tapped), `compose { to, cc, subject, body, attachments }` (a mailto link or a share).

## Rules everyone keeps

- Nothing a message contains is trusted: HTML is cleaned before it is shown, file names before they are used, addresses before they reach a header.
- TLS certificates are always checked. A server without TLS is refused, except on 127.0.0.1 (Proton Mail Bridge).
- Passwords and tokens live in `host.secrets` only. They are never logged, never sent to the interface and never part of an error text.
- No change may be lost: it is in the database before it is confirmed, and it leaves the queue only when the server has accepted it.
- A failure is told to the person in words they can act on.
