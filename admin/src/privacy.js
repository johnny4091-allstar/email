// The privacy policy of the apps: Google Play asks for one on the web. It must stay true: whoever changes what leaves a device changes it here.
const DATE = '23 December 2026';
const PARTS = [
  ['In short', ['Aerogram is a mail app for Android and Windows. It connects your device directly to your own mail providers. The developer of Aerogram has no copy of your mail and cannot read it.', 'There are no ads, no tracking and no analytics. You need no Aerogram account, and nothing about you is sold.']],
  ['What stays on your device', ['Your mail, contacts, calendars, tasks, settings, passwords and sign-ins are kept on your device. On Android they lie in the private storage of the app, and passwords and sign-ins are encrypted with a key kept by the phone. On Windows they lie in your Windows account, and passwords and sign-ins are encrypted by Windows.', 'The developer of Aerogram receives none of it.']],
  ['What leaves your device, and where it goes', [
    ['Your mail providers', 'Aerogram sends your address, your password or sign-in, your messages, contacts, calendar entries and what you search for to the providers of the accounts that you add, for example Gmail, Outlook.com, Yahoo or your company. This happens so that the app can do what you ask, always over an encrypted connection. What these providers do with it is in their own privacy policies.'],
    ['Finding the servers of an account', 'When you add an address that Aerogram does not know, it asks the domain behind the @ and a public list by Mozilla (autoconfig.thunderbird.net) for the servers. They learn the domain, not your address.'],
    ['Pictures in messages', 'Pictures from the internet are loaded from the server of the sender when you allow it. The sender can then see that the message was opened. You can switch this off in Settings, Mail.'],
    ['New versions', 'Copies from Google Play are updated by Google Play and do not contact the update server. Other copies ask this server a few times a day whether there is a new version. It learns the version and whether it is for Windows or Android. It counts how many devices use which version, without anything that tells one device or person from another.'],
  ]],
  ['This website', ['The company that hosts this website, Render, handles the internet address of each visitor, because no page can be delivered without it. The download page sets no cookies and has no analytics.']],
  ['Permissions on Android', ['Aerogram asks for permission to show notifications, so that it can tell you about new mail and reminders. It does not ask for your location, your camera, your microphone or the contacts of your phone. Files are read only when you choose or share them.']],
  ['Keeping and deleting', ['Your data stays on your device until you delete it. Removing an account in Settings, Accounts deletes its mail and its password from the device. Uninstalling the Android app deletes everything it kept there. Your mail stays with your provider; delete it there or in the app if you do not want it any more.', 'There is nothing to delete at the developer, because the developer has no data about you.']],
  ['Children', ['Aerogram is not made for children.']],
  ['Changes and questions', ['When this policy changes, the new one appears on this page with a new date.', 'Aerogram is made by the developer named on its Google Play page. For questions about privacy, write to the address shown there under App support.']],
];

export const privacyPage = () => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy policy of Aerogram</title><meta name="description" content="What the mail app Aerogram does with your data: it stays between your device and your own mail providers."><link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/base.css"><link rel="stylesheet" href="/assets/css/download.css"><script type="module" src="/assets/js/backdrop.js"></script></head>
<body class="open"><canvas class="sky" aria-hidden="true"></canvas>
<main class="page"><header class="frame"><img src="/assets/icon.svg" width="64" height="64" alt=""><h1>Privacy policy</h1><p>Aerogram, the mail app. Valid from ${DATE}.</p></header>
<article class="text">${PARTS.map(([title, list]) => `<section><h2>${title}</h2>${list.map((x) => (Array.isArray(x) ? `<h3>${x[0]}</h3><p>${x[1]}</p>` : `<p>${x}</p>`)).join('')}</section>`).join('')}
<p><a href="/">Download Aerogram</a></p></article></main></body></html>`;
