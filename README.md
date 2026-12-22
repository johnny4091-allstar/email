# Aerogram mail

A working preview of an email client in the style of Outlook and Gmail: one inbox for Outlook, Gmail, Microsoft 365, iCloud, Yahoo and any IMAP account. "Aerogram" is a working name.

It wears the Aurora theme: a painted night sky with northern lights frames the app, with a dark look by default and a white day look in the settings.

This is the interface with sample mail. It does not connect to any provider, and nothing you write is sent.

## Run it

Needs Node 22 or later. There is nothing to install.

```sh
npm start   # then open http://localhost:4173
npm test    # unit tests for search, rules, dates, providers, selection and undo
```

Changes you make are kept in the browser. To go back to the sample data, use the account button at the top right, then "Start again with sample mail".

## What works in the preview

- **Mail**: all accounts together or one at a time, conversations, Focused and Other (or Gmail-style tabs), folders, categories, flags, pins, snooze, sweep, junk and blocked senders, drag and drop, right-click menus, bulk actions, and Undo on every change
- **Search**: `from:`, `has:attachment`, `is:unread`, `before:`, `label:`, `"exact words"`, `-without`, `a OR b`
- **Writing**: formatting, signatures, templates, attachments, drafts, send later and undo send
- **Calendar, people and to-do lists**, linked to mail: invitations, contact cards, tasks made from messages
- **Settings**: rules, automatic replies, reading pane position, density, Aurora night or day, Outlook or Gmail shortcuts
- **Safety**: message HTML is cleaned with DOMPurify and isolated from the app, and remote pictures stay blocked until you allow them

## How the code is laid out

| Path | What it holds |
| --- | --- |
| `js/store.js` | The data, saved state and Undo |
| `js/actions.js` | Everything that changes mail: move, send, snooze, receive |
| `js/select.js`, `js/search.js`, `js/rules.js` | Folder contents, search and rules, with no page code |
| `js/data/providers.js` | The mail services, how they are recognised, and their server settings |
| `js/data/sample.js`, `js/data/pictures.js` | The sample mailbox |
| `js/lib/` | Shared interface parts, dates, safe message display and the painted sky (`sky.js`) |
| `js/views/` | One file per screen |
| `css/` | `base.css` has the colours and controls, then one file per screen |

It uses Preact, DOMPurify and Lucide icons, all stored in the repository (see `vendor/LICENSES.md`), and has no build step.

## What a real version needs

The interface talks only to `store.js` and `actions.js`, so real accounts can replace the sample data behind those two files.

1. **A place to run.** A web page cannot open IMAP or SMTP connections. The app needs either a desktop shell (Electron or Tauri) or a server that connects for it.
2. **Provider access.**
   - Gmail and Google Workspace: Gmail API with Google sign-in. Reading mail uses [restricted scopes](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification), so Google has to verify the app. A [yearly security assessment](https://support.google.com/cloud/answer/13465431) applies when mail passes through a server.
   - Outlook.com and Microsoft 365: Microsoft Graph with Microsoft sign-in. Password sign-in for sending is [being switched off](https://techcommunity.microsoft.com/blog/exchange/updated-exchange-online-smtp-auth-basic-authentication-deprecation-timeline/4489835).
   - Yahoo and AOL: IMAP with Yahoo sign-in, after [applying for access](https://senders.yahooinc.com/developer/developer-access).
   - iCloud, Fastmail, Zoho and others: IMAP and SMTP with an app password.
3. **Local storage and sync.** A database such as SQLite in place of browser storage, incremental sync per folder, and a queue for changes made offline.
4. **Secrets.** Sign-in tokens belong in the system keychain, never in browser storage.
