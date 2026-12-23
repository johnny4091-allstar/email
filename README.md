# Aerogram

All your mailboxes, calendars and contacts in one place, under the northern lights. A mail app for Windows and Android.

![The inbox with a message open](docs/pictures/mail.jpg)

> **Trial version.** Aerogram has been tested with mail servers made for testing, not yet with real Gmail or Yahoo accounts, on a real Windows computer or on a real phone. Start with a mailbox that is not important to you.

## Download

### [Download Aerogram for Android or Windows](https://aerogram-updates-eo3a.onrender.com)

That page always has the newest version. After that, the app tells you when an update is available.

| | File | Needs |
| --- | --- | --- |
| **Windows** | `Aerogram-Setup-0.1.5.exe` | Windows 10 or 11, 64-bit |
| **Android** | `Aerogram-0.1.5.apk` | Android 10 or newer |

- **Windows** says that the publisher is unknown, because the program is not signed yet. Choose *More info*, then *Run anyway*. Some company computers refuse unsigned programs altogether.
- **Android** asks whether your browser or file app may install apps. Allow it for this one file; you can switch it off again afterwards.

An iPhone app is planned.

## Which mailboxes work

| Mailbox | How to connect it |
| --- | --- |
| Gmail | [App password](https://support.google.com/accounts/answer/185833), after turning on 2-Step Verification. Mail only |
| Yahoo, AOL, iCloud, Zoho, Fastmail | App password from the settings of that account. Aerogram shows the way |
| GMX, company, school or own server (IMAP) | Address and password |
| Proton Mail | Through Proton Mail Bridge on the same computer. Windows only |
| Outlook.com, Hotmail, Microsoft 365 | Sign in on Microsoft's own page. Some companies let only their administrator approve new apps |

## What it does

- **Mail**: all accounts together or one at a time, conversations, Focused and Other or tabs, folders, categories, flags, pins, snooze, sweep, junk and blocked senders, drag and drop, Undo
- **Search**: `from:`, `has:attachment`, `is:unread`, `before:`, `"exact words"`, `-without`, `a OR b`, also in mail that is only on the server
- **Writing**: formatting, signatures, templates, attachments, drafts, send later, undo send
- **Calendar, contacts and tasks**: invitations, reminders, contact cards, tasks made from messages. Calendars and contacts sync where the provider offers CalDAV and CardDAV
- **Rules and automatic replies**, keyboard shortcuts in the style of Outlook or Gmail
- **Without a connection**: read and write; changes go out when you are online again

![The calendar](docs/pictures/calendar.jpg)

<p>
  <img src="docs/pictures/phone.jpg" width="260" alt="The inbox on a phone">
  <img src="docs/pictures/phone-calendar.jpg" width="260" alt="The calendar on a phone">
</p>

The pictures show sample mail.

## Privacy

- Mail travels directly between your device and your mail provider. There is no Aerogram server in between.
- Passwords stay on your device and are encrypted with the means of Windows or Android.
- Pictures from the web stay blocked until you allow them, so senders do not learn that you opened a message.
- No advertising and no tracking.

## Known limits of 0.1.5

- 0.1.2 and older cannot look for new versions, so install 0.1.3 by hand once. From then on Aerogram says when there is a new version, and installs it when you agree. The portable program for Windows opens the download page instead.
- The Android trial is signed with a temporary key. Later trials install over earlier ones, but the first version with the final key will need the trial to be removed. Mail on the server is not affected; tasks and settings kept only in the app are lost.
- Google Calendar and Google Contacts need a sign-in that is not switched on yet.

Found a problem? [Open an issue](https://github.com/johnny4091-allstar/email/issues). Issues are public: leave out addresses, passwords and the text of messages.

## For developers

Needs Node 22 or later.

```sh
npm install
npm start                  # the interface with sample mail, http://localhost:4173
npm test                   # tests of the interface
npm run test:engine        # tests of the mail engine, needs dovecot, openssl and radicale
npm run desktop            # the desktop app
npm run package:windows    # the Windows installer
```

| Path | What it holds |
| --- | --- |
| `js/`, `css/`, `index.html` | The interface, the same on every device |
| `engine/` | The mail engine: accounts, sync, sending, search, calendar, contacts |
| `desktop/`, `android/` | The shells for Windows (Electron) and Android (Kotlin) |
| `tools/` | Building, packaging and a complete mail provider for tests |

More: [how it is built](docs/ARCHITECTURE.md), [setting up sign-in and signing](docs/SETUP.md), [building for Android](docs/ANDROID-BUILD.md), [how updates work](docs/UPDATES.md).

## Licences

The parts made by others keep their own licences, listed in [vendor/LICENSES.md](vendor/LICENSES.md) and in the app under Settings, About. No licence has been chosen yet for Aerogram itself.

Aerogram is not connected to or endorsed by Google, Microsoft, Yahoo, Apple, Proton or any other provider named here. Their names belong to them.
