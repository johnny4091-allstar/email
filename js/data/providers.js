// Mail services the app knows how to set up, and how it recognises them from an address.
// `auth: 'oauth'` services sign in on the provider's own page; `auth: 'imap'` ones need server details.
// Server names are the providers' published settings, checked in December 2026.
// This file has no imports: the web preview and the mail engine both use it.
//
// Each entry:
//   listed: false       recognised from an address, but not offered in the list to pick from (see ALL_PROVIDERS)
//   domains, regional   the addresses that belong to it; `mx` recognises other domains that keep their mail there
//   imap, smtp, dav     servers; {email} in a calendar address stands for the person's address
//   smtpAlso            a second way in, for networks that block the first port
//   user                the user name forms to try, in this order: 'address' is the whole address, 'local' the part before the @
//   zones               the same service with other servers for some domains, found by domain or by `mx`
//   savesSent           the provider files sent mail itself, so the app must not upload a second copy
//   appPassword         the ordinary password is always refused
//   cannot              { any | android: why it cannot be connected }
//   moved               some mailboxes of this service now live at another one
//   help                what the person has to do there: { password: { name, when, url, steps }, enable: { url, steps }, paid, note }
const imap = (host, port = 993, security = 'SSL/TLS') => ({ host, port, security });
const smtp = (host, port = 587, security = 'STARTTLS') => ({ host, port, security });
const smtps = (host) => smtp(host, 465, 'SSL/TLS');
const dav = (calendar, contacts) => ({ calendar: calendar ? `https://${calendar}` : null, contacts: contacts ? `https://${contacts}` : null });

// `when`: 'always', or 'two-step' for services that ask for an app password only after two-step sign-in was switched on.
const password = (name, when, url, ...steps) => ({ name, when, url, steps });
const page = (url, ...steps) => ({ url, steps });
const YAHOO_PASSWORD = password('app password', 'always', 'https://login.yahoo.com/account/security', 'Open Account security at Yahoo.', 'Under External connections choose Create app password.', 'Give it a name, choose Generate password and copy it.');
const YAHOO_NOTE = 'Yahoo does not offer app passwords to every account. If the button is missing, try again in the browser you have used with Yahoo for some days.';
const AOL_PASSWORD = password('app password', 'always', 'https://login.aol.com/account/security', 'Open Account security at AOL.', 'Choose Generate app password, then Get started.', 'Give it a name, choose Generate and copy it.');
const GOOGLE_PASSWORD = password('app password', 'always', 'https://myaccount.google.com/apppasswords', 'Switch on 2-Step Verification in your Google account.', 'Open App passwords, type a name and choose Create.', 'Copy the 16 letters. They work without the spaces.');
const TWO_GERMAN = (url) => password('app password', 'two-step', url, 'Tap your initials, then Account verwalten, then Login & Sicherheit.', 'Open App-Passwörter (für externe Apps).', 'Choose Neues App-Passwort erstellen and copy it.');
const TWO_ENGLISH = (url) => password('app password', 'two-step', url, 'Open your profile, then Security Options.', 'Choose Manage application-specific passwords, then Create new.', 'Copy the password it shows.');
const GERMAN_SWITCH = (url) => page(url, 'Tap your initials, then E-Mail-Einstellungen, then E-Mail empfangen.', 'Open POP3/IMAP and allow access.', 'Solve the small puzzle and save.');
const ENGLISH_SWITCH = (url) => page(url, 'Open Email, then Settings, then POP3 & IMAP.', 'Tick Enable access to this account via POP3 and IMAP, then Save.');

