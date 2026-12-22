# How updates work

```
 owner's computer             update server (admin/)                    apps
 build + sign a release  -->  keeps files, answers the apps   <--  ask, check the signature, download, install
 (tools/release.mjs)          admin page: who gets what, when
```

Three rules everything else follows from:

1. **The signing key never touches the server.** A release is signed on the owner's computer. The apps carry the public key and accept nothing else. Somebody who breaks into the server or the admin page can stop updates, but cannot send people a program.
2. **The apps say almost nothing.** A question holds the platform, the channel, the version and whether it is the first one of the day. No account, no address, no identifier. The server stores counts per day, not visitors, and no IP addresses.
3. **An update never costs anybody a message.** Nothing restarts while a person writes, sends or signs in; an update that fails leaves the old version running; "required" means a line that stays, never a locked mailbox.

## Release

`node tools/release.mjs` makes, for one package file, a *manifest* and its signature:

```json
{ "format": 1, "app": "app.aerogram.mail", "platform": "windows", "arch": "x64", "version": "0.2.0", "code": 2000,
  "file": { "name": "Aerogram-Setup-0.2.0.exe", "size": 118000000, "sha512": "<base64>" },
  "system": "10.0", "date": "2026-12-22T20:00:00Z", "notes": "What is new, as plain text" }
```

- `platform`: `windows` or `android`. `arch`: `x64` or `any`. `code` is Android's version code (1.4.2 -> 1004002). `system`: oldest Windows version or Android API level it runs on.
- The signature is Ed25519 over the text `aerogram-release-1\n` followed by the exact bytes of the manifest. The manifest travels as those bytes in base64, so nobody has to agree on how JSON is written.
- A key has an id: the first 16 hex digits of the SHA-256 of its raw public key. Apps accept every key in their build (`config/updates.json`), so a new key can be brought in with a release signed by the old one.

`config/updates.json` (public values, may be committed): `{ "url": "https://updates.example", "keys": ["<raw public key, base64>"], "page": "https://…" }`.
Without the file the apps have no updates and say so. `page` is where a person can download the app by hand.

## What an app asks

`GET <url>/v1/<platform>/<channel>?v=0.1.0&day=1`. Channel: `stable` or `beta`. `day=1` on the first question of a day, for counting.

`204`: nothing on offer. `200`:

```json
{ "manifest": "<base64>", "signature": "<base64>", "key": "<key id>", "file": "https://updates.example/files/…",
  "percent": 20, "important": false, "minimum": null, "notes": "text, replaces the one in the manifest" }
```

- `percent`: how many of a hundred get it now. The app decides by itself: SHA-256 of `<random number of this installation>:<version>`, first four bytes modulo 100, is smaller than `percent`. The number never leaves the device. A person who presses "Check for updates" gets the version regardless of `percent`.
- `important`: tell the person and do not wait for a quiet week. `minimum`: versions below it show the line that stays.
- A paused or withdrawn release is a `204`. Taking a version back means publishing a higher one: apps never go down in version.
- `beta` answers with the newer of the beta and the stable release.
- The file may lie anywhere on https; size and hash come from the signed manifest.

The app checks, in this order, and stops at the first that fails: key known, signature, `format`, `app`, `platform`, `arch`, `system`, version higher than its own, `percent`. It downloads with a limit of `file.size`, compares size and SHA-512, and compares the hash again right before it starts the file.

Asked at start (after a minute) and every 6 hours with some chance added; after a failure later and later, never more than once in 15 minutes unless a person presses the button.

## In the apps

The logic is one part of the engine (`engine/src/updates.js`), so Windows, Android and later the iPhone behave alike.

| | |
| --- | --- |
| method `update {}` | `{ state, version, notes, important, stay, progress, checked, error, page, automatic, channel, how }` |
| method `checkUpdate {}` | asks now; the answer as above |
| method `installUpdate {}` | installs what is ready. Windows restarts the app, Android shows the system's question |
| method `setUpdates { automatic, channel }` | the two choices of the person |
| event `update` | the same object, whenever it changes |

`state`: `off` (no address in this build, or a store does it) `idle` `checking` `available` `loading` `ready` `installing` `failed`. `how`: `self`, `store` or `page`.

Platform part, given by the host: `host.update = { how, system, arch, download(url, { size, sha512, progress, signal }) -> file, install(file, manifest), busy() }`.

- **Windows, installed**: the installer runs silently and starts the app again. **Portable**: `how` is `page`.
- **Android, from Google Play**: `how` is `store`; Play updates it, and rules forbid anything else. **From the file**: the app downloads the APK and hands it to Android, which accepts only the same signing key.

## The admin page

A small server (`admin/`) with one folder for its data. It runs anywhere Node or Docker runs. See `ADMIN.md`.

- **Overview**: per platform and channel the version on offer, how far it is out, and how many devices use which version.
- **Releases**: upload, notes, percent, pause, resume, withdraw, important, oldest version that is still fine. Every step asks before it reaches everybody.
- **People**: who may use the admin page. Owners manage people, editors manage releases.
- **Activity**: who did what, when. Cannot be edited.

The server refuses a release whose signature or hash does not fit, or whose version is not higher than the last one of its platform. It does so to spare mistakes; what protects people is that the apps check for themselves.
