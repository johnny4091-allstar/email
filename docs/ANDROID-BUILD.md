# Building the Android app

The Kotlin app is in `android/`. It shows the interface in one WebView and runs the mail engine in a second, hidden one. The messages between them are in [ANDROID-BRIDGE.md](ANDROID-BRIDGE.md).
Facts and versions were checked on 22 December 2026.

## What has and has not been tried

The app has been built, and its Kotlin half is tested on a computer, together with the real engine and a test mail server. **It has never been started on a phone or in a working emulator.** Before anyone relies on it, try on a real phone:

1. Starting it, adding an account, receiving, reading and sending a letter with a file.
2. New mail with the app closed. The hidden page then runs from WorkManager, which Android does not document as working; see "Mail while the app is closed".
3. Rotating, the keyboard, Back, dark and light, camera and file chooser, printing, the widget.
4. The buttons in notifications, `mailto:` links, sharing into the app.
5. Signing in with Google and Microsoft, once their client ids exist ([SETUP.md](SETUP.md)).

`./gradlew :app:installDebug -PstandIn` puts a small page in place of the engine. It tries timers, database, secrets, files and the missing way to the web on the phone and writes what it found to `adb logcat -s Aerogram`.

## Building

Needed: Node 22 or newer with `npm install` done in the main folder, JDK 17 or newer, the Android SDK (platform 37, build tools 36 or newer) with `ANDROID_HOME` set.

```sh
cd android
./gradlew :app:assembleDebug                      # app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease :app:bundleRelease # outputs/apk/release/ and outputs/bundle/release/app-release.aab
./gradlew :app:testDebugUnitTest :app:lintDebug
```

Gradle runs `node tools/build.mjs android` itself and packs `build/android`. A release stops with an error when the engine is missing.

| Option | What it does |
| --- | --- |
| `-PversionCode=1004003` | Another version code. Normally 1.4.2 in `package.json` becomes 1004002 |
| `-Ptrial` | A release that is not shrunk, for first tries on a phone |
| `-PstandIn` | The small test page instead of the engine, debug builds only |
| `-PtestCa=/path/ca.pem` | A debug build that also trusts the certificate of `tools/testserver`. An emulator reaches this computer at `10.0.2.2` |
| `-PtestServer=/path,34000` | The tests also send and receive real mail with a running `tools/testserver` (its folder and base port) |

Debug builds read `services.json` from the app's `files` folder when it is there, so test client ids need no new build.

## Signing

The key comes from `AEROGRAM_KEYSTORE`, `AEROGRAM_KEYSTORE_PASSWORD`, `AEROGRAM_KEY_ALIAS` and `AEROGRAM_KEY_PASSWORD`, or from `android/signing.properties` (ignored by git) with `keystore`, `keystore_password`, `key_alias` and `key_password`.
Without them the release is built but not signed, and phones refuse it.

```sh
keytool -genkeypair -keystore aerogram.jks -alias aerogram -keyalg RSA -keysize 4096 -validity 10000
```

Keep the key and its password in a safe place, twice. Phones take updates only from the same key.

Google and Microsoft recognise the app by the SHA-1 of its certificate. Every key needs its own entry with them: debug, your own, and the one Google Play signs with (Play Console shows it).

```sh
keytool -exportcert -keystore aerogram.jks -alias aerogram | openssl sha1 -binary | openssl base64   # Microsoft's signature hash
keytool -list -v -keystore aerogram.jks -alias aerogram                                              # SHA-1 for Google
```

The app works out its own Microsoft address, `msauth://app.aerogram.mail/<hash>`. Other providers come back to `app.aerogram.mail:/oauth/<provider>`.

## Versions

