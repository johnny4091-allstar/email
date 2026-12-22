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

1. Make a project at [console.cloud.google.com](https://console.cloud.google.com) and enable the Google Calendar API and the People API.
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

Without a signature Windows shows "Windows protected your PC" when someone opens the installer. They can go on with *More info*, *Run anyway*. Some company computers and Windows 11 with Smart App Control refuse unsigned programs altogether.

| Way | Cost | Note |
| --- | --- | --- |
| [Microsoft Store](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) | free account | No warning at all. The Store package has to be built on a Windows computer |
| [Azure Artifact Signing](https://azure.microsoft.com/en-us/pricing/details/artifact-signing/) | about 10 US dollars a month | Private persons only in the US and Canada, businesses in more countries |
| Certificate from an authority | about 150 to 300 US dollars a year | The key comes on a token |

Even signed, the warning fades only after many people have installed the app, except in the Store. The expensive EV certificates no longer skip it.

Build: `npm run package:windows` (on Linux with Wine 11), or on Windows `npm run build` and then `npx electron-builder --win --x64 --config desktop/builder.json`.
Aerogram brings its new versions itself, see "Bringing out a new version" below.

## 5. Android: signing, Google Play, or handing out the file

Keep the signing key and its password safe and backed up. Phones accept updates only from the same key. See `ANDROID-BUILD.md`.

- **Google Play**: an account costs [25 US dollars once](https://support.google.com/googleplay/android-developer/answer/6112435) and needs an identity check. New personal accounts must first run a test with [at least 12 people for 14 days](https://support.google.com/googleplay/android-developer/answer/14151465). A privacy policy on the web and the Data safety form are required.
- **Handing out the APK yourself**: works today after the person allows it. Google is bringing in [developer verification](https://developer.android.com/developer-verification) country by country, worldwide in 2027. A free account for up to 50 devices is enough for a small group.

## Bringing out a new version

The apps look for new versions on a small server of yours (`admin/`, see `ADMIN.md`) and take only what is signed with your key. How it works is in `UPDATES.md`.

Once, before the first version goes out. An app that was built without this can never update itself:

1. `node tools/release.mjs keys` makes your signing key in `.aerogram/release-key.pem` of your user folder, locked with a passphrase, and shows the public key.
2. Copy the key file to two other places and keep the passphrase apart from it. **If either is lost, everybody has to download and install by hand.** Whoever has both can send programs to all your users.
3. Copy `config/updates.example.json` to `config/updates.json` and fill in the address of the server, the public key and the page where people can download the app by hand. Nothing in it is secret.
4. Enter the public key on the admin page under Settings.

For each new version:

1. Raise `version` in `package.json`, always in the form `1.4.2`. A version that is out never changes, and there is no way back to a lower one: a mistake is mended with a higher number.
2. Build: `npm run package:windows`, and for Android as in `ANDROID-BUILD.md`, signed with your Android key.
3. Sign each package and say what is new, in words people understand:
   ```sh
   node tools/release.mjs sign dist/windows/Aerogram-Setup-1.4.2.exe --notes "Faster search."
   node tools/release.mjs sign android/app/build/outputs/apk/release/app-release.apk --notes "Faster search."
   ```
   With `--testers` the apps of everyone who did not switch on test versions refuse it, whatever the update server says; it can never go to everyone then. Versions you took back belong into `config/updates.json` as `"withdrawn": ["1.4.1"]`, and are signed along.
   It refuses a package of another version, a test build and a key the apps do not know. The result is a folder `dist/release-windows-1.4.2/`; `node tools/release.mjs check <folder>` looks at it again.
4. Install it on one computer of your own and try it.
5. Upload the folder on the admin page and give it to a few people first, then to all.

On a build machine the passphrase comes from the variable `AEROGRAM_RELEASE_PASSPHRASE`. Better sign on your own computer: a key on a build machine is only as safe as that machine.

The portable program and copies from Google Play do not update this way: the first leads to your download page, the second is updated by Google Play.
On Windows, never change `appId`, `productName` or the package name in `tools/build.mjs`. The installer finds the old version by them.

## Before the first release

The names `app.aerogram.mail` (Android package and Windows app id) cannot be changed later without people having to install the app anew. Decide on them now.
