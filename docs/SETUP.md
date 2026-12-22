# Before you hand Aerogram to other people

The apps work without any of this for every mailbox that accepts a password or an app password.
Some things only the owner of Aerogram can do, because they need an account, an identity check or a payment.

Facts were checked on 22 December 2026. Sources are linked. Rules of other companies change, so look again before you rely on one.

## What works without any registration

| Mailbox | How a person connects it |
| --- | --- |
| Gmail | [App password](https://support.google.com/accounts/answer/185833), after turning on 2-Step Verification. Mail only: Google gives calendar and contacts to [signed-in apps only](https://developers.google.com/workspace/calendar/caldav/v2/guide). Not for most work or school accounts. |
| Yahoo, AOL, iCloud, Zoho, Fastmail and similar | App password, made in the settings of that account. The app shows the way. |
| Company, school or own mail server | Address and password; the servers are found automatically or typed in. |
| Proton | Through Proton Mail Bridge on the same computer. Windows only. |
| **Outlook.com, Hotmail, Microsoft 365** | **Needs step 2 below.** Microsoft no longer accepts passwords from mail apps. |

Tuta has no way in for other apps.

## Where the keys go

Copy `config/services.example.json` to `config/services.json` and fill it in. The file is ignored by git. Never commit it.
Then build the apps again.

## 1. Google: "Sign in with Google"

Adds Gmail without an app password, plus Google Calendar and Contacts.

1. Make a project at [console.cloud.google.com](https://console.cloud.google.com) and enable the CalDAV API and the People API.
2. Fill in the branding page (name, logo, support address, home page, privacy policy). The home page and policy must be on a domain you own.
3. Create an OAuth client of type **Desktop app**. Its id and secret go under `google.desktop`. Google [does not treat this secret as secret](https://developers.google.com/identity/protocols/oauth2), but asks not to publish it.
4. Create an OAuth client of type **Android** with package `app.aerogram.mail` and the [SHA-1 of your signing key](https://developer.android.com/identity/authorization). Its id goes under `google.android`. With Play App Signing, use the SHA-1 shown in Play Console and make a second client for builds you sign yourself.
5. Set the project to **In production**. In *Testing*, people are [signed out after 7 days](https://support.google.com/cloud/answer/15549945).

Until Google has verified the app, people see a warning and [at most 100 people](https://support.google.com/cloud/answer/13464323) can sign in, counted over the life of the project.
For more people, ask for [verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification). It is free and Google estimates about six weeks.

Two things may still stand in the way:

- Google's pages disagree on whether an app that keeps mail only on the person's device needs a yearly paid security assessment. The [developer guide](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) ties it to servers, the [help page](https://support.google.com/cloud/answer/13465431) makes no exception. Google decides after you apply. Labs ask very roughly 700 to 9,000 US dollars.
- Google's rule for full mail access [prefers the Gmail API](https://support.google.com/cloud/answer/13807380) over IMAP unless an app deletes mail for good. Aerogram does that when someone empties Deleted; say so in the application.

## 2. Microsoft: Outlook.com, Hotmail, Microsoft 365

1. You need a directory. Microsoft names [signing up for Azure](https://learn.microsoft.com/en-us/entra/identity-platform/reference-breaking-changes) as one way. It asks for a card; the registration itself is free.
2. Register an app at [entra.microsoft.com](https://entra.microsoft.com) for **Any Entra ID Tenant + Personal Microsoft accounts**.
3. Under Authentication add the platform **Mobile and desktop applications** with the redirect `http://localhost`, and set **Allow public client flows** to Yes.
4. Add the platform **Android** with package `app.aerogram.mail` and your signature hash. The page makes the `msauth://` address.
5. The application id goes under `microsoft.clientId`. There is no secret.

Personal accounts can sign in right away. Many companies let only their administrator approve new apps; Aerogram shows the message and a link to send to them.
[Publisher verification](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview) removes the "unverified" label. It is free but needs a registered business.

## 3. Yahoo and AOL (optional)

App passwords work today. For a sign-in button, Yahoo must [approve you first](https://senders.yahooinc.com/developer/developer-access/). The button stays hidden until `yahoo.clientId` is filled in.

## 4. Windows: signing

Without a code signing certificate, Windows shows "Windows protected your PC" when someone opens the installer. They can go on with *More info*, *Run anyway*.
To avoid it, sign the installer with a certificate from a recognised authority or Azure Artifact Signing, or offer the app through the Microsoft Store.

Build: `npm run package:windows` (on Linux with Wine 11, or on Windows with `npx electron-builder --win --x64 --config desktop/builder.json` after `npm run build`).

## 5. Android: signing and Google Play

See `ANDROID-BUILD.md`. Keep the signing key safe and backed up: phones accept updates only from the same key.