| | | Why |
| --- | --- | --- |
| Target | 36 (Android 16) | [Google Play asks for it](https://support.google.com/googleplay/android-developer/answer/11926878) since 31 August 2026 |
| Compile | 37 | `androidx.core` 1.20 needs it |
| Oldest | 29 (Android 10) | [Chromium 138 was the last for Android 8 and 9](https://groups.google.com/a/chromium.org/g/chromium-dev/c/vEZz0721rUY). WebView comes from the same code, so we take it that an Android 9 phone would show strangers' mail in a browser without security updates |
| WebView | 123 | The interface uses `light-dark()` for its colours. With an older one the app asks for an update |
| Android Gradle plugin, Gradle, Kotlin | 9.4.1, 9.6.1, 2.5.0 | The newest plugin that [Kotlin 2.5.0 fully supports](https://kotlinlang.org/docs/gradle-configure-project.html) |

All others are in `android/gradle/libs.versions.toml`. The only native code is SQLite's; it is aligned for [16 KB pages](https://developer.android.com/guide/practices/page-sizes), which Play demands of updates from 1 February 2027.

## Mail while the app is closed

- WorkManager starts the engine every 15 minutes at the earliest. In its deep sleep Android [holds this back](https://developer.android.com/training/monitoring-device-state/doze-standby), so mail can be late.
- For scheduled mail, snoozes and reminders there is one alarm. It is exact on Android 10 and 11, and later when the person has lifted the battery limits. Otherwise it is the closest Android allows, usually within ten minutes and later in deep sleep. The app does not ask for the exact alarm permission.
- When a phone does not let the hidden page start, Kotlin asks each mailbox with a password whether there is new mail and says only that. The app explains this after three such runs. Google and Microsoft accounts, reminders and scheduled mail then wait until the app is opened.
- When Android restricts the app, it explains what that means and opens the right page of the settings. It does not ask to be freed from the battery limits, because mail is not among the uses Play accepts for that request.

### Why there is no lasting connection for instant mail

It would need a foreground service, and none of the [types](https://developer.android.com/develop/background-work/services/fgs/service-types) fits well: `dataSync` is limited to 6 hours a day and may not start with the phone, `remoteMessaging` is for text messages between devices, and `specialUse` is decided case by case.
[Play's rules](https://support.google.com/googleplay/android-developer/answer/13392821) want a declaration with a video for each. FairEmail and Thunderbird declare `specialUse`, so it may be possible, but nobody has asked Google for Aerogram. Such a service also shows a lasting notification and would still be held back in deep sleep.
Push through Google would need a server that sees people's mailboxes, which Aerogram does not have. While the app is open, mail arrives at once.

## What protects people

- Neither WebView can reach the web: every request that is not for the app's own files is refused, and a dead proxy stands behind that. No file or content access, no JavaScript interface objects, no cookies. Remote debugging only in debug builds.
- Connections are made in Kotlin, with TLS 1.2 or 1.3, and always with certificate and host name checked. Unprotected web traffic is switched off.
- Passwords and tokens are locked with a key in the phone's Keystore. Mail, secrets and the log are outside every backup and are not carried to a new phone, so people sign in again there. When the Keystore is busy or does not find its key, it is asked again; nothing is deleted, and the engine hears `busy`, not `sign in again`.
- Files from messages open through a temporary permission for one app. Android packages (`.apk` and the like) can be saved but not opened.
- The log on the phone (`no_backup/mail/log.txt`) has technical lines only.

## Google Play

`./gradlew :app:bundleRelease -Pplay` makes the bundle (`outputs/bundle/release/app-release.aab`). `-Pplay` leaves out `REQUEST_INSTALL_PACKAGES`, which lets a copy from the APK file install new versions of itself. Google Play updates its own copies and [does not allow this permission](https://support.google.com/googleplay/android-developer/answer/12085295) for that. Such a copy never asks the update server.

The bundle must have a higher version than every APK that was handed out. When Google Play signs with the same key as those APKs, Play can update them, and Microsoft's sign-in needs no second entry. That key has to be given to Google before the first version goes out. Texts, pictures and answers for the Play Console are in [play/LISTING.md](play/LISTING.md).

The privacy policy is `/privacy` on the update server (`admin/src/privacy.js`). The app needs no declaration for a foreground service, exact alarms or battery. Accounts, costs and developer verification are in [SETUP.md](SETUP.md).
