// One field at a time, filled with a very long run of one awkward piece. Everything the engine does with a message that has
// just arrived must stay quick: a slow pattern would stop sync, sending and saving for as long as it runs.
import { parentPort, workerData } from 'node:worker_threads';
import { readMessage, readEntry } from '../../src/mime/read.js';
import { incoming, outgoing } from '../../src/mime/clean.js';
import { toText } from '../../src/mime/html.js';
import { sniff, activeSvg, safeName } from '../../src/mime/names.js';
import { headersOf, peopleIn, factsOf } from '../../src/mime/message.js';
import { readInvite } from '../../src/mime/invite.js';
import { parseIcs, readSeries, whoIs } from '../../src/planner/ical.js';
import { cardOf, readCard } from '../../src/planner/vcard.js';
import { readMailto } from '../../src/arrivals.js';
import { utf8 } from '../../src/mime/bytes.js';

const mail = (over = {}, body = 'Hello', type = 'text/plain; charset=utf-8', enc = '8bit') => {
  const h = { From: 'Bob <bob@x.example>', To: 'alice@x.example', Subject: 'Hi', Date: 'Tue, 01 Dec 2026 10:00:00 +0100', 'Message-ID': '<a@x>', 'MIME-Version': '1.0', 'Content-Type': type, 'Content-Transfer-Encoding': enc, ...over };
  return utf8(`${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`);
};
const ics = (o = {}) => { const e = { UID: 'u@x', DTSTAMP: '20261201T100000Z', DTSTART: '20261224T100000Z', DTEND: '20261224T110000Z', SUMMARY: 'Lunch', ORGANIZER: 'mailto:bob@x.example', ATTENDEE: 'mailto:alice@x.example', ...o }; return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\n${Object.entries(e).map(([k, v]) => (k === 'DTSTART' && v.startsWith(';') ? `${k}${v}` : `${k}:${v}`)).join('\r\n')}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`; };
const who = whoIs('alice@x.example', 'Alice');
const calendar = (o) => { const s = ics(o); readInvite(s); const c = parseIcs(s); if (c) readSeries(c, who); };
const html = (s) => { const r = incoming(s); toText(r.html, { links: true }); outgoing(r.html); };
const entry = (o = {}, structure) => readEntry({ uid: 1, envelope: { subject: 'Hi', from: [{ name: 'B', address: 'b@x.example' }], to: [{ name: '', address: 'a@x.example' }], date: new Date(1), messageId: '<z@x>', ...o.envelope }, internalDate: new Date(2), size: 5, bodyStructure: structure || { part: '1', type: 'text/plain', parameters: { charset: 'utf-8' }, size: 5 }, headers: utf8(o.headers || 'Message-ID: <z@x>\r\n\r\n'), bodyParts: new Map([['1', utf8(o.body || 'hello')]]) });
const attached = (p) => ({ type: 'multipart/mixed', childNodes: [{ part: '1', type: 'text/plain', parameters: {}, size: 5 }, { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' }, size: 9, ...p }] });

export const FIELDS = {
  ...Object.fromEntries(['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'References', 'In-Reply-To', 'List-Unsubscribe', 'List-Id', 'Authentication-Results', 'Content-Type', 'Content-Disposition', 'Content-ID', 'Content-Transfer-Encoding', 'X-Priority'].map((k) => [`header ${k}`, async (s) => { await readMessage(mail({ [k]: s })); const h = headersOf(utf8(`${k}: ${s}\r\n\r\n`)); factsOf(h, { email: 'bob@x.example' }); }])),
  'header in the list': (s) => { for (const k of ['References', 'List-Unsubscribe', 'Authentication-Results', 'List-Id']) entry({ headers: `${k}: ${s}\r\n\r\n` }); },
  'list: sender': (s) => entry({ envelope: { from: [{ name: s, address: s }], to: [{ name: s, address: `"${s}"@x.example` }] } }),
  'list: subject and id': (s) => entry({ envelope: { subject: s, messageId: `<${s}>` } }),
  'list: text': (s) => { entry({ body: s }); entry({ body: `On Monday wrote ${s}\r\n> a` }); },
  'list: html': (s) => entry({ body: s }, { part: '1', type: 'text/html', parameters: { charset: 'utf-8' }, size: 5 }),
  'list: quoted': (s) => entry({ body: s }, { part: '1', type: 'text/plain', encoding: 'quoted-printable', parameters: { charset: 'utf-8' }, size: 5 }),
  'list: file name': (s) => { entry({}, attached({ dispositionParameters: { filename: `${s}.pdf` } })); entry({}, attached({ dispositionParameters: { filename: `x${s}` }, id: `<${s}>`, type: s, encoding: s })); },
  address: (s) => peopleIn(`"${s}" <a@x.example>, ${s}@x.example, ${s}`),
  'text body': async (s) => { await readMessage(mail({}, s)); await readMessage(mail({}, `On Monday wrote ${s}\r\n> a`)); await readMessage(mail({}, `https://x.example/${s}`)); },
  'flowed body': (s) => readMessage(mail({}, s, 'text/plain; charset=utf-8; format=flowed; delsp=yes')),
  'quoted body': (s) => readMessage(mail({}, s, 'text/plain; charset=utf-8', 'quoted-printable')),
  'html body': (s) => readMessage(mail({}, `<p>${s}</p>`, 'text/html; charset=utf-8')),
  'html attributes': (s) => html(`<div style="${s}" class="${s}"><a href="${s}">x</a><img src="${s}" alt="${s}" style="width:${s}"><td width="${s}">`),
  'html link': (s) => html(`<a href="https://x.example/${s}">x</a><img src="https://x.example/${s}">`),
  'html tag': (s) => html(`<${s}><a ${s}>x</a><!--${s}`),
  'style sheet': (s) => { html(`<style>${s}</style><p>a`); html(`<style>a{background:url(${s}data:image/png)} b{position${s}:fixed}</style><p>a`); html(`<style>@import ${s}</style><style>@font-face ${s}{}</style>`); },
  'multipart text': (s) => readMessage(mail({}, `--m\r\nContent-Type: text/plain; name="${s}"\r\nContent-Disposition: attachment; filename="${s}.pdf"\r\n\r\nx\r\n--m--`, 'multipart/mixed; boundary=m')),
  ...Object.fromEntries(['UID', 'SUMMARY', 'LOCATION', 'DESCRIPTION', 'DTSTART', 'DTEND', 'DURATION', 'RRULE', 'ORGANIZER', 'ATTENDEE', 'STATUS', 'CONFERENCE', 'X-GOOGLE-CONFERENCE', 'EXDATE', 'DTSTAMP', 'SEQUENCE'].map((k) => [`invitation ${k}`, (s) => calendar({ [k]: s })])),
  'invitation zone': (s) => { calendar({ DTSTART: `;TZID=${s}:20261224T100000` }); calendar({ DTSTART: `;TZID="${s}":20261224T100000` }); },
  'contact card': (s) => { for (const k of ['FN', 'N', 'EMAIL', 'TEL', 'BDAY', 'ADR', 'NOTE', 'URL', 'PHOTO', 'ORG']) { const c = cardOf(`BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\n${k}:${s}\r\nEND:VCARD\r\n`); if (c) readCard(c); } },
  'first bytes of a file': (s) => { const b = utf8(s); sniff(b); activeSvg(b); sniff(utf8(`<?xml ?>${s.slice(0, 4000)}`)); },
  'file name': (s) => { safeName(s); safeName(`${s}.pdf`); safeName(`a${s}b`); },
  mailto: (s) => { readMailto(`mailto:${s}`); readMailto(`mailto:a@x.example?subject=${s}`); },
};
export const PIECES = [' ', '\t', '\r\n', '\n\r', '\n ', '.', ',', ';', ':', '=', '"', "'", '(', ')', '<', '>', '@', '&', '#', '%', '\\', '/', '{', '}', '[', ']', '-', '_', '*', '0', 'a', 'a.', 'a@', '@a', '<a@a>', '"a" ', 'a,', '"@ .', '<!--', '<!---->', '-->', '/*', '<a ', '</', '<p>', '&#', '&amp', '=\r\n', '=20', '=?utf-8?q?', '=?utf-8?q?a?= ', 'a=b;', 'url(', 'https://', 'www.', '> ', '\n> ', '\n\n', '\\n', 'On ', 'é', '\u200b', '\u00a0', '😀'];

if (parentPort) {
  const { fields, size } = workerData;
  for (const f of fields) for (const p of PIECES) for (const end of ['', 'x']) {
    const s = p.repeat(Math.ceil(size / p.length)) + end, from = performance.now();
    parentPort.postMessage({ at: `${f} filled with ${JSON.stringify(p)}` });
    let error; try { await FIELDS[f](s); } catch (e) { error = `${e?.name}: ${e?.message}`.slice(0, 160); }
    parentPort.postMessage({ ms: performance.now() - from, error });
  }
  parentPort.postMessage({ done: true });
}
