// Mail services the app knows how to set up, and how it recognises them from an address.
// `auth: 'oauth'` services sign in on the provider's own page; `auth: 'imap'` ones need server details.
// Server names are the providers' published settings.
const imap = (host, port = 993, security = 'SSL/TLS') => ({ host, port, security });
const smtp = (host, port = 587, security = 'STARTTLS') => ({ host, port, security });

export const PROVIDERS = [
  { id: 'outlook', name: 'Outlook.com', hint: 'Outlook, Hotmail, Live and MSN addresses', color: '#0a63c9', mark: 'O', auth: 'oauth', api: 'Microsoft Graph', domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.example'], regional: /^(outlook|hotmail|live|msn)\.[a-z]{2,3}(\.[a-z]{2})?$/, imap: imap('outlook.office365.com'), smtp: smtp('smtp-mail.outlook.com') },
  { id: 'gmail', name: 'Gmail', hint: 'Gmail and Google Workspace', color: '#d33b2c', mark: 'G', auth: 'oauth', api: 'Gmail API', domains: ['gmail.com', 'googlemail.com', 'gmail.example'], imap: imap('imap.gmail.com'), smtp: smtp('smtp.gmail.com') },
  { id: 'microsoft365', name: 'Microsoft 365', hint: 'Work or school, Exchange Online', color: '#0f766e', mark: 'M', auth: 'oauth', api: 'Microsoft Graph', domains: ['northline.example'], imap: imap('outlook.office365.com'), smtp: smtp('smtp.office365.com') },
  { id: 'icloud', name: 'iCloud Mail', hint: 'iCloud, me.com and mac.com', color: '#596070', mark: 'i', auth: 'imap', appPassword: true, domains: ['icloud.com', 'me.com', 'mac.com', 'icloud.example'], imap: imap('imap.mail.me.com'), smtp: smtp('smtp.mail.me.com') },
  { id: 'yahoo', name: 'Yahoo Mail', hint: 'Yahoo, Ymail and Rocketmail', color: '#6b21c8', mark: 'Y', auth: 'oauth', api: 'IMAP with OAuth', domains: ['yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'yahoo.example'], regional: /^(yahoo|ymail)\.[a-z]{2,3}(\.[a-z]{2})?$/, imap: imap('imap.mail.yahoo.com'), smtp: smtp('smtp.mail.yahoo.com', 465, 'SSL/TLS') },
  { id: 'aol', name: 'AOL Mail', hint: 'AOL and AIM addresses', color: '#334155', mark: 'A', auth: 'oauth', api: 'IMAP with OAuth', domains: ['aol.com', 'aim.com', 'aol.example'], imap: imap('imap.aol.com'), smtp: smtp('smtp.aol.com', 465, 'SSL/TLS') },
  { id: 'fastmail', name: 'Fastmail', hint: 'Fastmail and custom domains', color: '#1d4e89', mark: 'F', auth: 'imap', appPassword: true, domains: ['fastmail.com', 'fastmail.fm', 'fastmail.example'], imap: imap('imap.fastmail.com'), smtp: smtp('smtp.fastmail.com', 465, 'SSL/TLS') },
  { id: 'zoho', name: 'Zoho Mail', hint: 'Zoho and hosted domains', color: '#a16207', mark: 'Z', auth: 'imap', appPassword: true, domains: ['zoho.com', 'zohomail.com', 'zoho.example'], imap: imap('imap.zoho.com'), smtp: smtp('smtp.zoho.com', 465, 'SSL/TLS') },
  { id: 'gmx', name: 'GMX', hint: 'GMX and Mail.com', color: '#1c449b', mark: 'X', auth: 'imap', domains: ['gmx.com', 'gmx.net', 'gmx.de', 'gmx.example'], imap: imap('imap.gmx.com'), smtp: smtp('mail.gmx.com') },
  { id: 'proton', name: 'Proton Mail', hint: 'Needs Proton Mail Bridge on this computer', color: '#5b3fd6', mark: 'P', auth: 'imap', bridge: true, domains: ['proton.me', 'protonmail.com', 'pm.me', 'proton.example'], imap: imap('127.0.0.1', 1143, 'STARTTLS'), smtp: smtp('127.0.0.1', 1025, 'STARTTLS') },
  { id: 'exchange', name: 'Exchange Server', hint: 'A company server you run yourselves', color: '#4d5b2a', mark: 'E', auth: 'server', domains: [], imap: imap(''), smtp: smtp('') },
  { id: 'imap', name: 'Other (IMAP)', hint: 'Any mailbox with IMAP and SMTP', color: '#475569', mark: '@', auth: 'imap', domains: [], imap: imap(''), smtp: smtp('') },
];

export const providerById = (id) => PROVIDERS.find((p) => p.id === id) || PROVIDERS[PROVIDERS.length - 1];

/** Work out the service from an address. Unknown domains fall back to IMAP with guessed host names. */
export function discover(email) {
  const text = String(email).trim(), bare = /<([^<>]+)>$/.exec(text)?.[1] ?? text; // accept a pasted "Name <address>"
  const domain = /^[^\s@<>(),;:"]+@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/u.exec(bare)?.[1].toLowerCase();
  if (!domain) return null;
  const known = PROVIDERS.find((p) => p.domains.includes(domain) || p.regional?.test(domain));
  if (known) return { provider: known, guessed: false, imap: known.imap, smtp: known.smtp };
  return { provider: providerById('imap'), guessed: true, imap: imap(`imap.${domain}`), smtp: smtp(`smtp.${domain}`) };
}