/** Every service the app recognises. */
export const ALL_PROVIDERS = [
  {
    id: 'outlook', name: 'Outlook.com', hint: 'Outlook, Hotmail, Live and MSN addresses', color: '#0a63c9', mark: 'O', auth: 'oauth', api: 'Microsoft Graph',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'windowslive.com', 'passport.com', 'outlook.example'], regional: /^(outlook|hotmail|live|msn)\.[a-z]{2,3}(\.[a-z]{2})?$/, savesSent: true,
    imap: imap('outlook.office365.com'), smtp: smtp('smtp-mail.outlook.com'),
    help: { note: 'Microsoft lets apps in through its own sign-in page only. Passwords and app passwords no longer work for mail.' },
  },
  {
    id: 'gmail', name: 'Gmail', hint: 'Gmail and Google Workspace', color: '#d33b2c', mark: 'G', auth: 'oauth', api: 'IMAP with Google sign-in',
    domains: ['gmail.com', 'googlemail.com', 'gmail.example'], mx: /(^|\.)(google|googlemail)\.com$/, savesSent: true,
    imap: imap('imap.gmail.com'), smtp: smtps('smtp.gmail.com'), smtpAlso: smtp('smtp.gmail.com'), dav: dav('apidata.googleusercontent.com/caldav/v2/{email}/user', 'www.googleapis.com/.well-known/carddav'),
    help: {
      password: GOOGLE_PASSWORD,
      note: 'An app password gives access to mail only, not to Google Calendar or Contacts. Work and school accounts may not offer it, and a new Google password cancels it.',
    },
  },
  {
    id: 'microsoft365', name: 'Microsoft 365', hint: 'Work or school, Exchange Online', color: '#0f766e', mark: 'M', auth: 'oauth', api: 'Microsoft Graph',
    domains: ['northline.example'], regional: /\.onmicrosoft\.com$/, mx: /(^|\.)(protection\.outlook\.com|mx\.microsoft)$/, savesSent: true,
    imap: imap('outlook.office365.com'), smtp: smtp('smtp.office365.com'),
    help: { note: 'Many organisations let their people use a new mail app only after an administrator has approved it.' },
  },
  {
    // IMAP usually wants only the part before the @, sending always wants the whole address.
    id: 'icloud', name: 'iCloud Mail', hint: 'iCloud, me.com and mac.com', color: '#596070', mark: 'i', auth: 'imap', appPassword: true,
    domains: ['icloud.com', 'me.com', 'mac.com', 'icloud.example'], mx: /(^|\.)mail\.icloud\.com$/, user: { imap: ['local', 'address'], smtp: ['address'] },
    imap: imap('imap.mail.me.com'), smtp: smtp('smtp.mail.me.com'), dav: dav('caldav.icloud.com', 'contacts.icloud.com'),
    help: {
      password: password('app-specific password', 'always', 'https://account.apple.com/account/manage', 'Sign in at account.apple.com with two-factor authentication on.', 'Open Sign-In and Security, then App-Specific Passwords.', 'Create one with any name and copy it.'),
      note: 'One app-specific password covers mail, calendars and contacts. Changing your Apple password cancels it.',
    },
  },
  {
    id: 'yahoo', name: 'Yahoo Mail', hint: 'Yahoo, Ymail and Rocketmail', color: '#6b21c8', mark: 'Y', auth: 'imap', appPassword: true,
    domains: ['yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'myyahoo.com', 'yahoo.example'], regional: /^(yahoo(?!\.co\.jp$)|ymail)\.[a-z]{2,3}(\.[a-z]{2})?$/, mx: /(^|\.)(am0|mail\.gm0)\.yahoodns\.net$/,
    imap: imap('imap.mail.yahoo.com'), smtp: smtps('smtp.mail.yahoo.com'), smtpAlso: smtp('smtp.mail.yahoo.com'), dav: dav('caldav.calendar.yahoo.com', 'carddav.address.yahoo.com'),
    help: { password: YAHOO_PASSWORD, note: YAHOO_NOTE },
  },
  {
    id: 'aol', name: 'AOL Mail', hint: 'AOL and AIM addresses', color: '#334155', mark: 'A', auth: 'imap', appPassword: true,
    domains: ['aol.com', 'aim.com', 'netscape.net', 'compuserve.com', 'cs.com', 'wmconnect.com', 'aol.example'], regional: /^aol\.[a-z]{2,3}(\.[a-z]{2})?$/, mx: /^mx-aol\.mail\.gm0\.yahoodns\.net$/,
    imap: imap('imap.aol.com'), smtp: smtps('smtp.aol.com'), dav: dav('caldav.aol.com', 'carddav.aol.com'),
    help: { password: AOL_PASSWORD, note: YAHOO_NOTE.replaceAll('Yahoo', 'AOL') },
  },
  {
    id: 'fastmail', name: 'Fastmail', hint: 'Fastmail and custom domains', color: '#1d4e89', mark: 'F', auth: 'imap', appPassword: true,
    domains: ['fastmail.com', 'fastmail.fm', 'fastmail.net', 'fastmail.org', 'fastmail.us', 'fastmail.co.uk', 'fastmail.de', 'fastmail.jp', 'fastmail.to', 'sent.com', 'messagingengine.com', 'fastmail.example'], mx: /(^|\.)messagingengine\.com$/,
    imap: imap('imap.fastmail.com'), smtp: smtps('smtp.fastmail.com'), smtpAlso: smtp('smtp.fastmail.com'), dav: dav('caldav.fastmail.com/', 'carddav.fastmail.com/'),
    help: {
      password: password('app password', 'always', 'https://app.fastmail.com/settings/security/apps', 'Open Settings, then Privacy & Security.', 'Under Connected apps & API tokens choose Manage app passwords and access.', 'Create a new app password for Mail, Contacts & Calendars and copy it.'),
      paid: 'Fastmail Basic plans do not include access for mail apps.', note: 'Sign in with your main Fastmail address, not with an alias.',
    },
  },
  {
    id: 'zoho', name: 'Zoho Mail', hint: 'Zoho and hosted domains', color: '#a16207', mark: 'Z', auth: 'imap', savesSent: true,
    domains: ['zoho.com', 'zohomail.com', 'zoho.example'], imap: imap('imap.zoho.com'), smtp: smtps('smtp.zoho.com'), smtpAlso: smtp('smtp.zoho.com'), dav: dav('calendar.zoho.com/', 'contacts.zoho.com/carddav'),
    // Each region has its own servers, and organisations with their own domain use others than personal accounts.
    zones: ['com', 'eu', 'in', 'com.au', 'jp'].flatMap((r) => [['', r === 'com' ? [] : [`zoho.${r}`, `zohomail.${r}`]], ['pro', [], new RegExp(`(^|\\.)zoho\\.${r.replace('.', '\\.')}$`)]].map(([kind, domains, mx]) => ({
      domains, mx, imap: imap(`imap${kind}.zoho.${r}`), smtp: smtps(`smtp${kind}.zoho.${r}`), smtpAlso: smtp(`smtp${kind}.zoho.${r}`), dav: dav(`calendar.zoho.${r}/`, `contacts.zoho.${r}/carddav`),
    }))),
    help: {
      password: password('app password', 'two-step', 'https://accounts.zoho.com/home#security/app_password', 'Open your Zoho account, then Security, then App passwords.', 'Choose Generate New Password and give it a name.', 'Copy it without the spaces.'),
      enable: page('https://www.zoho.com/mail/help/imap-access.html', 'Open Zoho Mail, then Settings, then Mail Accounts.', 'Choose your address and find the IMAP section.', 'Tick IMAP Access and save.'),
      paid: 'New free Zoho accounts do not include IMAP.', note: 'If the servers do not answer to your password, look up the server names in Zoho Mail under Settings, Mail Accounts: they differ by region.',
    },
  },
  {
    id: 'gmx', name: 'GMX', hint: 'GMX in Germany, Austria and Switzerland, and gmx.com', color: '#1c449b', mark: 'X', auth: 'imap',
    domains: ['gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch', 'gmx.eu', 'gmx.org', 'gmx.info', 'gmx.biz', 'gmx.example'], imap: imap('imap.gmx.net'), smtp: smtps('mail.gmx.net'), smtpAlso: smtp('mail.gmx.net'), dav: dav('caldav.gmx.net/', 'carddav.gmx.net/'),
    zones: [{
      domains: ['gmx.com', 'gmx.us', 'gmx.co.uk', 'gmx.fr', 'gmx.es', 'gmx.ca'], imap: imap('imap.gmx.com'), smtp: smtps('mail.gmx.com'), smtpAlso: smtp('mail.gmx.com'), dav: dav('caldav.gmx.com/', 'carddav.gmx.com/'),
      help: { password: TWO_ENGLISH('https://support.gmx.com/security/2fa/application-specific-passwords.html'), enable: ENGLISH_SWITCH('https://support.gmx.com/pop-imap/toggle.html') },
    }],
    help: { password: TWO_GERMAN('https://hilfe.gmx.net/sicherheit/2fa/anwendungsspezifisches-passwort.html'), enable: GERMAN_SWITCH('https://hilfe.gmx.net/pop-imap/einschalten.html'), note: 'GMX switches this access off again when it has not been used for a long time.' },
  },
  {
    id: 'proton', name: 'Proton Mail', hint: 'Needs Proton Mail Bridge on this computer', color: '#5b3fd6', mark: 'P', auth: 'imap', bridge: true,
    domains: ['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'proton.example'], mx: /(^|\.)protonmail\.ch$/, imap: imap('127.0.0.1', 1143, 'STARTTLS'), smtp: smtp('127.0.0.1', 1025, 'STARTTLS'),
    cannot: { android: 'Proton Mail can only be read in its own app on a phone. It is encrypted, and Proton Mail Bridge, which opens it for other mail apps, exists for computers only.' },
    help: {
      password: password('Bridge password', 'always', 'https://proton.me/mail/bridge', 'Install Proton Mail Bridge on this computer and sign in there.', 'In Bridge, open your account and choose Mailbox details.', 'Copy the user name and the password it shows. It is not your Proton password.'),
      paid: 'Proton Mail Bridge needs a paid Proton Mail plan.', note: 'Bridge has to be running while the app checks for mail. If its ports differ, correct them here.',
    },
  },
  { id: 'exchange', name: 'Exchange Server', hint: 'A company server you run yourselves', color: '#4d5b2a', mark: 'E', auth: 'server', domains: [], imap: imap(''), smtp: smtp(''), user: { imap: ['address', 'local'], smtp: ['address', 'local'] }, help: { note: 'Your organisation must have switched on IMAP. Only mail is connected, not the calendar or contacts.' } },

  // --- recognised from the address -------------------------------------------------------------------
  {
    id: 'webde', listed: false, name: 'WEB.DE', hint: 'WEB.DE addresses', color: '#8a6800', mark: 'W', auth: 'imap', domains: ['web.de'], user: { imap: ['address', 'local'], smtp: ['address', 'local'] },
    imap: imap('imap.web.de'), smtp: smtps('smtp.web.de'), smtpAlso: smtp('smtp.web.de'), dav: dav('caldav.web.de/', 'carddav.web.de/'),
    help: { password: TWO_GERMAN('https://hilfe.web.de/sicherheit/2fa/anwendungsspezifisches-passwort.html'), enable: GERMAN_SWITCH('https://hilfe.web.de/pop-imap/einschalten.html'), note: 'Outside Europe WEB.DE asks for an app password in any case. It switches this access off again when it has not been used for a long time.' },
  },
  {
    id: 'mailcom', listed: false, name: 'mail.com', hint: 'mail.com and its many domains', color: '#1c449b', mark: 'm', auth: 'imap',
    domains: ['mail.com', 'email.com', 'post.com', 'usa.com', 'consultant.com', 'dr.com', 'engineer.com', 'techie.com', 'europe.com', 'london.com', 'myself.com', 'iname.com', 'writeme.com', 'accountant.com', 'cheerful.com', 'linuxmail.org'], mx: /^mx\d+\.mail\.com$/,
    imap: imap('imap.mail.com'), smtp: smtps('smtp.mail.com'), smtpAlso: smtp('smtp.mail.com'), dav: dav('caldav.mail.com/', 'carddav.mail.com/'),
    help: { password: TWO_ENGLISH('https://support.mail.com/security/2fa/application-specific-passwords.html'), enable: ENGLISH_SWITCH('https://support.mail.com/pop-imap/toggle.html'), paid: 'mail.com offers access for mail apps with mail.com Premium only.' },
  },
  {
    id: 'att', listed: false, name: 'AT&T Mail', hint: 'AT&T, BellSouth, SBCGlobal and others', color: '#0d6ebd', mark: 'T', auth: 'imap', appPassword: true, mx: /^mx-att\.mail\.am0\.yahoodns\.net$/,
    domains: ['att.net', 'ameritech.net', 'bellsouth.net', 'currently.com', 'flash.net', 'nvbell.net', 'pacbell.net', 'prodigy.net', 'sbcglobal.net', 'snet.net', 'swbell.net', 'wans.net'],
    imap: imap('imap.mail.att.net'), smtp: smtps('smtp.mail.att.net'), smtpAlso: smtp('smtp.mail.att.net'),
    help: { password: password('secure mail key', 'always', 'https://www.att.com/support/article/email-support/KM1240308/', 'Sign in at AT&T and open your profile, then Settings.', 'Choose Add secure mail key.', 'Copy the 16 characters.'), note: 'AT&T deletes the key when the account is locked. Then a new one is needed.' },
  },
  {
    id: 'comcast', listed: false, name: 'Xfinity Mail', hint: 'comcast.net addresses', color: '#5a23b9', mark: 'C', auth: 'imap', domains: ['comcast.net', 'xfinity.com'], imap: imap('imap.comcast.net'), smtp: smtps('smtp.comcast.net'), smtpAlso: smtp('smtp.comcast.net'),
    moved: { to: 'yahoo', text: 'Comcast is moving its mailboxes to Yahoo. If yours has moved, connect it as Yahoo Mail with an app password made at Yahoo. Your address stays the same.' },
    help: { enable: page('https://www.xfinity.com/support/articles/third-party-email-access', 'Open Xfinity Email, then the gear, then Settings, then Security.', 'Tick the box under Third Party Access Security.') },
  },
  { id: 'cox', listed: false, name: 'Cox Mail', hint: 'cox.net addresses, hosted by Yahoo', color: '#00629b', mark: 'C', auth: 'imap', appPassword: true, domains: ['cox.net'], imap: imap('imap.mail.yahoo.com'), smtp: smtps('smtp.mail.yahoo.com'), smtpAlso: smtp('smtp.mail.yahoo.com'), help: { password: YAHOO_PASSWORD, note: `Yahoo looks after cox.net mail. ${YAHOO_NOTE}` } },
  { id: 'verizon', listed: false, name: 'Verizon Mail', hint: 'verizon.net addresses, hosted by AOL', color: '#b3241c', mark: 'V', auth: 'imap', appPassword: true, domains: ['verizon.net'], imap: imap('imap.aol.com'), smtp: smtps('smtp.verizon.net'), smtpAlso: smtps('smtp.aol.com'), help: { password: AOL_PASSWORD, note: 'AOL looks after verizon.net mail. Sign in there with your whole verizon.net address.' } },
  {
    id: 'spectrum', listed: false, name: 'Spectrum', hint: 'Charter, Spectrum and Road Runner addresses', color: '#005a9c', mark: 'S', auth: 'imap', domains: ['charter.net', 'spectrum.net'], imap: imap('mobile.charter.net'), smtp: smtp('mobile.charter.net'),
    zones: [{ domains: ['twc.com'], regional: /(^|\.)rr\.com$/, imap: imap('mail.twc.com'), smtp: smtp('mail.twc.com') }], help: {},
  },
  {
    id: 'yandex', listed: false, name: 'Yandex Mail', hint: 'Yandex addresses', color: '#b3261e', mark: 'Y', auth: 'imap', appPassword: true, domains: ['yandex.com', 'yandex.ru', 'yandex.by', 'yandex.kz', 'yandex.ua', 'ya.ru', 'narod.ru'], mx: /(^|\.)yandex\.(net|ru)$/,
    user: { imap: ['local', 'address'], smtp: ['local', 'address'] }, imap: imap('imap.yandex.com'), smtp: smtps('smtp.yandex.com'),
    zones: [{ domains: [], mx: /(^|\.)yandex\.(net|ru)$/, user: null }], // own domains sign in with the whole address
    help: {
      password: password('app password', 'always', 'https://id.yandex.com/security/app-passwords', 'Open Yandex ID, then App passwords.', 'Choose Mail as the type and give it a name.', 'Copy the password it shows.'),
      enable: page('https://yandex.com/support/yandex-360/customers/mail/en/mail-clients/others', 'Open Yandex Mail, then the settings, then Email clients.', 'Allow access from the server imap.yandex.com.', 'Tick App passwords and OAuth tokens, then save.'),
      paid: 'Organisations are reported to need a paid Yandex 360 plan for mail apps.',
    },
  },
  {
    id: 'mailru', listed: false, name: 'Mail.ru', hint: 'Mail.ru, Inbox, List and Bk addresses', color: '#1555c0', mark: '@', auth: 'imap', appPassword: true, domains: ['mail.ru', 'inbox.ru', 'list.ru', 'bk.ru', 'internet.ru'], mx: /(^|\.)mail\.ru$/, imap: imap('imap.mail.ru'), smtp: smtps('smtp.mail.ru'),
    help: { password: password('password for external applications', 'always', 'https://help.mail.ru/mail/login/mailer/', 'Open the Mail.ru settings, then Security.', 'Choose Passwords for external applications and add one.', 'Copy the password it shows.'), paid: 'Free mailboxes are reported to need a paid Mail.ru subscription for mail apps.' },
  },
  {
    id: 'tonline', listed: false, name: 'T-Online', hint: 'Telekom in Germany', color: '#b8005f', mark: 'T', auth: 'imap', appPassword: true, domains: ['t-online.de', 'magenta.de'], imap: imap('secureimap.t-online.de'), smtp: smtps('securesmtp.t-online.de'), smtpAlso: smtp('securesmtp.t-online.de'),
    help: { password: password('password for email programs', 'always', 'https://www.telekom.de/hilfe/apps-dienste/e-mail/programm-passwort-verwalten', 'Open the E-Mail Center, then the gear, then Alle Einstellungen anzeigen.', 'Open Passwörter.', 'Set a Passwort für E-Mail-Programme.') },
  },
  {
    id: 'orange', listed: false, name: 'Orange', hint: 'Orange and Wanadoo in France', color: '#b85000', mark: 'O', auth: 'imap', domains: ['orange.fr', 'wanadoo.fr'], imap: imap('imap.orange.fr'), smtp: smtps('smtp.orange.fr'),
    help: { enable: page('https://assistance.orange.fr/', 'Open Mail Orange and go to its settings.', 'Allow access by POP and IMAP and save. It is off for new mailboxes.'), note: 'Orange recommends a separate mail password. You set it in your customer area under Connexion et Sécurité.' },
  },
  {
    id: 'libero', listed: false, name: 'Libero Mail', hint: 'Libero, Iol, Blu and Inwind in Italy', color: '#0b6e4f', mark: 'L', auth: 'imap', domains: ['libero.it', 'iol.it', 'blu.it', 'inwind.it', 'giallo.it'], imap: imap('imapmail.libero.it'), smtp: smtps('smtp.libero.it'),
    help: { password: password('app password', 'two-step', 'https://aiuto.libero.it/articolo/sicurezza/cose-la-password-sicura/', 'Open your Libero account and its security settings.', 'With Password Sicura on, create a password for the mail app.', 'Copy the password it shows.') },
  },
  {
    id: 'ionos', listed: false, name: 'IONOS', hint: 'Mail with your own domain at IONOS', color: '#003d8f', mark: 'I', auth: 'imap', domains: [], mx: /(^|\.)(ionos\.(com|de|co\.uk|es|fr|it|mx|ca)|kundenserver\.de|1and1\.com)$/, imap: imap('imap.ionos.com'), smtp: smtps('smtp.ionos.com'), smtpAlso: smtp('smtp.ionos.com'),
    zones: [{ domains: ['online.de'], mx: /(^|\.)(ionos|kundenserver)\.de$/, imap: imap('imap.ionos.de'), smtp: smtps('smtp.ionos.de'), smtpAlso: smtp('smtp.ionos.de') }], help: { note: 'Use the password of this mailbox, not the one of your IONOS contract.' },
  },
  { id: 'godaddy', listed: false, name: 'GoDaddy', hint: 'GoDaddy Professional Email', color: '#0b6b6b', mark: 'G', auth: 'imap', domains: [], mx: /(^|\.)secureserver\.net$/, imap: imap('imap.secureserver.net'), smtp: smtps('smtpout.secureserver.net'), help: { note: 'Use the password of this mailbox, not the one of your GoDaddy account.' } },
  { id: 'titan', listed: false, name: 'Titan', hint: 'Mail with your own domain at Titan', color: '#3a2fb0', mark: 'T', auth: 'imap', domains: [], mx: /(^|\.)titan\.email$/, imap: imap('imap.titan.email'), smtp: smtps('smtp.titan.email'), help: { note: 'Titan may ask you to allow other mail apps in its settings first.' } },
  {
    id: 'namecheap', listed: false, name: 'Private Email', hint: 'Namecheap Private Email', color: '#a33f14', mark: 'N', auth: 'imap', appPassword: true, domains: [], mx: /(^|\.)privateemail\.com$/, imap: imap('mail.privateemail.com'), smtp: smtps('mail.privateemail.com'), smtpAlso: smtp('mail.privateemail.com'),
    help: { password: password('application password', 'always', 'https://www.namecheap.com/support/knowledgebase/article.aspx/1179/2175/general-private-email-configuration-for-mail-clients-and-mobile-devices/', 'Open Private Email in the browser, then its security settings.', 'Create an application password for this mailbox.', 'Copy the password it shows.') },
  },
  { id: 'hostinger', listed: false, name: 'Hostinger', hint: 'Mail with your own domain at Hostinger', color: '#5025d1', mark: 'H', auth: 'imap', domains: [], mx: /(^|\.)hostinger\.(com|in)$/, imap: imap('imap.hostinger.com'), smtp: smtps('smtp.hostinger.com'), smtpAlso: smtp('smtp.hostinger.com'), help: { note: 'Use the password of this mailbox, not the one of your Hostinger account.' } },
  {
    id: 'ovh', listed: false, name: 'OVHcloud', hint: 'MX Plan mail with your own domain', color: '#1b2a8f', mark: 'O', auth: 'imap', domains: ['ovh.net'], mx: /^(mx\d*|redirect)\.(mail\.)?ovh\.net$/, imap: imap('imap.mail.ovh.net'), smtp: smtps('smtp.mail.ovh.net'), smtpAlso: smtp('smtp.mail.ovh.net'),
    zones: [{ domains: [], mx: /^mx\d*\.(mail\.)?ovh\.ca$/, imap: imap('imap.mail.ovh.ca'), smtp: smtps('smtp.mail.ovh.ca'), smtpAlso: smtp('smtp.mail.ovh.ca') }], help: { note: 'Email Pro and Exchange plans at OVHcloud use other servers. Their names are in the OVHcloud control panel.' },
  },
  { id: 'gandi', listed: false, name: 'Gandi', hint: 'Mail with your own domain at Gandi', color: '#1f6f3d', mark: 'G', auth: 'imap', domains: ['gandi.net'], mx: /(^|\.)gandi\.net$/, imap: imap('mail.gandi.net'), smtp: smtps('mail.gandi.net'), smtpAlso: smtp('mail.gandi.net'), help: { note: 'Use the password of this mailbox, not the one of your Gandi account.' } },
  {
    id: 'tuta', listed: false, name: 'Tuta', hint: 'Tuta and Tutanota addresses', color: '#8c1d2f', mark: 'T', auth: 'imap', domains: ['tuta.com', 'tutanota.com', 'tutanota.de', 'tutamail.com', 'tuta.io', 'keemail.me'], mx: /(^|\.)tutanota\.de$/, imap: imap(''), smtp: smtp(''),
    cannot: { any: 'Tuta can only be read in its own apps. It is encrypted, and Tuta offers no way in for other mail apps.' }, help: { note: 'Tuta explains this at tuta.com/security.' },
  },

  // The last entry is the one for everything else.
  { id: 'imap', name: 'Other (IMAP)', hint: 'Any mailbox with IMAP and SMTP', color: '#475569', mark: '@', auth: 'imap', domains: [], imap: imap(''), smtp: smtp(''), user: { imap: ['address', 'local'], smtp: ['address', 'local'] }, help: {} },
];

/** The services a person can pick from. */
export const PROVIDERS = ALL_PROVIDERS.filter((p) => p.listed !== false);

export const providerById = (id) => ALL_PROVIDERS.find((p) => p.id === id) || ALL_PROVIDERS[ALL_PROVIDERS.length - 1];

/** Split an address: accepts capitals, spaces around it and a pasted "Name <address>". Null when it is not a full address. */
export function parseAddress(email) {
  const text = String(email).trim(), bare = /<([^<>]+)>$/.exec(text)?.[1] ?? text;
  const m = /^([^\s@<>(),;:"]+)@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/u.exec(bare);
  return m && { address: `${m[1]}@${m[2].toLowerCase()}`, local: m[1], domain: m[2].toLowerCase() };
}

const owns = (x, domain) => x.domains.includes(domain) || !!x.regional?.test(domain);
/** The service a domain belongs to, or one that keeps mail for it when the names of its mail servers (`mx`) are given. */
export function providerFor(domain, mx = []) {
  const own = ALL_PROVIDERS.find((p) => owns(p, domain) || p.zones?.some((z) => owns(z, domain)));
  if (own) return own;
  // The first mail server decides. The most exact pattern goes first: AOL and AT&T also run on Yahoo's servers.
  for (const host of mx) {
    const hits = ALL_PROVIDERS.filter((p) => p.mx?.test(host) || p.zones?.some((z) => z.mx?.test(host)));
    if (hits.length) return hits.find((p) => p.mx?.source.startsWith('^')) || hits[0];
  }
  return null;
}

/** Servers, user name forms and help of a service for one domain: { imap, smtp, smtpAlso, user, dav, help }. */
export function settingsFor(provider, domain = '', mx = []) {
  const own = provider.zones?.find((z) => owns(z, domain)) || (!owns(provider, domain) && provider.zones?.find((z) => mx.some((host) => z.mx?.test(host)))) || {};
  return {
    imap: own.imap || provider.imap, smtp: own.smtp || provider.smtp, smtpAlso: own.imap ? own.smtpAlso || null : provider.smtpAlso || null,
    user: { imap: ['address'], smtp: ['address'], ...('user' in own ? own.user : provider.user) }, dav: own.dav || provider.dav || null, help: { ...provider.help, ...own.help },
  };
}

/** Work out the service from an address. Unknown domains fall back to IMAP with guessed host names. */
export function discover(email) {
  const domain = parseAddress(email)?.domain;
  if (!domain) return null;
  const known = providerFor(domain);
  if (known) return { provider: known, guessed: false, ...settingsFor(known, domain) };
  const other = providerById('imap');
  return { provider: other, guessed: true, ...settingsFor(other), imap: imap(`imap.${domain}`), smtp: smtp(`smtp.${domain}`) };
}
