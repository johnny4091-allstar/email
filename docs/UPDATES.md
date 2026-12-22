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

- `version` is always plain, like `1.4.2`: Android's version code cannot hold more, and the server takes nothing else. A test version is a normal version that only the channel `beta` gets.
- `platform`: `windows` or `android`. `arch`: `x64` or `any`. `code` is Android's version code (1.4.2 -> 1004002). `system`: oldest Windows version or Android API level it runs on.
- The signature is Ed25519 over the text `aerogram-release-1\n` followed by the exact bytes of the manifest. The manifest travels as those bytes in base64, so nobody has to agree on how JSON is written.
- The result is a folder `release-<platform>-<version>/` with the package and `release.json`: `{ "manifest": "<base64>", "signature": "<base64>", "key": "<key id>" }`. These three go to the server unchanged and from there to the apps.
- A key has an id: the first 16 hex digits of the SHA-256 of its raw public key. Apps accept every key in their build (`config/updates.json`), so a new key can be brought in with a release signed by the old one.

`config/updates.json` (public values, may be committed): `{ "url": "https://updates.example", "keys": ["<raw public key, base64>"], "page": "https://…" }`.
Without the file the apps have no updates and say so. `page` is where a person can download the app by hand.
Once the Windows package carries a certificate, `"publisher": "<name in the certificate>"` makes the app check that as well. Not before: a package without it is then refused.

## What an app asks

`GET <url>/v1/<platform>/<channel>?v=0.1.0&day=1`. Channel: `stable` or `beta`. `day=1` on the first question of a day, for counting.

`204`: nothing on offer. `200`:

```json
{ "manifest": "<base64>", "signature": "<base64>", "key": "<key id>", "file": "https://updates.example/files/…",
  "percent": 20, "important": false, "minimum": null, "notes": "text, replaces the one in the manifest" }
```

- `percent`: how many of a hundred get it now. The app decides by itself: SHA-256 of `<random number of this installation>:<version>`, first four bytes as one number (the first byte counts most) modulo 100, is smaller than `percent`. The number never leaves the device. A person who presses "Check for updates" gets the version regardless of `percent`.
- `important`: tell the person and do not wait for a quiet week. `minimum`: versions below it show the line that stays, and get the new version whatever `percent` says. A `minimum` above the version on offer is ignored, because nobody could make that line go away.
- A paused or withdrawn release is not offered. Devices older than the version before it are offered that one, all others get a `204`. Its file stays loadable while it is paused, so that a download that has begun can end, and is gone when it is withdrawn.
- Taking a version back means publishing a higher one: apps never go down in version. The number of a withdrawn release is used up.
- `beta` answers with the newer of the beta and the stable release.
- The file may lie anywhere on https; size and hash come from the signed manifest.

The app checks, in this order, and stops at the first that fails: key known, signature, `format`, `app`, `platform`, `arch`, `system`, version higher than its own, `percent`. It downloads with a limit of `file.size`, compares size and SHA-512, and compares the hash again right before it starts the file.

Asked at start (after a minute) and every 6 hours with some chance added; after a failure later and later, never more than once in 15 minutes unless a person presses the button.
Offline, nothing is asked. On a connection that costs money by volume nothing is loaded unless the person asks. A package that is not what was signed is tried again only the next day.

## In the apps

The logic is one part of the engine (`engine/src/updates.js`), so Windows, Android and later the iPhone behave alike.

| | |
| --- | --- |
| method `update {}` | `{ state, version, notes, important, stay, progress, checked, error, page, automatic, channel, how, itself }`. `progress` 0 to 1. `itself`: it is ready and gets installed at the next start without being asked |
| method `checkUpdate {}` | asks now; the answer as above |
| method `installUpdate {}` | the next step: loads what is on offer, installs what is ready (Windows restarts the app, Android shows the system's question), or opens `page` where `how` is `page` |
| method `setUpdates { automatic, channel }` | the two choices of the person. Without `automatic` they are told of a new version, and nothing is loaded |
| event `update` | the same object, whenever it changes |

`state`: `off` (no address in this build, or a store does it) `idle` `checking` `available` `loading` `ready` `installing` `failed`. `how`: `self`, `store` or `page`.

Platform part, given by the host, `host.update`:

```js
{ config, how, system, arch,                                       // config: config/updates.json of this build, or null
  download(url, { name, size, sha512, progress, signal }) -> file, // progress(bytes). Goes on where it stopped, resolves only with the right file
  install(file, manifest),                                         // resolves when the installer or the system's question is on its way, not when it is over
  busy(), metered(),                                               // something would be lost now; this connection costs money by volume
  hold({ file, version, channel, alone } | null),                  // what to keep, everything else may go. alone: may be installed without a question. True when that will happen
  failed() }                                                       // { version, times, at } when the last installation did not lead to the new version, else null
```

When the system's question was answered with no, or its installation failed, the host fires `update-ended` with `{ code, message }`; `cancelled` is a no. `metered`, `hold` and `failed` may be missing.

- **Windows, installed**: the installer runs silently, into the same folder, and the app starts again: the new version or, when the installer failed, the old one, which says so. By itself this happens **when the app starts**, before anything else, and not when it ends: people quit and switch the computer off, and Windows would stop the installer after the old version is gone and before the new one is there. Right before it the app asks the server once more, for 4 seconds at most, so a version that was taken back is not installed. Not when somebody clicked a mail address, and not for an installation for all users, where Windows asks for permission: that one waits for the button. After a failure it waits a day, and tries three times at most.
- **Windows, portable**: `how` is `page`.
- **Android, from Google Play**: `how` is `store`; Play updates it, and rules forbid anything else. **From the file**: the app downloads the APK and hands it to Android, which accepts only the same signing key.

## The admin page

A small server (`admin/`) with one folder for its data. It runs anywhere Node or Docker runs. See `ADMIN.md`.

- **Overview**: per platform and channel the version on offer, how far it is out, and how many devices use which version.
- **Releases**: upload, notes, percent, pause, resume, withdraw, important, oldest version that is still fine. Every step asks before it reaches everybody.
- **People**: who may use the admin page. Owners manage people, editors manage releases.
- **Activity**: who did what, when. Cannot be edited.

The server refuses a release whose signature or hash does not fit, whose `code` is not that of its version, or whose version is not higher than the last one of its platform. An upload that was never brought out can be discarded, and then its number is free again. It does so to spare mistakes; what protects people is that the apps check for themselves.
