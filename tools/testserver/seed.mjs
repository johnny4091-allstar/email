// Fills a mailbox of the test provider with mail as it really looks: conversations, newsletters, files, pictures in the
// text, invitations, a mailing list, empty subjects, other alphabets, own folders, and as many plain messages as asked for.
//
//   NODE_EXTRA_CA_CERTS=<dir>/ca.pem node tools/testserver/seed.mjs [--base 10000] [--user alice@aurora.test] [--count 300]
import { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const BASE = Number(arg('base', 10000)), USER = arg('user', 'alice@aurora.test'), COUNT = Number(arg('count', 300)), HOUR = 3600000, now = Date.now();
const me = { name: 'Alice Winter', address: USER }, bob = { name: 'Bob Marsh', address: 'bob@aurora.test' }, carol = { name: 'Carol Reyes', address: 'carol@other.test' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAMAAAAIGK1gAAADAFBMVEUePG5GqqDwyHgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHL3/fAAAAdUlEQVR42u3YoRXDMBQEQef6L9ogyNRolcxWMEjvvq5LkiRJkhRp3+K8KnHP6r6ccGsLt7ZwiwvrwC0urAO3uBAQEPB0oIfaWLAHf2BR92+S/lXXv4sP+FmQ9J994gECAgICAgICAgICAgICAgICAgICAr7tBnyfGkPXDuq4AAAAAElFTkSuQmCC', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const p = (...lines) => lines.map((l) => `<p>${l}</p>`).join('');
const stamp = (t) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
const invite = (uid, start, title) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST', 'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + HOUR)}`, `SUMMARY:${title}`, 'LOCATION:Room 4', `ORGANIZER;CN=Bob Marsh:mailto:${bob.address}`, `ATTENDEE;CN=Alice Winter;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${USER}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

const list = [], add = (age, mail, { folder = 'INBOX', seen = false, flags = [] } = {}) => list.push({ mail: { to: me, ...mail, date: new Date(now - age * HOUR) }, folder, flags: [...(seen ? ['\\Seen'] : []), ...flags] });
add(0.2, { from: bob, subject: 'Lunch on Thursday?', html: p('Hi Alice,', 'The new place by the canal has a table for <b>four</b>. Shall I take it?', 'Bob') });
add(1, { from: carol, subject: 'Photos from the harbour', html: `${p('Two from last night.')}<img src="cid:one@pic" alt="Harbour" width="320">${p('More when I am home.')}`, attachments: [{ filename: 'harbour.png', content: PNG, cid: 'one@pic' }, { filename: 'route plan.pdf', content: PDF }] });
add(2, { from: bob, subject: 'Site meeting', text: 'Please say whether you can come.', icalEvent: { method: 'REQUEST', content: invite('seed-1@aurora.test', now + 26 * HOUR, 'Site meeting') } });
add(3, { from: { name: 'Harbour Weekly', address: 'news@weekly.example' }, subject: 'Five walks for a cold weekend', headers: { 'List-Id': '<weekly.example>', 'List-Unsubscribe': '<mailto:leave@aurora.test?subject=leave>', Precedence: 'bulk' }, html: `<table width="600" align="center" bgcolor="#fff4e6"><tr><td style="padding:24px;font-family:Georgia"><img src="https://pictures.example/head.png" width="552" height="120" alt="Harbour Weekly"><h1 style="color:#8a3b12">Five walks</h1><p>Wrap up warm.</p><a href="https://weekly.example/walks">Read more</a><script>window.bad = 1</script></td></tr></table>` });
add(4, { from: { name: 'Nordic Bank', address: 'service@bank-secure.example' }, subject: 'Your account is locked', html: '<p>Dear customer, <a href="https://evil.example/login">https://bank.example/login</a></p>' });
const first = 'seed-root@aurora.test';
add(50, { from: carol, messageId: `<${first}>`, subject: 'Boat paint', html: p('Which blue did we use on the cabin?') }, { seen: true });
add(49, { from: me, to: carol, inReplyTo: `<${first}>`, references: `<${first}>`, messageId: '<seed-2@aurora.test>', subject: 'Re: Boat paint', html: p('The dark one, tin 14.') }, { folder: 'Sent', seen: true });
add(5, { from: carol, inReplyTo: '<seed-2@aurora.test>', references: `<${first}> <seed-2@aurora.test>`, subject: 'Re: Boat paint', html: `${p('Found it, thank you.')}<blockquote>${p('The dark one, tin 14.')}</blockquote>` }, { flags: ['\\Flagged'] });
add(6, { from: { name: '', address: 'no-reply@parcel.example' }, subject: '', text: 'Your parcel is on its way.\n\nNumber: 00123\nhttps://parcel.example/00123' });
add(7, { from: { name: 'Юлия Орлова', address: 'yulia@studio.example' }, subject: 'Привет из Риги 🌊', text: 'Как дела? 你好. مرحبا.' });
add(8, { from: bob, cc: carol, subject: 'Figures for Q3 and the very long subject that nobody ever shortens because the form fills it in by itself', html: p('Attached.'), attachments: [{ filename: 'figures.xlsx', content: Buffer.alloc(40000, 7) }, { filename: 'notes.txt', content: 'Line one\nLine two' }, { filename: 'setup.exe', content: 'MZ not a program' }] });
add(30, { from: { name: 'Lucky Prize', address: 'win@prize.example' }, subject: 'You have won', text: 'Send your bank details.' }, { folder: 'Junk' });
add(31, { from: bob, subject: 'Old agenda', text: 'Not needed any more.' }, { folder: 'Trash', seen: true });
add(32, { from: carol, subject: 'Mooring contract', html: p('Signed copy for your records.'), attachments: [{ filename: 'contract.pdf', content: PDF }] }, { folder: 'Harbour', seen: true });
add(33, { from: carol, subject: 'Winter berth', html: p('Place 22 is free from November.') }, { folder: 'Harbour/Berths' });
add(34, { from: me, to: bob, subject: 'Half a thought', html: p('I was going to say') }, { folder: 'Drafts', seen: true, flags: ['\\Draft'] });
const people = [bob, carol, { name: 'Dana Fox', address: 'dana@studio.example' }, { name: 'Eli Stone', address: 'eli@works.example' }, { name: 'Works Alerts', address: 'alerts@works.example' }], topics = ['Tide table', 'Rope order', 'Engine check', 'Crew list', 'Weather note', 'Fuel receipt', 'Key for the shed', 'Radio test'];
for (let i = 0; i < COUNT; i++) add(60 + i * 3, { from: people[i % people.length], subject: `${topics[i % topics.length]} ${i + 1}`, html: p(`Message number ${i + 1}.`, 'The sea is calm and the word of the day is seaglass.') }, { seen: i % 7 !== 0 });

const client = new ImapFlow({ host: '127.0.0.1', port: BASE + 993, secure: true, servername: 'localhost', auth: { user: USER, pass: arg('password', 'app-password-1') }, logger: false });
await client.connect();
for (const f of new Set(list.map((x) => x.folder))) if (f !== 'INBOX') await client.mailboxCreate(f).catch(() => {});
for (const { mail, folder, flags } of list.sort((a, b) => a.mail.date - b.mail.date)) await client.append(folder, await new MailComposer({ ...mail, keepBcc: true }).compile().build(), flags, mail.date);
await client.logout();
console.log(`${list.length} messages for ${USER}`);
