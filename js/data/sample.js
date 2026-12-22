// The sample mailbox: four accounts, about five weeks of mail, contacts, calendars, tasks and rules.
// All dates are worked out from today, so the mailbox looks lived in whenever it is opened.
import { at, MIN, startOfDay, addDays, fmtFull } from '../lib/dates.js';

// --- days -----------------------------------------------------------------------------------------
// The mail is written in English, so the day names inside it are too, whatever language the reader uses.
const en = (o) => { const f = new Intl.DateTimeFormat('en-GB', o); return (t) => f.format(new Date(t)); };
const weekday = en({ weekday: 'long' }), dayMonth = en({ day: 'numeric', month: 'long' });
const dayShort = (t) => `${en({ weekday: 'short' })(t)} ${en({ day: 'numeric', month: 'short' })(t)}`;
const dayLong = (t) => `${weekday(t)} ${dayMonth(t)}`;
const clock = en({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const isWorkday = (n) => ![0, 6].includes(new Date(at(n, 12)).getDay());
/** Day offset of the k-th working day after today (k > 0) or before it (k < 0). */
const work = (k) => { let n = 0; for (let left = Math.abs(k); left > 0;) { n += Math.sign(k); if (isWorkday(n)) left -= 1; } return n; };
/** Day offset of the next Sunday (0) to Saturday (6) that is at least `min` days away. */
const next = (dow, min = 1) => { let n = min; while (new Date(at(n, 12)).getDay() !== dow) n += 1; return n; };
const mmdd = (t) => { const d = new Date(t); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** A time `minutes` before now, counting only the hours between 07:00 and 22:45, when people write. */
const ago = (minutes) => {
  let t = Date.now(), left = minutes;
  for (;;) {
    const day = startOfDay(t), close = at7(day, 22, 45), open = at7(day, 7, 0);
    if (t > close) t = close;
    if (t >= open) {
      const room = (t - open) / MIN;
      if (left <= room) return t - left * MIN;
      left -= room;
    }
    t = at7(addDays(day, -1), 22, 45);
  }
};
const at7 = (day, h, m) => { const d = new Date(day); d.setHours(h, m, 0, 0); return d.getTime(); };

// --- people ---------------------------------------------------------------------------------------
const ME = {
  outlook: { name: 'Robin Hale', email: 'robin.hale@outlook.example' },
  gmail: { name: 'Robin Hale', email: 'robin.hale@gmail.example' },
  work: { name: 'Robin Hale', email: 'robin@northline.example' },
  icloud: { name: 'Robin Hale', email: 'robin.hale@icloud.example' },
};
const who = (name, email) => ({ name, email });
const P = {
  priya: who('Priya Nair', 'priya@northline.example'),
  tomas: who('Tomas Berg', 'tomas@northline.example'),
  amara: who('Amara Osei', 'amara@northline.example'),
  joon: who('Joon Park', 'joon@northline.example'),
  leo: who('Leo Fontaine', 'leo@fontaine.example'),
  camille: who('Camille Fontaine', 'camille@fontaine.example'),
  hana: who('Hana Sato', 'hana.sato@ridgeparks.example'),
  daniel: who('Daniel Okafor', 'daniel.okafor@fastmail.example'),
  mika: who('Mika Lindqvist', 'mika@lindqvist-engineers.example'),
  sigrid: who('Sigrid Nordvik', 'sigrid@nordviktimber.example'),
  erik: who('Erik Halden', 'erik@haldenglass.example'),
  marek: who('Marek Novak', 'marek@stonepath.example'),
  ingrid: who('Ingrid Hale', 'ingrid.hale@icloud.example'),
  jonas: who('Jonas Hale', 'jonas.hale@gmail.example'),
  ruth: who('Ruth Hale', 'ruth.hale@yahoo.example'),
  elsie: who('Elsie Hale', 'elsie.hale@icloud.example'),
  maya: who('Maya Torres', 'maya.torres@gmail.example'),
  sam: who('Sam Whitlock', 'sam.whitlock@proton.example'),
  ines: who('Ines Duarte', 'ines.duarte@gmail.example'),
  rosa: who('Rosa Lindgren', 'rosa.lindgren@outlook.example'),
};
const firm = (name, email, color) => ({ name, email, color, square: true });
const S = {
  halden: firm('Halden Glass', 'orders@haldenglass.example', '#0e7490'),
  forge: firm('Forge', 'notifications@forge.example', '#30343d'),
  week: firm('Northline Calendar', 'calendar@northline.example', '#0f766e'),
  fenwick: firm('Fenwick Insurance', 'renewals@fenwick.example', '#5b3a86'),
  rail: firm('Nordsud Rail', 'bookings@nordsud-rail.example', '#16233f'),
  largo: firm('Casa do Largo', 'hello@casadolargo.example', '#b4532a'),
  trailhead: firm('Trailhead Supply', 'news@trailhead.example', '#14532d'),
  oak: firm('Oak and Ember', 'letters@oakandember.example', '#8a3b12'),
  commons: firm('Commons', 'digest@commons.example', '#5145b0'),
  runners: firm('Ridge Runners', 'group@commons.example', '#0369a1'),
  rooms: firm('Slow Rooms', 'post@slowrooms.example', '#6b5b4d'),
  hall: firm('Harbour Hall', 'tickets@harbourhall.example', '#9d174d'),
  library: firm('City Library', 'no-reply@citylibrary.example', '#3f6212'),
  bank: firm('Harbour Bank', 'alerts@harbourbank.example', '#0b5c5c'),
  postlane: firm('Postlane', 'track@postlane.example', '#1f2430'),
  dental: firm('Harbour Dental', 'reception@harbourdental.example', '#2563a8'),
  energy: firm('Strandby Energy', 'billing@strandbyenergy.example', '#a15c07'),
  kestrel: firm('Kestrel Coffee', 'hello@kestrelcoffee.example', '#4a2c1d'),
  hire: firm('Bolt and Beam Hire', 'desk@boltandbeam.example', '#b45309'),
  boiler: firm('Varme Heating', 'service@varmeheating.example', '#a33a1c'),
  washer: firm('Lindahl Appliances', 'warranty@lindahl.example', '#475569'),
  cycles: firm('Harbour Cycles', 'shop@harbourcycles.example', '#0f5132'),
};

// --- small pieces of mail -------------------------------------------------------------------------
const SIGN = {
  outlook: '<p>Robin Hale<br>555 0110</p>',
  gmail: '<p>Robin</p>',
  work: '<p>Robin Hale<br>Project lead, Northline<br>555 0118, Harbour Street 14</p>',
  icloud: '<p>Robin</p>',
};
const sig = (html) => `<div data-signature>${html}</div>`;
const quote = (from, date, html) => `<div data-quote><p>On ${fmtFull(date)}, ${from.name} &lt;${from.email}&gt; wrote:</p><blockquote>${html}</blockquote></div>`;
const LINK = 'https://www.example.com';
const euro = (n) => `€${n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

/** First page of an attached document, drawn on white paper. */
const paper = (inner) => `<div style="background:#ffffff;color:#1c1f26;font-size:14px;line-height:1.5">${inner}</div>`;
const th = (t, right) => `<th style="text-align:${right ? 'right' : 'left'};font-weight:600;padding:7px 10px 7px 0;border-bottom:1px solid #9aa0ab;font-size:13px">${t}</th>`;
const td = (t, right) => `<td style="text-align:${right ? 'right' : 'left'};padding:7px 10px 7px 0;border-bottom:1px solid #e2e0da;vertical-align:top">${t}</td>`;
const grid = (head, rows, rights = []) => `<table style="width:100%;border-collapse:collapse;font-size:13px;margin:0 0 16px"><tr>${head.map((h, i) => th(h, rights.includes(i))).join('')}</tr>${rows.map((r) => `<tr>${r.map((c, i) => td(c, rights.includes(i))).join('')}</tr>`).join('')}</table>`;
const h1 = (t, extra = '') => `<h1 style="margin:0 0 6px;font-size:22px;line-height:1.25;${extra}">${t}</h1>`;
const note = (t) => `<p style="margin:0 0 14px;color:#595d68;font-size:13px">${t}</p>`;
const sheetCell = (t, head) => `<td style="border:1px solid #cfd3da;padding:5px 9px;white-space:nowrap;${head ? 'background:#eef1f4;font-weight:600;' : ''}">${t}</td>`;
const spreadsheet = (rows) => `<table style="border-collapse:collapse;font-size:13px"><tr>${sheetCell('', true)}${rows[0].map((_, i) => sheetCell('ABCDEFGHIJ'[i], true)).join('')}</tr>${rows.map((r, n) => `<tr>${sheetCell(n + 1, true)}${r.map((c) => sheetCell(c, n === 0)).join('')}</tr>`).join('')}</table>`;

/** A designed mail: its own look on a white sheet, at most 600px wide. `pre` is the line shown in the list. */
const designed = (pre, inner) => `<div style="display:none;max-height:0;overflow:hidden">${pre}</div><div style="max-width:600px;margin:0 auto;font-size:15px;line-height:1.55;color:#1c1f26">${inner}</div>`;
const button = (text, path, ground, ink = '#ffffff') => `<a href="${LINK}/${path}" style="display:inline-block;padding:11px 20px;border-radius:6px;background:${ground};color:${ink};font-weight:600;text-decoration:none">${text}</a>`;
const foot = (text) => `<div style="padding:18px 24px 4px;color:#5c6270;font-size:13px;line-height:1.5">${text}</div>`;

let fileNo = 0;
const TYPES = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', png: 'image/png', jpg: 'image/jpeg', zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const file = (name, size, extra = {}) => ({ id: `a-${++fileNo}`, name, size, type: TYPES[name.split('.').pop()], ...extra });
/** One message. The address of the account is filled in as sender for sent mail and as recipient for the rest. */
const mail = (id, account, folder, thread, from, subject, date, html, extra = {}) => ({
  id, account, folder, thread, from: from || ME[account], to: [ME[account]], cc: [], bcc: [], subject, html, date,
  unread: false, flagged: false, pinned: false, importance: 'normal', categories: [], bucket: 'focused', tab: 'primary', attachments: [], ...extra,
});
const OTHER = { bucket: 'other', tab: 'updates' };

// --- dates several parts of the mailbox talk about --------------------------------------------------
function plan() {
  const lisbon = next(4, 13); // a Thursday about two weeks away
  return {
    review: work(1), glass: work(2), timberOld: work(2), timber: work(4), dentist: work(5), permit: work(6),
    boiler: work(8), invoiceDue: work(10), fair: lisbon + 6,
    sunday: next(0, 1), climb: next(6, 1), mum: next(6, 8), lisbon, home: lisbon + 5,
  };
}

export function sampleState() {
  fileNo = 0;
  const D = plan(), events = sampleEvents(D);
  return {
    accounts: [
      { id: 'outlook', provider: 'outlook', label: 'Personal', name: 'Robin Hale', email: ME.outlook.email, color: '#0a63c9', signature: SIGN.outlook, folders: [{ id: 'f-home', name: 'House' }, { id: 'f-receipts', name: 'Receipts' }], autoReply: { on: false, start: null, end: null, message: '' } },
      { id: 'gmail', provider: 'gmail', label: 'Gmail', name: 'Robin Hale', email: ME.gmail.email, color: '#d33b2c', signature: SIGN.gmail, folders: [{ id: 'f-trips', name: 'Trips' }], autoReply: { on: false, start: null, end: null, message: '' } },
      { id: 'work', provider: 'microsoft365', label: 'Northline', name: 'Robin Hale', email: ME.work.email, color: '#0f766e', signature: SIGN.work, folders: [{ id: 'f-fjord', name: 'Fjord cabin' }, { id: 'f-suppliers', name: 'Suppliers' }, { id: 'f-timber', name: 'Timber', parent: 'f-suppliers' }], autoReply: { on: false, start: at(D.lisbon, 17), end: at(D.home + 1, 8), message: `<p>Hello, I am away until ${dayLong(at(D.home + 1))} and will answer when I am back.</p><p>For anything about a site, please write to Tomas Berg (tomas@northline.example). For drawings, Priya Nair (priya@northline.example) can help.</p><p>Robin</p>` } },
      { id: 'icloud', provider: 'icloud', label: 'Family', name: 'Robin Hale', email: ME.icloud.email, color: '#596070', signature: SIGN.icloud, folders: [], autoReply: { on: false, start: null, end: null, message: '' } },
    ],
    messages: [...workMail(D, events), ...gmailMail(D), ...outlookMail(D), ...familyMail(D)],
    categories: [{ id: 'c-client', name: 'Client', color: '#1a43a8' }, { id: 'c-money', name: 'Money', color: '#17693a' }, { id: 'c-travel', name: 'Travel', color: '#0e7c9c' }, { id: 'c-family', name: 'Family', color: '#b02a6b' }, { id: 'c-urgent', name: 'Urgent', color: '#c8202f' }],
    contacts: sampleContacts(D),
    calendars: [{ id: 'cal-work', account: 'work', name: 'Northline', color: '#0f766e', visible: true }, { id: 'cal-personal', account: 'outlook', name: 'Personal', color: '#0a63c9', visible: true }, { id: 'cal-gmail', account: 'gmail', name: 'Trips', color: '#d33b2c', visible: true }, { id: 'cal-family', account: 'icloud', name: 'Family', color: '#b02a6b', visible: true }],
    events,
    taskLists: [{ id: 'l-tasks', name: 'Tasks', color: '#1a43a8' }, { id: 'l-cabin', name: 'Fjord cabin', color: '#0f766e' }, { id: 'l-home', name: 'Home', color: '#b02a6b' }],
    tasks: sampleTasks(D),
    rules: [
      { id: 'r-1', name: 'Receipts to one folder', on: true, match: 'any', stop: true, when: [{ field: 'subject', op: 'contains', value: 'receipt' }], then: [{ do: 'move', value: 'f-receipts' }, { do: 'category', value: 'c-money' }] },
      { id: 'r-2', name: 'Mark Fjord cabin mail as client work', on: true, match: 'all', stop: false, when: [{ field: 'account', op: 'is', value: 'work' }, { field: 'subject', op: 'contains', value: 'Fjord cabin' }], then: [{ do: 'category', value: 'c-client' }] },
      { id: 'r-3', name: 'Newsletters to Other', on: true, match: 'any', stop: false, when: [{ field: 'body', op: 'contains', value: 'unsubscribe' }, { field: 'from', op: 'contains', value: 'newsletter' }], then: [{ do: 'other' }] },
      { id: 'r-4', name: 'Site photos from Tomas', on: false, match: 'all', stop: false, when: [{ field: 'from', op: 'is', value: P.tomas.email }, { field: 'attachment', op: 'present', value: '' }], then: [{ do: 'move', value: 'f-fjord' }] },
    ],
    templates: [
      { id: 'tp-1', name: 'Thanks, received', subject: '', html: '<p>Thanks, I have it. I will read it properly and reply by tomorrow.</p>' },
      { id: 'tp-2', name: 'First reply to an enquiry', subject: 'Your cabin project', html: '<p>Thank you for writing to Northline.</p><p>To see whether we are the right studio for you, it would help to know three things:</p><ul><li>where the plot is, and how you reach it</li><li>roughly how many people should sleep there</li><li>when you would like to use it for the first time</li></ul><p>A photo or two of the place is worth more than any drawing at this stage. After that we usually suggest a half hour call.</p>' },
      { id: 'tp-3', name: 'Site visit confirmed', subject: 'Site visit confirmed', html: '<p>The visit is confirmed. Please wear shoes with a proper sole, the last stretch of path is wet rock.</p><p>We meet at the boat shed. If you are running late, call Tomas on 555 0127.</p>' },
      { id: 'tp-4', name: 'Quote is too high', subject: '', html: '<p>Thank you for the quote. It is above what we have set aside for this part of the work.</p><p>Before we look elsewhere: is there a grade, a finish or a delivery week that would bring it down? We are flexible on all three.</p>' },
    ],
    blocked: [{ id: 'winner@prize-desk.example' }],
    arrived: [],
    settings: { look: 'dark', density: 'cosy', readingPane: 'right', inboxStyle: 'focused', conversations: true, previewLines: 1, undoSend: 10, images: 'ask', keys: 'outlook', swipeRight: 'archive', swipeLeft: 'trash', notifications: true, weekStart: 1, dayStart: 8, dayEnd: 18, defaultAccount: 'outlook', afterMove: 'next', sideCollapsed: false, attachmentCheck: true },
  };
}

// --- Northline ------------------------------------------------------------------------------------
function workMail(D, events) {
  const T = [P.priya, P.tomas], deadline = at(D.glass, 12);
  const fjord = 'Fjord cabin: final elevations';
  const d1 = at(work(-3), 10, 5), d2 = at(work(-2), 8, 50), d3 = at(work(-2), 11, 32), d4 = at(work(-1), 16, 41);
  const first = `<p>Hi all,</p><p>Here is the full set of elevations. The south side is close to done, the other three still move a little. I would like your eyes on these points before I draw them for the last time:</p><ol><li>North wall: one wide window, or two narrow ones?</li><li>The sill in the small bedroom. At 90 cm you see sky, lower down you would see the water.</li><li>Steps from the deck. Tomas, do they land where the rock allows it?</li></ol><p>Comments by ${weekday(at(work(-1)))} evening would be perfect.</p>`;
  const leo1 = `<p>Good morning,</p><p>We printed the south side and stuck it on the fridge. Our daughter has already claimed the small bedroom, so yes, please lower that window. She wants to see boats from bed.</p><p>Two narrow windows to the north, we think. Camille is worried about the cold on that side and one big pane looks out on the woodshed anyway.</p><p>One thing we were not sure about: does the dark timber stay this dark, or does it go grey with the years?</p><p>Leo</p>`;
  const robin1 = `<p>Good call on both windows, Leo. Priya will bring the bedroom sill down to 45 cm, low enough to see the water lying down and still high enough for a bed underneath.</p><p>About the timber: it is charred and oiled larch, so it starts almost black and softens to a deep brown over ten years or so. It does not go grey unless you stop oiling it. Sigrid has a wall you can visit that is eight years old, and I am happy to drive you there.</p><p>Tomas, could you check the steps with the tape rather than the drawing?</p>`;
  const tomas1 = `<p>Went out with the tape. The steps as drawn would land on the split boulder, and I am not blasting that. Move them 1.2 m to the east and they come down on a flat ledge with room to stand a kayak.</p><p>The rest fits. Foundation posts are within 8 mm of the drawing, the worst one is number 6.</p><p>Tomas</p>`;
  const quoteDoc = 'Quote 5518, larch cladding';
  return [
    // the conversation the app opens with
    mail('m-fjord-1', 'work', 'inbox', 't-fjord', P.priya, fjord, d1, first + sig('<p>Priya Nair<br>Architect, Northline</p>'), { cc: [P.tomas, P.leo], categories: ['c-client'], attachments: [file('Elevations-draft-4.pdf', 1843200, { preview: elevationsDoc('Draft 4', dayMonth(d1), 'For comments') })] }),
    mail('m-fjord-2', 'work', 'inbox', 't-fjord', P.leo, `Re: ${fjord}`, d2, leo1 + quote(P.priya, d1, first), { cc: [...T, P.camille], categories: ['c-client'] }),
    mail('m-fjord-3', 'work', 'sent', 't-fjord', null, `Re: ${fjord}`, d3, robin1 + sig(SIGN.work) + quote(P.leo, d2, leo1), { to: [P.leo], cc: [...T, P.camille], categories: ['c-client'] }),
    mail('m-fjord-4', 'work', 'inbox', 't-fjord', P.tomas, `Re: ${fjord}`, d4, tomas1 + quote(ME.work, d3, robin1), { cc: [P.priya], categories: ['c-client'] }),
    mail('m-1', 'work', 'inbox', 't-fjord', P.priya, `Re: ${fjord}`, Date.now() - 25 * MIN, `<p>The elevations are final, Robin. This is the view from the water, on a clear winter night.</p><p><img src="cid:cabin-hero" alt="Drawing of the Fjord cabin under the northern lights: a dark timber cabin with a long lit window front above a rocky shore" width="1200"></p><p>What changed since draft 4:</p><ul><li>The bedroom sill is down to 45 cm, so you see the water from bed.</li><li>Two narrow windows to the north instead of one wide one.</li><li>The deck steps moved 1.2 m east and land on Tomas's ledge.</li><li>All five front panes are now the same size, which saves Leo about €900.</li></ul><p>Can you approve the window schedule by ${weekday(deadline)} noon? Halden start cutting that afternoon, and after that every change costs us a pane.</p>${sig('<p>Priya Nair<br>Architect, Northline<br>555 0142</p>')}${quote(P.tomas, d4, tomas1)}`, { cc: [P.tomas], unread: true, pinned: true, categories: ['c-client'], attachments: [
      file('Fjord-cabin-elevations.pdf', 2411724, { preview: elevationsDoc('Final', dayMonth(at(0)), 'For construction') }),
      file('cabin-elevations.png', 861184, { picture: 'cabin-elevations' }),
      file('Window-schedule.xlsx', 48128, { preview: windowSheet() }),
    ] }),

    mail('m-2', 'work', 'inbox', 't-review', P.tomas, 'Invitation: Site review', ago(110), `<p>Hi Robin,</p><p>Before the timber arrives I want us to walk the deck line and the steps together. We need about an hour and a half on site, boat from the pier at 09:20.</p><p>Marek joins for the first half to talk about drainage behind the north wall. Bring boots, the ledge is slippery.</p>`, { unread: true, invite: {
      uid: 'u-review', title: 'Site review', start: at(D.review, 10), end: at(D.review, 11, 30), location: 'Fjord site, boat shed', online: false, notes: 'Boat leaves the pier at 09:20. Deck line, steps, drainage behind the north wall.', organizer: P.tomas,
      guests: [{ ...P.priya, status: 'yes' }, { ...P.marek, status: 'maybe' }, { ...ME.work, status: 'waiting' }],
    } }),

    mail('m-invoice', 'work', 'inbox', 't-invoice', P.amara, 'Halden Glass deposit: needs your approval', ago(190), `<p>Hi Robin,</p><p>Invoice HG-2031 came in for the Fjord cabin glazing. It is the 40% deposit we agreed, ${euro(8640)} plus VAT, ${euro(10800)} in total. I checked it against order 7714 and the numbers match.</p><p>It is above my limit, so I need a yes from you before I can pay. It is due on ${dayLong(at(D.invoiceDue))}, but they only reserve the glass once the money is there.</p><p>Thanks,<br>Amara</p>${sig('<p>Amara Osei<br>Finance, Northline<br>555 0133</p>')}`, { unread: true, importance: 'high', categories: ['c-money'], attachments: [file('Invoice-HG-2031.pdf', 187392, { preview: invoiceDoc(D) })] }),

    mail('m-shelter-1', 'work', 'sent', 't-shelter', null, 'Ridge shelter: any news on the permit?', at(work(-2), 14, 12), `<p>Hi Hana,</p><p>We have a crew free for two weeks from ${dayLong(at(D.permit + 7))}. It would suit the ridge shelter very well, if the parks board has decided by then.</p><p>Do you have a feeling for when they will answer? I can hold the crew until the end of this week.</p>${sig(SIGN.work)}`, { to: [P.hana], categories: ['c-client'] }),
    mail('m-shelter-2', 'work', 'inbox', 't-shelter', P.hana, 'Re: Ridge shelter: any news on the permit?', ago(300), `<p>Hello Robin,</p><p>Good news, the board said yes. The letter should reach you by post, a scan is attached.</p><p>There are two conditions, and I do not think either will trouble you:</p><ul><li>helicopter lifts only before 10:00, because of the walkers</li><li>no concrete on the ridge, so the screw anchors from your second drawing it is</li></ul><p>Please keep the crew. Could you send me the final drawings and a one page plan for the lifts? The rangers will want to know which mornings to close the path.</p><p>Kind regards,<br>Hana Sato<br>Ridge Parks</p>`, { unread: true, flagged: true, categories: ['c-client'], attachments: [file('Permit-ridge-shelter.pdf', 322560, { preview: paper(`${note('Ridge Parks Board, building on protected land')}${h1('Permit 118: shelter on the ridge path')}<p>The board grants Northline permission to build one open timber shelter with a floor area of up to 14 m² at marker 31 of the ridge path.</p><p><b>Conditions</b></p><ol><li>Helicopter lifts take place before 10:00.</li><li>Foundations use screw anchors. No concrete is poured on the ridge.</li><li>The path is closed for lifts by rangers, who are told at least five days ahead.</li></ol><p>The permit is valid for twelve months from the date of this letter.</p><p>Signed for the board,<br>H. Sato</p>`) })] }),

    mail('m-sigrid', 'work', 'inbox', 't-larch', P.sigrid, `Larch cladding: delivery moves to ${weekday(at(D.timber))}`, at(-1, 15, 18), `<p>Hi Robin,</p><p>I have to move your delivery. One of our two drying kilns stopped on the weekend and your boards are still at 19% moisture. I would rather bring them late than wet.</p><p>New date: <b>${dayLong(at(D.timber))}</b>, on the pier by 08:00, instead of ${weekday(at(D.timberOld))}.</p><p>If the crew cannot wait, I can send the first third on time from another batch. It is the same grade, slightly lighter before oiling. Tell me by tomorrow which you prefer.</p><p>Sorry for the trouble,<br>Sigrid</p>${sig('<p>Nordvik Timber, sawmill and drying<br>555 0175</p>')}`, { flagged: true, importance: 'high', categories: ['c-urgent'] }),

    mail('m-joon', 'work', 'inbox', 't-handles', P.joon, 'Door handles, three options', at(-1, 11, 26), `<p>Hi Priya, hi Robin,</p><p>I ordered samples of three door handles and they are on the window sill in room 2:</p><ul><li><b>Black steel lever</b>, €62, eight weeks</li><li><b>Turned birch knob on a steel plate</b>, €48, in stock</li><li><b>Leather pull</b>, €31, in stock, but it will stain by the sea</li></ul><p>I like the birch one, it is warm when you touch it on a cold morning. @Robin can you say if the budget is fine with the steel one, in case Leo prefers it? We need fourteen.</p><p>Joon</p>`, { to: [P.priya, ME.work], unread: true, mention: true }),

    mail('m-okafor-1', 'work', 'inbox', 't-okafor', P.daniel, 'A small house by a lake: would you take this on?', at(work(-2), 21, 7), `<p>Dear Northline team,</p><p>A friend walked past your shelter on the ridge path, sat in it through a hailstorm, and has not stopped talking about it since. That is how I found you.</p><p>My wife and I own a plot by a small lake, about 1,900 m², with an old boathouse that is past saving. We would like to put up a house for two people that can sleep six when our children visit. Nothing large. What matters to us is that it is warm, that it is quiet, and that we can look after it ourselves when we are eighty.</p><p>Is this the kind of work you do, and if so, are you taking on anything new this year? Our budget is around €260,000, and we are not in a hurry.</p><p>I can send photos and the survey whenever you like.</p><p>With kind regards,<br>Daniel Okafor<br>555 0186</p>`, { flagged: true, categories: ['c-client'] }),
    mail('m-okafor-2', 'work', 'drafts', 't-okafor', null, 'Re: A small house by a lake: would you take this on?', at(work(-1), 9, 48), `<p>Dear Daniel,</p><p>Thank you for your letter, and please thank your friend for sitting out the hail. It is exactly the kind of work we do.</p><p>We have room for one new project from the summer. Before we talk about drawings I would like to see the place, so if you send the survey and some photos I can</p>${sig(SIGN.work)}`, { to: [P.daniel], kind: 'reply', replyTo: 'm-okafor-1' }),

    mail('m-forge', 'work', 'inbox', 't-forge', S.forge, '[northline/configurator] Window prices use the old glass list (#214)', at(-1, 9, 3), `<p><b>joon-park</b> opened issue #214 and assigned it to you.</p><p>The configurator on the website still reads last year's glass prices. A customer picked five panes of 2400 x 2300 and got a total that is €740 too low.</p><p>Steps:</p><ol><li>Open the configurator and choose "Long front"</li><li>Set the number of panes to 5</li><li>Compare the total with the price list from Halden</li></ol><pre>GET /prices?item=pane-2400x2300
{ "item": "pane-2400x2300", "eur": 2832, "list": "previous" }</pre><p>Expected: 2980, from the current list.</p><p><a href="${LINK}/configurator/issues/214">View issue #214</a></p>`, { ...OTHER }),

    mail('m-week', 'work', 'inbox', 't-week', S.week, 'Your week at Northline', weekStart() - 6 * 60 * MIN, weekDigest(events), { ...OTHER, designed: true }),

    mail('m-larch-1', 'work', 'f-timber', 't-quote', P.sigrid, quoteDoc, at(work(-9), 13, 20), `<p>Hi Robin,</p><p>As promised, the quote for the cladding, with the oil included. I kept the price per square metre from the shelter job.</p><p>The boards come from one stand of trees, so the grain will match across the long side. If you order by the end of next week I can plan the drying around your dates.</p><p>Sigrid</p>`, { attachments: [file('Quote-5518.xlsx', 36864, { preview: spreadsheet([['Item', 'Quantity', 'Unit price', 'Total'], ['Larch 21 x 145, charred', '214 m²', '€58.00', '€12,412.00'], ['Corner boards', '38 m', '€11.50', '€437.00'], ['Oil, first coat', '214 m²', '€6.20', '€1,326.80'], ['Boat freight to the pier', '1', '€690.00', '€690.00'], ['Total without VAT', '', '', '€14,865.80']]) })] }),
    mail('m-larch-2', 'work', 'sent', 't-quote', null, `Re: ${quoteDoc}`, at(work(-8), 9, 41), `<p>Thanks Sigrid, that works for us. Please go ahead with the full amount as quoted.</p><p>Tomas will call you about the pier. Only one truck fits at a time and the crane needs half an hour to get there.</p>${sig(SIGN.work)}`, { to: [P.sigrid], cc: [P.tomas, P.amara] }),

    mail('m-halden', 'work', 'f-suppliers', 't-halden', S.halden, 'Order 7714 is confirmed', at(work(-7), 10, 32), `<p>Dear Robin,</p><p>Thank you for your order. We have booked the following for you:</p><table cellpadding="6"><tr><th align="left">Pane</th><th align="left">Size</th><th align="right">Number</th></tr><tr><td>Triple glazing, fixed</td><td>2400 x 2300 mm</td><td align="right">5</td></tr><tr><td>Triple glazing, tilt</td><td>1800 x 1500 mm</td><td align="right">2</td></tr><tr><td>Triple glazing, fixed</td><td>400 x 1900 mm</td><td align="right">2</td></tr><tr><td>Triple glazing, fixed</td><td>1500 x 1200 mm</td><td align="right">1</td></tr><tr><td>Frosted, tilt</td><td>600 x 600 mm</td><td align="right">1</td></tr></table><p></p><p>Cutting starts on ${dayLong(deadline)} in the afternoon. Changes to sizes are free of charge until noon that day.</p><p>Halden Glass<br>Order desk, 555 0161</p>`),

    mail('m-site-1', 'work', 'f-fjord', 't-foundation', P.tomas, 'Fjord cabin: posts are in', at(work(-6), 17, 22), `<p>All fourteen posts are set and the first beams are on. The rock was kinder than the survey said, we only had to drill two of them twice.</p><p><img src="cid:site-photo" alt="The building site on the shore: timber posts and beams on bare rock, with the fjord behind" width="960"></p><p>Tomorrow we do the cross bracing, then the site is ready for timber. The generator is loud, so I promised the neighbour we stop at five.</p><p>Tomas</p>`, { cc: [P.priya], categories: ['c-client'], attachments: [file('Posts-from-the-pier.jpg', 3145728, { picture: 'site-photo' })] }),
    mail('m-site-2', 'work', 'sent', 't-foundation', null, 'Re: Fjord cabin: posts are in', at(work(-6), 18, 5), `<p>That looks excellent. Can I send the photo to Leo and Camille? They have been asking when there will be something to see.</p><p>And thank you for being kind to the neighbour.</p>${sig(SIGN.work)}`, { to: [P.tomas], cc: [P.priya], categories: ['c-client'] }),
    mail('m-plan', 'work', 'f-fjord', 't-plan', P.priya, 'Fjord cabin: floor plan, revision C', at(work(-13), 14, 8), `<p>Hi Robin,</p><p>Revision C is attached. The bathroom swapped places with the store, so all the pipes run in one wall now and the living room gains 60 cm.</p><p><img src="cid:plan" alt="Floor plan of the cabin with a living room, two bedrooms, a bathroom and a deck" width="960"></p><p>The small table on the drawing is 1.6 m long. If the Fontaines really are eight at the holidays, the long bench under the window takes four more.</p><p>Priya</p>`, { cc: [P.tomas], categories: ['c-client'], attachments: [file('Floor-plan-rev-C.png', 742400, { picture: 'plan' }), file('Living-room.jpg', 1974272, { picture: 'cabin-interior' })] }),

    mail('m-slips-1', 'work', 'archive', 't-slips', P.amara, 'Expenses: two slips are missing', at(work(-4), 9, 15), `<p>Hi Robin,</p><p>I am closing the month and two of your card payments have no slip: ${euro(48)} at Bolt and Beam Hire and ${euro(23.4)} at Kestrel Coffee.</p><p>A photo is fine.</p><p>Amara</p>`, { categories: ['c-money'] }),
    mail('m-slips-2', 'work', 'sent', 't-slips', null, 'Re: Expenses: two slips are missing', at(work(-4), 12, 40), `<p>Found both. The hire was the laser level for the Fjord cabin, the coffee was the meeting with Hana.</p><p>Sorry to keep you waiting, and thank you for catching it.</p>${sig(SIGN.work)}`, { to: [P.amara], categories: ['c-money'], attachments: [file('Slips.pdf', 412672, { preview: paper(`${h1('Slips, two pages')}${grid(['Shop', 'What for', 'Amount'], [['Bolt and Beam Hire', 'Laser level, one day', euro(48)], ['Kestrel Coffee', 'Meeting with Ridge Parks', euro(23.4)]], [2])}`) })] }),
    mail('m-loads', 'work', 'archive', 't-loads', P.mika, 'Fjord cabin: roof loads are fine', at(work(-17), 16, 30), `<p>Hello Robin,</p><p>I went through the roof again with 4.5 kN/m² of snow, which is more than the coast has seen in fifty years. The beams stay below 70% of what they can take, so Priya can keep the thin edge she likes.</p><p>One request: please use the longer screws at the two outer posts. It is written on page 3.</p><p>Best,<br>Mika</p>`, { cc: [P.priya], categories: ['c-client'], attachments: [file('Roof-calculation.pdf', 958464, { preview: paper(`${note('Lindqvist Engineers')}${h1('Fjord cabin: roof calculation')}<p>Snow load 4.5 kN/m², wind load 1.1 kN/m², timber class C30.</p>${grid(['Part', 'Load', 'Capacity', 'Use'], [['Main beams', '18.4 kN', '27.1 kN', '68%'], ['Rafters', '3.9 kN', '6.2 kN', '63%'], ['Outer posts', '22.0 kN', '41.5 kN', '53%']], [1, 2, 3])}`) })] }),

    mail('m-fenwick', 'work', 'inbox', 't-fenwick', S.fenwick, 'Site insurance ends in three weeks', at(work(-4), 10, 10), `<p>Dear Robin Hale,</p><p>The insurance for your building site at the fjord ends on <b>${dayMonth(at(work(-4) + 21))}</b>. If the work goes on after that date, please tell us the new end date and the value of what has been built so far.</p><p>Extending it by three months costs ${euro(418)}. It takes one phone call or a short reply to this message.</p><p>Fenwick Insurance<br>555 0190</p>`, { categories: ['c-money'], snoozedUntil: at(D.timber, 8) }),
    mail('m-lifts', 'work', 'scheduled', 't-lifts', null, 'Ridge shelter: drawings and lift plan', ago(210), `<p>Hi Hana,</p><p>Here are the final drawings for the ridge shelter and the plan for the lifts.</p><ul><li>Two mornings, 07:30 to 09:45, six lifts each</li><li>Path closed between markers 30 and 32 while the helicopter is up</li><li>Everything is off the ridge by the second evening</li></ul><p>If the rangers would rather have a different morning, any day that week works for us.</p>${sig(SIGN.work)}`, { to: [P.hana], cc: [P.tomas], sendAt: at(D.review, 8), categories: ['c-client'], attachments: [file('Ridge-shelter-final.pdf', 1548288, { preview: paper(`${note('Northline, ridge shelter')}${h1('Lift plan')}${grid(['Morning', 'Lifts', 'What', 'Weight'], [['First', '6', 'Anchors, floor beams, tools', '2,900 kg'], ['Second', '6', 'Wall frames, roof, bench', '3,400 kg']], [1, 3])}<p>Path closed between markers 30 and 32 from 07:15 to 10:00 on both mornings.</p>`) })] }),

    mail('m-seo', 'work', 'junk', 't-seo', who('Growth Team', 'rank@first-page-now.example'), 'Your site is not on page 1', at(-3, 4, 12), `<p>Hello Sir or Madam,</p><p>We have checked your website and found 37 critical errors. Our experts can bring you to the first page in 14 days, guaranteed.</p><p>Reply YES for a free report.</p>`, { unread: true, ...OTHER, tab: 'promotions' }),
    mail('m-crm', 'work', 'trash', 't-crm', who('Kyle Brandt', 'kyle@pipelinely.example'), 'Did you see my last three messages?', at(work(-5), 15, 55), `<p>Hey Robin,</p><p>Just floating this to the top of your inbox. Studios your size lose 30% of their leads to messy follow-up, and I would love to show you how we fix that in fifteen minutes.</p><p>Does ${weekday(at(work(-3)))} work?</p><p>Kyle</p>`, { ...OTHER, tab: 'promotions', trashedFrom: 'inbox' }),
  ];
}

const weekStart = () => { const t = new Date(startOfDay()); t.setDate(t.getDate() - ((t.getDay() + 6) % 7)); return t.getTime(); };
/** The mail that lists this week's work meetings, taken from the calendar so the two always agree. */
function weekDigest(events) {
  const monday = weekStart(), rows = [];
  for (let n = 0; n < 5; n += 1) {
    const day = addDays(monday, n), dow = new Date(day).getDay();
    const list = events.filter((e) => e.calendar === 'cal-work' && !e.allDay && e.repeat !== 'weekdays' && startOfDay(e.start) <= day && (startOfDay(e.start) === day || (e.repeat === 'weekly' && new Date(e.start).getDay() === dow)))
      .map((e) => ({ title: e.title, place: e.location, when: `${clock(e.start)} to ${clock(e.end)}`, key: clock(e.start) })).sort((a, b) => (a.key < b.key ? -1 : 1));
    rows.push(`<tr><td style="vertical-align:top;padding:12px 16px 12px 0;border-top:1px solid #dfe5e3;width:92px"><b>${weekday(day)}</b><br><span style="color:#5b6664;font-size:13px">${dayMonth(day)}</span></td><td style="vertical-align:top;padding:12px 0;border-top:1px solid #dfe5e3">${list.length ? list.map((e) => `<div style="margin:0 0 8px">${e.title}<br><span style="color:#5b6664;font-size:13px">${e.when}${e.place ? `, ${e.place}` : ''}</span></div>`).join('') : '<span style="color:#5b6664">No meetings</span>'}</td></tr>`);
  }
  return designed(`The week of ${dayMonth(monday)}, with stand-up every day at 09:30.`, `<div style="padding:22px 24px 4px"><h1 style="margin:0 0 4px;font-size:24px;line-height:1.2;color:#0b4f4a">Your week</h1><p style="margin:0 0 18px;color:#5b6664">${dayMonth(monday)} to ${dayMonth(addDays(monday, 4))}. Stand-up is at 09:30 every day.</p><table style="width:100%;border-collapse:collapse">${rows.join('')}</table><p style="margin:14px 0 6px"><a href="${LINK}/calendar" style="color:#0b4f4a">Open the studio calendar</a></p></div>${foot('You get this on Sunday evenings because you are part of Northline.')}`);
}

const elevationsDoc = (rev, date, status) => paper(`${note(`Northline, project 24-07. ${status}`)}${h1('Fjord cabin: elevations')}<p style="margin:0 0 14px">${rev}, ${date}. Drawn by Priya Nair, scale 1:100 on A3.</p><p style="margin:0 0 14px"><img src="cid:cabin-elevations" alt="South and east elevation with dimensions" style="width:100%;height:auto;display:block"></p>${grid(['Sheet', 'Side', 'Status'], [['A-201', 'South, to the water', status], ['A-202', 'North, to the woodshed', status], ['A-203', 'East and west', status]])}`);
const windowSheet = () => spreadsheet([['Ref', 'Room', 'Width', 'Height', 'Sill', 'Glass', 'Opens', 'Number'], ['W1', 'Living room', '2400', '2300', '0', 'Triple', 'Fixed', '5'], ['W2', 'Large bedroom', '1800', '1500', '750', 'Triple', 'Tilt', '1'], ['W3', 'Small bedroom', '1800', '1500', '450', 'Triple', 'Tilt', '1'], ['W4', 'Kitchen, north', '400', '1900', '300', 'Triple', 'Fixed', '1'], ['W5', 'Living room, north', '400', '1900', '300', 'Triple', 'Fixed', '1'], ['W6', 'Bathroom', '600', '600', '1500', 'Frosted', 'Tilt', '1'], ['W7', 'Hall, west', '1500', '1200', '950', 'Triple', 'Fixed', '1']]);
const invoiceDoc = (D) => paper(`<table style="width:100%;border-collapse:collapse;margin:0 0 18px"><tr><td style="vertical-align:top;padding:0"><b style="font-size:20px;color:#0e7490">Halden Glass</b><br><span style="color:#595d68;font-size:13px">Quay Road 3, 555 0161</span></td><td style="vertical-align:top;text-align:right;padding:0;font-size:13px">Invoice <b>HG-2031</b><br>Date ${dayMonth(at(work(-2)))}<br>Due ${dayMonth(at(D.invoiceDue))}</td></tr></table><p style="margin:0 0 16px">To: Northline, Harbour Street 14<br>For the attention of Amara Osei</p>${grid(['Description', 'Amount'], [['Glazing for the Fjord cabin, order 7714. Deposit, 40% of €21,600.00', euro(8640)], ['VAT 25%', euro(2160)], ['<b>To pay</b>', `<b>${euro(10800)}</b>`]], [1])}${note('Glass is reserved when the deposit arrives. The rest is due after delivery to the pier.')}`);

// --- Gmail ----------------------------------------------------------------------------------------
function gmailMail(D) {
  const out = at(D.lisbon, 17, 52), arrive = at(D.lisbon + 1, 14, 20), back = at(D.lisbon + 4, 15, 40), home = at(D.home, 12, 5);
  const robinLisbon = `<p>Ines, I did it, I booked the train. I arrive on ${weekday(arrive)} afternoon and leave again on ${weekday(back)}, so we have the whole weekend.</p><p>What should I not miss? I have been once, for a day, and it rained. I want tiles, hills and something good to eat, in whichever order you think is right.</p><p>Robin</p>`;
  const robinLisbonAt = at(-2, 21, 14);
  return [
    mail('m-rail', 'gmail', 'inbox', 't-rail', S.rail, 'Your night train to Lisbon is booked (K7RM2Q)', at(-2, 20, 46), designed(`Leaves ${weekday(out)} at ${clock(out)} from Harbour Central, coach 12, berth 21.`, `
      <div style="padding:16px 24px;background:#16233f;color:#ffffff;border-radius:6px 6px 0 0"><table style="width:100%;border-collapse:collapse"><tr><td style="padding:0;font-size:17px;font-weight:700">Nordsud Rail</td><td style="padding:0;text-align:right;font-size:14px">Booking K7RM2Q</td></tr></table></div>
      <img data-remote="train" alt="A night train crossing a bridge" width="600" style="display:block;width:100%;height:auto;border-radius:0">
      <div style="padding:22px 24px 0"><h1 style="margin:0 0 8px;font-size:25px;line-height:1.2">You are booked to Lisbon, Robin</h1><p style="margin:0 0 18px">Your berth is made up when you board. Breakfast comes to the door about an hour before arrival.</p>
      ${ride('Out', out, 'Harbour Central', arrive, 'Lisbon Oriente', 'Coach 12, berth 21')}${ride('Back', back, 'Lisbon Oriente', home, 'Harbour Central', 'Coach 9, berth 14')}
      <table style="width:100%;border-collapse:collapse;margin:0 0 18px"><tr><td style="padding:4px 0">Single sleeper, out</td><td style="padding:4px 0;text-align:right">${euro(164)}</td></tr><tr><td style="padding:4px 0">Single sleeper, back</td><td style="padding:4px 0;text-align:right">${euro(149)}</td></tr><tr><td style="padding:8px 0 4px;border-top:1px solid #c9ced9"><b>Paid by card</b></td><td style="padding:8px 0 4px;border-top:1px solid #c9ced9;text-align:right"><b>${euro(313)}</b></td></tr></table>
      <p style="margin:0 0 8px">${button('View booking', 'booking/K7RM2Q', '#16233f')}</p></div>
      ${foot('Tickets can be exchanged free of charge until 48 hours before departure. Show the attached PDF or the code K7RM2Q to the conductor.')}`), { ...OTHER, bucket: 'focused', pinned: true, categories: ['c-travel'], designed: true, attachments: [file('Tickets-K7RM2Q.pdf', 214016, { preview: paper(`${note('Nordsud Rail, ticket for one traveller')}${h1('Harbour Central to Lisbon Oriente')}${grid(['Journey', 'Leaves', 'Arrives', 'Place'], [['Out', `${dayShort(out)}, ${clock(out)}`, `${dayShort(arrive)}, ${clock(arrive)}`, 'Coach 12, berth 21'], ['Back', `${dayShort(back)}, ${clock(back)}`, `${dayShort(home)}, ${clock(home)}`, 'Coach 9, berth 14']])}<p>Traveller: Robin Hale<br>Booking: <b>K7RM2Q</b></p>`) })] }),

    mail('m-ines-1', 'gmail', 'sent', 't-ines', null, 'I am coming to Lisbon', robinLisbonAt, robinLisbon, { to: [P.ines], categories: ['c-travel'] }),
    mail('m-ines-2', 'gmail', 'inbox', 't-ines', P.ines, 'Re: I am coming to Lisbon', ago(405), `<p>Finally! I had started to think you were afraid of our hills.</p><p>Here is my plan, tell me if it is too much:</p><p><b>${weekday(arrive)}</b>: drop your bag, then we walk up to the viewpoint behind my street and do nothing until it is dark. Dinner at my aunt's place, she cooks on ${weekday(arrive)}s and does not take no for an answer.</p><p><b>${weekday(at(D.lisbon + 2))}</b>: the tile museum in the morning, before the groups. Then the old tram, once, because you have to. In the afternoon I show you the timber boathouse I told you about, I think you will want to measure it.</p><p><b>${weekday(at(D.lisbon + 3))}</b>: the river, a long lunch, and the bookshop with the cat.</p><p>Bring shoes with grip. The pavement is beautiful and it wants to kill you.</p><p>Beijinhos,<br>Ines</p>${quote(ME.gmail, robinLisbonAt, robinLisbon)}`, { unread: true, categories: ['c-travel'] }),

    mail('m-3', 'gmail', 'inbox', 't-news', S.trailhead, 'Boots that hold on wet rock', ago(250), designed('We walked the coast path in the rain for three weeks to choose them.', `
      <div style="padding:18px 24px;border-bottom:3px solid #14532d"><b style="font-size:20px;color:#14532d">Trailhead Supply</b></div>
      <img data-remote="boots" alt="Brown leather walking boots with red laces" width="600" style="display:block;width:100%;height:auto;border-radius:0">
      <div style="padding:22px 24px 4px"><h1 style="margin:0 0 10px;font-size:26px;line-height:1.2;color:#12291b">Boots that hold on wet rock</h1><p style="margin:0 0 14px">Three of us walked the coast path in the rain, in eleven different pairs. We sell two of them. The Ketil has a soft sole that bends with the stone, and a leather upper you can grease and wear for ten years.</p><p style="margin:0 0 22px">${button('See the Ketil, €189', 'shop/ketil', '#14532d')}</p></div>
      <table style="width:100%;border-collapse:collapse;border-top:1px solid #dce4dd"><tr><td style="width:46%;padding:20px 0 20px 24px;vertical-align:middle"><img data-remote="jacket" alt="A yellow rain jacket" width="270" style="display:block;width:100%;height:auto;border-radius:4px"></td><td style="padding:20px 24px 20px 20px;vertical-align:middle"><b style="font-size:17px">Skerry rain jacket</b><p style="margin:6px 0 10px">Two layers, taped seams, pockets high enough for a rucksack belt. €240</p><a href="${LINK}/shop/skerry" style="color:#14532d;font-weight:600">See colours</a></td></tr></table>
      ${foot(`Trailhead Supply, Pier Road 2. You signed up in our shop. <a href="${LINK}/unsubscribe" style="color:#5c6270">Unsubscribe</a>`)}`), { unread: true, bucket: 'other', tab: 'promotions', designed: true, unsubscribe: true }),

    mail('m-oak', 'gmail', 'inbox', 't-oak', S.oak, 'The dome lamp is back, in two new colours', at(-3, 8, 30), designed('Forty lamps, spun and enamelled in one small workshop.', `
      <div style="padding:26px 24px 18px;text-align:center"><span style="font-family:Georgia,'Times New Roman',serif;font-size:24px;color:#6b2c0d">Oak and Ember</span></div>
      <img data-remote="lamp" alt="A small enamelled dome lamp, switched on, on a wooden shelf" width="600" style="display:block;width:100%;height:auto;border-radius:0">
      <div style="padding:26px 24px 6px;text-align:center"><h1 style="margin:0 auto 12px;max-width:420px;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:27px;line-height:1.25;color:#3a1a0a">The dome lamp is back</h1><p style="margin:0 auto 18px;max-width:440px">Hanne spins the shades one at a time, and it takes her until noon to make six. This time there are forty: the brick red you know, a sea green, and a warm white.</p><p style="margin:0 0 20px">${button('Choose a colour, €128', 'shop/dome-lamp', '#8a3b12')}</p></div>
      ${foot(`<span style="display:block;text-align:center">You are on the list because you asked about the red one. <a href="${LINK}/unsubscribe" style="color:#5c6270">Unsubscribe</a></span>`)}`), { bucket: 'other', tab: 'promotions', designed: true, unsubscribe: true }),

    mail('m-commons', 'gmail', 'inbox', 't-commons', S.commons, 'Maya and 6 others posted this week', at(-1, 18, 0), designed('Maya finished the sauna, Sam lost a glove, and Joon has a question about stairs.', `
      <div style="padding:20px 24px 6px"><b style="font-size:20px;color:#5145b0">Commons</b><h1 style="margin:14px 0 4px;font-size:22px;line-height:1.25">What your people posted</h1></div>
      ${post('Maya Torres', '#b02a6b', 'Finished the sauna by the lake. Four months, two builders, one very patient dog.', '48 likes, 12 replies')}${post('Sam Whitlock', '#0f766e', 'Lost: one left glove, blue, somewhere between the car park and the second belay. Reward: a coffee.', '9 likes, 5 replies')}${post('Joon Park', '#a15c07', 'Does anyone have a photo of a stair with treads thinner than 30 mm that does not feel like a ladder?', '21 likes, 17 replies')}
      <div style="padding:16px 24px 4px">${button('Open Commons', 'commons', '#5145b0')}</div>${foot(`Sent once a week. <a href="${LINK}/unsubscribe" style="color:#5c6270">Unsubscribe</a> or change how often in your settings.`)}`), { unread: true, bucket: 'other', tab: 'social', designed: true, unsubscribe: true }),
    mail('m-runners', 'gmail', 'inbox', 't-runners', S.runners, `Ridge Runners: route for ${dayLong(at(D.sunday))}`, at(-2, 12, 15), `<p><b>Maya Torres</b> posted in Ridge Runners:</p><p>On ${dayLong(at(D.sunday))} we do the lighthouse loop, 9.4 km with 260 m up. Start at 08:30 at the bus stop, back by ten for buns. The bridge at the mill is closed, so we take the shore path instead.</p><p>Eleven people are coming, among them Sam Whitlock and Joon Park.</p><p><a href="${LINK}/commons/ridge-runners">Reply in the group</a></p>`, { bucket: 'other', tab: 'social' }),

    mail('m-sam', 'gmail', 'inbox', 't-climb', P.sam, `Climbing on ${weekday(at(D.climb))}?`, at(-1, 19, 52), `<p>Hey,</p><p>The forecast for ${weekday(at(D.climb))} is dry and there is hardly any wind. Fancy the slab above the quarry? I would like another go at the one we ran away from last time.</p><p>I can pick you up at 08:15. I have the rope, you have the good quickdraws. Back in town by four, I promised to cook.</p><p>Say yes before Maya does, there are only two seats.</p><p>Sam</p>`, { unread: true }),

    mail('m-rooms', 'gmail', 'inbox', 't-rooms', S.rooms, 'Letter 41: rooms with one good window', at(-5, 7, 40), designed('Most rooms need less glass than we give them. They need it in the right place.', `
      <div style="padding:28px 24px 8px;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:1.65;color:#2a2622"><p style="margin:0 0 22px;color:#6b5b4d;font-size:15px">Slow Rooms, letter 41</p><h1 style="margin:0 0 18px;font-weight:400;font-size:30px;line-height:1.2">Rooms with one good window</h1>
      <p style="margin:0 0 16px">There is a kitchen on an island I visit every year. It has one window, about as wide as a table, and it is set so low that you have to sit down to see the sea. Everybody sits down.</p><p style="margin:0 0 16px">I have measured a lot of rooms since, and I keep finding the same thing. Most of them need less glass than we give them. They need it in the right place: beside the chair, at the end of the corridor, next to the sink.</p><p style="margin:0 0 16px">A large window gives you the view all day, and after a week you stop seeing it. A small one asks you to go and look.</p>
      <h2 style="margin:26px 0 10px;font-weight:400;font-size:21px">Three to look up</h2><ul style="margin:0 0 18px;padding-left:22px"><li style="margin:0 0 8px">A pilot's lookout with a window the shape of the horizon</li><li style="margin:0 0 8px">A school where every sill is at the height of a seven year old</li><li style="margin:0 0 8px">A chapel with one pane, turned to the morning</li></ul><p style="margin:0 0 8px">Until the next one,<br>Agnes</p></div>
      ${foot(`Slow Rooms is written by Agnes Moe and paid for by its readers. <a href="${LINK}/unsubscribe" style="color:#5c6270">Unsubscribe</a>`)}`), { unread: true, bucket: 'other', tab: 'updates', designed: true, unsubscribe: true }),

    mail('m-largo', 'gmail', 'f-trips', 't-largo', S.largo, 'Your room at Casa do Largo', at(-2, 22, 3), designed(`Three nights from ${dayLong(arrive)}, breakfast on the terrace.`, `
      <img data-remote="lisbon" alt="A hill of white and coloured houses with a yellow tram and the river behind" width="600" style="display:block;width:100%;height:auto;border-radius:6px 6px 0 0">
      <div style="padding:22px 24px 0"><h1 style="margin:0 0 8px;font-size:24px;line-height:1.2;color:#8a3b1c">We look forward to seeing you, Robin</h1><p style="margin:0 0 16px">The blue room on the second floor is yours. It has a small balcony, and you can hear the tram until about eleven.</p>
      <table style="width:100%;border-collapse:collapse;margin:0 0 18px">${[['Arrive', `${dayLong(arrive)}, any time after 14:00`], ['Leave', `${dayLong(back)}, by 11:00`], ['Room', 'Blue room, one guest, breakfast included'], ['Price', `Three nights at €92, ${euro(276)}. Pay when you leave.`]].map(([a, b]) => `<tr><td style="padding:9px 14px 9px 0;border-top:1px solid #ecdcd2;color:#6d5a50;vertical-align:top;width:72px">${a}</td><td style="padding:9px 0;border-top:1px solid #ecdcd2">${b}</td></tr>`).join('')}</table>
      <p style="margin:0">The door code comes the day before. If your train is late, just call us on 555 0159.</p></div>${foot(`Casa do Largo, Lisbon. <a href="${LINK}/casa-do-largo/change" style="color:#5c6270">Change or cancel</a> free of charge until two days before.`)}`), { ...OTHER, bucket: 'focused', categories: ['c-travel'], designed: true }),
    mail('m-hall', 'gmail', 'archive', 't-hall', S.hall, 'Two seats for the Ida Strand Trio', at(-13, 13, 25), `<p>Hello Robin,</p><p>Thank you for your booking. Two seats are waiting for you at the door under your name:</p><ul><li>Ida Strand Trio, small hall</li><li>${dayLong(at(-6))}, 19:30, doors at 19:00</li><li>Row F, seats 11 and 12</li></ul><p>The bar in the foyer opens at 18:30. Coats are free.</p><p>Harbour Hall</p>`, { ...OTHER }),
    mail('m-library', 'gmail', 'inbox', 't-library', S.library, 'Two books are due soon', at(-4, 8, 0), `<p>Hello Robin,</p><p>These books are due back on <b>${dayLong(at(4))}</b>:</p><ul><li>Timber Joints of the Northern Coast</li><li>A Short History of Lighthouses</li></ul><p>Nobody is waiting for the first one, so you can keep it for three more weeks. The second one is reserved by another reader.</p><p><a href="${LINK}/library/loans">See your loans</a></p>`, { ...OTHER, snoozedUntil: at(3, 8) }),

    mail('m-phish', 'gmail', 'junk', 't-phish', who('Postlane Delivery', 'notice@parcel-fee-check.example'), 'FINAL NOTICE: your parcel is on hold', at(-2, 3, 28), `<p>Dear customer,</p><p>Your parcel <b>PL-0000-0000</b> could not be delivered because a customs fee of €1.99 is not paid. It will be destroyed in 12 hours.</p><p>Confirm your address and card number here to release it:</p><p><a href="${LINK}/release-parcel">https://postlane.example/pay-now</a></p><p>Postlane Delivery Departement</p>`, { unread: true, phishing: true, replyAddress: who('', 'claims@quick-refund.example'), ...OTHER }),
    mail('m-flash', 'gmail', 'trash', 't-flash', firm('Tentworld', 'deals@tentworld.example', '#7c2d12'), 'Everything must go tonight', at(-7, 17, 10), `<p>Only a few hours left. Up to 60% off tents, stoves and sleeping bags while stock lasts.</p><p><a href="${LINK}/deals">Shop the sale</a></p><p>Unsubscribe at any time in your profile.</p>`, { bucket: 'other', tab: 'promotions', unsubscribe: true, trashedFrom: 'inbox' }),
  ];
}
const ride = (label, a, from, b, to, seat) => `<table style="width:100%;border-collapse:collapse;margin:0 0 14px;background:#eef1f7;border-radius:6px"><tr><td colspan="3" style="padding:12px 16px 0;font-size:13px;color:#4a5570">${label}, ${dayLong(a)}. ${seat}</td></tr><tr><td style="padding:4px 0 14px 16px;width:42%;vertical-align:top"><span style="font-size:24px;font-weight:700;line-height:1.3">${clock(a)}</span><br>${from}</td><td style="padding:4px 6px;text-align:center;color:#4a5570;font-size:20px">→</td><td style="padding:4px 16px 14px 0;width:42%;vertical-align:top;text-align:right"><span style="font-size:24px;font-weight:700;line-height:1.3">${clock(b)}</span><br>${to}<br><span style="font-size:13px;color:#4a5570">${dayShort(b)}</span></td></tr></table>`;
const post = (name, color, text, stats) => `<table style="width:100%;border-collapse:collapse"><tr><td style="padding:14px 0 14px 24px;width:52px;vertical-align:top"><span style="display:block;width:38px;height:38px;border-radius:50%;background:${color};color:#ffffff;font-weight:600;font-size:14px;line-height:38px;text-align:center">${name.split(' ').map((w) => w[0]).join('')}</span></td><td style="padding:14px 24px 14px 0;border-bottom:1px solid #e4e2f0"><b>${name}</b><br>${text}<br><span style="font-size:13px;color:#5c6270">${stats}</span></td></tr></table>`;

// --- Outlook.com ----------------------------------------------------------------------------------
function outlookMail(D) {
  const parcel = at(work(1), 10), spend = [['Home', 412], ['Groceries', 386], ['Travel', 187], ['Eating out', 148], ['Transport', 96], ['Other', 74]];
  const rosa1 = `<p>Hi Robin,</p><p>I will be at my sister's from ${weekday(at(next(3, 2)))} for a week. Would you water the tomatoes on the landing, and take my bins out with yours? The key is with you already, I think, on the red string.</p><p>There is a jar of plum jam in it for you.</p><p>Rosa, second floor</p>`;
  return [
    mail('m-bank', 'outlook', 'inbox', 't-bank', S.bank, `Card payment of ${euro(36)} at Harbour Cycles`, ago(140), `<p>Hello Robin,</p><p>Your card ending in 4417 was just used:</p><table cellpadding="6"><tr><td>Shop</td><td><b>Harbour Cycles</b></td></tr><tr><td>Amount</td><td><b>${euro(36)}</b></td></tr><tr><td>Paid</td><td>In the shop, with your phone</td></tr></table><p></p><p>If this was you, there is nothing to do. If not, block the card in the app or call us on 555 0100, day and night.</p><p>Harbour Bank</p>`, { unread: true, ...OTHER, categories: ['c-money'] }),

    mail('m-parcel', 'outlook', 'inbox', 't-parcel', S.postlane, `Your parcel arrives on ${weekday(parcel)}`, ago(355), designed('From Oak and Ember, between 10:00 and 12:00.', `
      <div style="padding:14px 24px;background:#f4c21b;color:#1f2430;border-radius:6px 6px 0 0"><b style="font-size:19px">Postlane</b></div>
      <div style="padding:22px 24px 0"><h1 style="margin:0 0 4px;font-size:25px;line-height:1.2">${dayLong(parcel)}, 10:00 to 12:00</h1><p style="margin:0 0 20px;color:#4d5361">One parcel from Oak and Ember, 1.8 kg. Number PL 4471 0926.</p>
      ${[['Collected from the sender', dayShort(ago(355)), true], ['Sorted at the harbour depot', 'Tonight', false], ['On the van', dayShort(parcel), false], ['At your door', '10:00 to 12:00', false]].map(([a, b, done], i, all) => `<table style="width:100%;border-collapse:collapse"><tr><td style="width:30px;padding:0;vertical-align:top"><span style="display:block;width:14px;height:14px;margin-top:4px;border-radius:50%;${done ? 'background:#1f2430' : 'border:2px solid #9aa0ab;width:10px;height:10px'}"></span>${i < all.length - 1 ? '<span style="display:block;width:2px;height:20px;margin:4px 0 0 6px;background:#c9ced9"></span>' : ''}</td><td style="padding:0 0 14px;vertical-align:top">${done ? `<b>${a}</b>` : a}</td><td style="padding:0 0 14px;vertical-align:top;text-align:right;white-space:nowrap;color:#4d5361">${b}</td></tr></table>`).join('')}
      <p style="margin:10px 0 0">${button('Choose another day', 'track/44710926', '#1f2430')}</p></div>${foot('Not at home? We leave it with a neighbour you choose, or at the kiosk on Pier Road.')}`), { unread: true, ...OTHER, designed: true }),

    mail('m-spend', 'outlook', 'inbox', 't-spend', S.bank, 'Your spending in the last four weeks', at(-6, 9, 0), `<p>Hello Robin,</p><p>You spent <b>${euro(1303)}</b> in the last four weeks. That is ${euro(118)} less than in the four weeks before, mostly because you ate at home more often.</p><p><img src="cid:chart" alt="Bar chart of spending: home 412, groceries 386, travel 187, eating out 148, transport 96, other 74 euros" width="640"></p><table cellpadding="6">${spend.map(([k, v]) => `<tr><td>${k}</td><td align="right">${euro(v)}</td></tr>`).join('')}</table><p></p><p>Travel is higher than usual because of three ferry passes and one hotel night.</p><p>Harbour Bank</p>`, { ...OTHER, categories: ['c-money'] }),

    mail('m-dentist', 'outlook', 'inbox', 't-dentist', S.dental, `See you on ${dayLong(at(D.dentist))}`, at(-1, 10, 5), `<p>Dear Robin,</p><p>This is a reminder of your check-up at Harbour Dental on <b>${dayLong(at(D.dentist))} at 08:30</b>. It takes about 45 minutes.</p><p>If the time no longer suits you, please call 555 0147 or reply by ${weekday(at(D.dentist - 1))} so that somebody else can have it.</p><p>Harbour Dental<br>Quay Road 11</p>`, { categories: [] }),

    mail('m-rosa-1', 'outlook', 'inbox', 't-rosa', P.rosa, 'Tomatoes and bins', at(-3, 17, 36), rosa1),
    mail('m-rosa-2', 'outlook', 'sent', 't-rosa', null, 'Re: Tomatoes and bins', at(-3, 18, 20), `<p>Of course, and I have the key. Enjoy your sister.</p><p>The jam is very welcome, but I would do it for the tomatoes alone.</p>${sig(SIGN.outlook)}${quote(P.rosa, at(-3, 17, 36), rosa1)}`, { to: [P.rosa] }),

    mail('m-energy', 'outlook', 'inbox', 't-energy', S.energy, `Your electricity bill: ${euro(64.13)}`, at(-4, 7, 15), `<p>Hello Robin,</p><p>Your new bill is ready. We take <b>${euro(64.13)}</b> from your account on ${dayLong(at(9))}, so there is nothing you need to do.</p><p>You used 214 kWh, a little less than in the same month last year (231 kWh).</p><p>Strandby Energy</p>`, { unread: true, ...OTHER, categories: ['c-money'], attachments: [file('Electricity-bill.pdf', 131072, { preview: paper(`<p style="margin:0 0 14px"><b style="font-size:20px;color:#a15c07">Strandby Energy</b></p>${h1('Your bill')}${note('Robin Hale, customer 20 774 118')}${grid(['Item', 'Amount'], [['214 kWh at €0.21', euro(44.94)], ['Connection, one month', euro(6.36)], ['VAT 25%', euro(12.83)], ['<b>To pay</b>', `<b>${euro(64.13)}</b>`]], [1])}<p>Taken from your account on ${dayLong(at(9))}.</p>`) })] }),

    mail('m-kestrel', 'outlook', 'f-receipts', 't-kestrel', S.kestrel, 'Your receipt from Kestrel Coffee', at(work(-5), 11, 12), receipt('Kestrel Coffee', '#4a2c1d', `Thank you for coming in. ${dayLong(at(work(-5)))}, 11:09, Harbour Street.`, [['Filter coffee, 3', 11.4], ['Cardamom buns, 3', 12]], 23.4), { ...OTHER, categories: ['c-money'], designed: true }),
    mail('m-hire', 'outlook', 'f-receipts', 't-hire', S.hire, 'Receipt 88-140: laser level, one day', at(work(-14), 16, 45), receipt('Bolt and Beam Hire', '#8f4208', `Hired and returned on ${dayLong(at(work(-14)))}. The deposit of €100 is back on your card.`, [['Laser level, one day', 38], ['Tripod, one day', 10]], 48), { ...OTHER, categories: ['c-money'], designed: true }),
    mail('m-boiler', 'outlook', 'f-home', 't-boiler', S.boiler, `Boiler service on ${dayLong(at(D.boiler))}`, at(-8, 14, 2), `<p>Hello Robin Hale,</p><p>Your yearly boiler service is booked for <b>${dayLong(at(D.boiler))}</b> between 13:00 and 15:00. Our technician Pavel will ring the bell and call you if nobody opens.</p><p>Please keep about a metre free in front of the boiler. The service costs ${euro(96)} and is paid by invoice.</p><p>Varme Heating<br>555 0172</p>`),
    mail('m-washer', 'outlook', 'archive', 't-washer', S.washer, 'Your washing machine is registered', at(-24, 12, 30), `<p>Hello,</p><p>Your washing machine, model LW 740, is registered in your name. The warranty runs for five years from the day you bought it.</p><p>Keep this message, or write down your registration number: <b>LW-3390-28</b>.</p><p>Lindahl Appliances</p>`, { ...OTHER }),
    mail('m-parking', 'outlook', 'sent', 't-parking', null, 'Parking permit for Harbour Street', at(-11, 8, 55), `<p>Hello,</p><p>My resident parking permit for Harbour Street runs out at the end of next month. The number is 2207. Please send me the form to renew it, or tell me if I can do it online.</p><p>My address and car have not changed.</p>${sig(SIGN.outlook)}`, { to: [who('City Parking Office', 'parking@cityoffice.example')] }),
    mail('m-shelf', 'outlook', 'drafts', 't-shelf', null, 'Shelf for the hallway', at(-2, 22, 31), `<p>Hello,</p><p>I saw the oak shelf in your window on ${weekday(at(-3))}. Do you make it to measure? I would need it 1.12 m wide, 22 cm deep, and</p>${sig(SIGN.outlook)}`, { to: [who('Ovesen Joinery', 'workshop@ovesen.example')], kind: 'new' }),

    mail('m-prize', 'outlook', 'junk', 't-prize', who('Prize Desk', 'winner@prize-desk.example'), 'You have been selected!!!', at(-6, 2, 41), `<p>CONGRATULATIONS robin.hale,</p><p>Your address was drawn from 2,000,000 entries. Claim your 50,000 voucher within 24 hours by sending us your full name, birthday and a photo of your card.</p>`, { unread: true, ...OTHER }),
    mail('m-loan', 'outlook', 'junk', 't-loan', who('Fast Loans Direct', 'approve@loans-tonight.example'), 'Approved: 25,000 with no questions', at(-9, 5, 5), `<p>Good news! You are already approved. No papers, no waiting, money tonight.</p><p><a href="${LINK}/apply">Get my money</a></p>`, { ...OTHER, tab: 'promotions' }),
    mail('m-stars', 'outlook', 'trash', 't-stars', firm('Daily Stars', 'today@dailystars.example', '#6b21a8'), 'Your day in the stars', at(-10, 6, 0), `<p>A message from an old friend changes your plans. Keep the afternoon free and wear something blue.</p><p>Unsubscribe in your profile.</p>`, { bucket: 'other', tab: 'promotions', unsubscribe: true, trashedFrom: 'inbox' }),
  ];
}
const receipt = (shop, color, text, lines, total) => designed(`${shop}, ${euro(total)}, paid by card ending in 4417.`, `<div style="padding:22px 24px 8px"><b style="font-size:19px;color:${color}">${shop}</b><p style="margin:14px 0 2px;font-size:32px;font-weight:700;line-height:1.2">${euro(total)}</p><p style="margin:0 0 18px;color:#5c6270">${text}</p><table style="width:100%;border-collapse:collapse">${lines.map(([a, b]) => `<tr><td style="padding:9px 0;border-top:1px solid #e2ddd6">${a}</td><td style="padding:9px 0;border-top:1px solid #e2ddd6;text-align:right">${euro(b)}</td></tr>`).join('')}<tr><td style="padding:11px 0;border-top:2px solid ${color}"><b>Total, VAT included</b></td><td style="padding:11px 0;border-top:2px solid ${color};text-align:right"><b>${euro(total)}</b></td></tr></table></div>${foot('Paid by card ending in 4417. Keep this message if you need to bring something back.')}`);

// --- family ---------------------------------------------------------------------------------------
function familyMail(D) {
  const mum1 = `<p>Dear Robin,</p><p>You were quick to leave last time, so here is the photo your aunt took of the table. It looks better than it was, the potatoes were too soft.</p><p><img src="cid:lunch" alt="A long lunch table seen from above, with plates, bread, salad and a jug of flowers" width="960"></p><p>Will you come again on ${dayLong(at(D.sunday))}? One o'clock, and Jonas brings Pepper. Your room is free if you want to stay the night.</p><p>Love,<br>Mum</p>`;
  const reply = `<p>Yes to lunch, no to the night, I have an early boat on Monday. The potatoes were good. I had three.</p><p>Can I bring something?</p><p>Robin</p>`;
  const mumBirthday = at(D.mum, 18, 30);
  return [
    mail('m-mum-1', 'icloud', 'inbox', 't-mum', P.ingrid, 'Sunday lunch', at(-2, 18, 24), mum1, { flagged: false, categories: ['c-family'], attachments: [file('Lunch.jpg', 2621440, { picture: 'lunch' })] }),
    mail('m-mum-2', 'icloud', 'sent', 't-mum', null, 'Re: Sunday lunch', at(-1, 8, 6), reply + quote(P.ingrid, at(-2, 18, 24), mum1), { to: [P.ingrid], categories: ['c-family'] }),
    mail('m-4', 'icloud', 'inbox', 't-mum', P.ingrid, 'Re: Sunday lunch', ago(48), `<p>Bread, please. The dark one from the harbour, not the one with seeds, your uncle's teeth are not what they were.</p><p>And could you look at my telephone when you are here? It has started to talk to me in the evening.</p><p>Mum</p>${quote(ME.icloud, at(-1, 8, 6), reply)}`, { unread: true, flagged: true, categories: ['c-family'] }),

    mail('m-dog', 'icloud', 'inbox', 't-dog', P.jonas, 'Pepper met the sea', ago(500), `<p>First time on the beach. He barked at the waves for ten minutes, won, and then fell asleep in the car.</p><p><img src="cid:dog" alt="A brown and white dog on a beach with one ear up" width="960"></p><p>He is learning to wait at the door now. Results are mixed. Elsie says hello and wants to know if you still have the kite.</p><p>J</p>`, { unread: true, categories: ['c-family'], attachments: [file('Pepper-beach.jpg', 3250585, { picture: 'dog' })] }),

    mail('m-dinner', 'icloud', 'inbox', 't-dinner', P.jonas, 'Invitation: Dinner for Mum\'s birthday', at(-1, 20, 33), `<p>I booked the round table at Skagen for Mum's birthday, ${dayLong(mumBirthday)} at 18:30. She knows about the dinner. She does not know about the cake, so please write to me and not to the family group.</p><p>Aunt Ruth takes the train and needs a lift from the station at 17:50. Could that be you?</p><p>Jonas</p>`, { unread: true, categories: ['c-family'], invite: {
      uid: 'u-dinner', title: 'Dinner for Mum\'s birthday', start: mumBirthday, end: at(D.mum, 21, 30), location: 'Skagen, Pier Road 9', online: false, notes: 'Round table by the window, booked under Hale. The cake is a surprise.', organizer: P.jonas,
      guests: [{ ...P.ingrid, status: 'yes' }, { ...P.ruth, status: 'yes' }, { ...P.elsie, status: 'waiting' }, { ...ME.icloud, status: 'waiting' }],
    } }),

    mail('m-ruth', 'icloud', 'archive', 't-ruth', P.ruth, 'Old photographs from the boathouse', at(-15, 16, 14), `<p>Dear Robin,</p><p>I cleared out the boathouse and found a box of your grandfather's photographs. Most are of boats, a few are of us. I had them scanned at the shop, all sixty, and they are in the attached file.</p><p>Number 23 is your mother at nine, standing on the roof of the shed you always ask about. You can see how the corners were joined. I thought that might be of use to you.</p><p>With love,<br>Ruth</p>`, { categories: ['c-family'], attachments: [file('Boathouse-photographs.zip', 48234496)] }),
  ];
}

// --- contacts -------------------------------------------------------------------------------------
function sampleContacts(D) {
  const c = (id, person, phones, groups, extra = {}) => ({ id, name: person.name, email: person.email, emails: [{ label: 'Work', value: person.email }], phones: phones.map(([label, value]) => ({ label, value })), company: '', title: '', birthday: '', address: '', notes: '', favourite: false, groups, ...extra });
  const home = (p, ...more) => ({ emails: [{ label: 'Home', value: p.email }, ...more] });
  return [
    c('p-priya', P.priya, [['Mobile', '555 0142']], ['Studio'], { company: 'Northline', title: 'Architect', birthday: '03-14', favourite: true, notes: 'Out of the studio on Wednesday afternoons.' }),
    c('p-tomas', P.tomas, [['Mobile', '555 0127'], ['Site', '555 0128']], ['Studio'], { company: 'Northline', title: 'Site manager', birthday: '09-02', favourite: true, notes: 'Call rather than write when he is on site.' }),
    c('p-amara', P.amara, [['Work', '555 0133']], ['Studio'], { company: 'Northline', title: 'Finance', birthday: '11-21', notes: 'Approves up to €5,000 herself.' }),
    c('p-joon', P.joon, [['Mobile', '555 0155']], ['Studio', 'Friends'], { company: 'Northline', title: 'Junior designer', birthday: '06-30' }),
    c('p-leo', P.leo, [['Mobile', '555 0166']], ['Clients'], { company: 'Fontaine family', title: 'Owner, Fjord cabin', favourite: true, address: 'Linden Avenue 27', notes: 'Prefers a call in the evening, after 19:00. Daughter Margot, 7.' }),
    c('p-camille', P.camille, [['Mobile', '555 0167']], ['Clients'], { company: 'Fontaine family', title: 'Owner, Fjord cabin', address: 'Linden Avenue 27' }),
    c('p-hana', P.hana, [['Work', '555 0181'], ['Mobile', '555 0182']], ['Clients'], { company: 'Ridge Parks', title: 'Head of trails', address: 'Park House, Ridge Road 1', notes: 'Ridge shelter, permit 118.' }),
    c('p-daniel', P.daniel, [['Mobile', '555 0186']], ['Clients'], { title: 'Enquiry, lake house', emails: [{ label: 'Home', value: P.daniel.email }] }),
    c('p-mika', P.mika, [['Work', '555 0138']], ['Suppliers'], { company: 'Lindqvist Engineers', title: 'Structural engineer', birthday: '01-19' }),
    c('p-sigrid', P.sigrid, [['Work', '555 0175'], ['Mobile', '555 0176']], ['Suppliers'], { company: 'Nordvik Timber', title: 'Owner', address: 'Sawmill Road 40', notes: 'Larch and pine. The kilns are booked about three weeks ahead.' }),
    c('p-erik', P.erik, [['Work', '555 0161']], ['Suppliers'], { company: 'Halden Glass', title: 'Sales', emails: [{ label: 'Work', value: P.erik.email }, { label: 'Orders', value: S.halden.email }], address: 'Quay Road 3' }),
    c('p-marek', P.marek, [['Mobile', '555 0149']], ['Suppliers'], { company: 'Stonepath Groundworks', title: 'Groundworks and drainage' }),
    c('p-ingrid', P.ingrid, [['Home', '555 0101'], ['Mobile', '555 0102']], ['Family'], { ...home(P.ingrid), birthday: mmdd(at(D.mum)), address: 'Orchard Lane 6', favourite: true, notes: 'Dark bread from the harbour bakery.' }),
    c('p-jonas', P.jonas, [['Mobile', '555 0104']], ['Family'], { ...home(P.jonas), birthday: mmdd(at(24)), address: 'Mill Street 19', favourite: true }),
    c('p-elsie', P.elsie, [], ['Family'], { ...home(P.elsie), birthday: mmdd(at(-5)), address: 'Mill Street 19', notes: 'Jonas\'s daughter. Likes kites, sharks and anything with a torch.' }),
    c('p-ruth', P.ruth, [['Home', '555 0106']], ['Family'], { ...home(P.ruth), birthday: '08-08', address: 'Boathouse Way 2' }),
    c('p-maya', P.maya, [['Mobile', '555 0113']], ['Friends'], { ...home(P.maya), birthday: '05-17', notes: 'Runs the Ridge Runners group.' }),
    c('p-sam', P.sam, [['Mobile', '555 0119']], ['Friends'], { ...home(P.sam), birthday: '10-03' }),
    c('p-ines', P.ines, [['Mobile', '555 0158']], ['Friends'], { ...home(P.ines), birthday: '02-27', address: 'Rua do Sol 12, Lisbon', favourite: true }),
    c('p-rosa', P.rosa, [['Home', '555 0123']], ['Friends'], { ...home(P.rosa), address: 'Harbour Street 22, second floor', notes: 'Neighbour. Her spare key is on the red string.' }),
    c('p-dental', S.dental, [['Reception', '555 0147']], [], { company: 'Harbour Dental', address: 'Quay Road 11' }),
    c('p-largo', S.largo, [['Reception', '555 0159']], [], { company: 'Casa do Largo', address: 'Largo da Graça 8, Lisbon' }),
  ];
}

// --- calendar -------------------------------------------------------------------------------------
// repeat: null | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly'; the event is the first of its series.
// All-day events run from midnight of the first day to midnight after the last one, so `end` is not part of them.
// response is Robin's own answer to somebody else's meeting: 'yes' | 'maybe' | 'waiting' | null for Robin's own events.
function sampleEvents(D) {
  let n = 1;
  const ev = (calendar, title, start, end, extra = {}) => ({ id: `e-${n++}`, calendar, title, start, end, allDay: false, location: '', online: false, notes: '', guests: [], organizer: null, response: null, reminder: 10, repeat: null, ...extra });
  const days = (calendar, title, from, count, extra = {}) => ev(calendar, title, at(from, 0), at(from + count, 0), { allDay: true, reminder: null, ...extra });
  const mt = (organizer, response, ...guests) => ({ organizer, response, guests: [...guests.map(([p, status]) => ({ ...p, status })), ...(organizer === ME.work ? [] : [{ ...ME.work, status: response || 'waiting' }])] });
  const since = (dow) => next(dow, -14), firstDay = isWorkday(-14) ? -14 : next(1, -14);
  const today = isWorkday(0) ? 0 : work(1);
  return [
    // every week
    ev('cal-work', 'Stand-up', at(firstDay, 9, 30), at(firstDay, 9, 45), { location: 'Studio', online: true, repeat: 'weekdays', ...mt(ME.work, null, [P.priya, 'yes'], [P.tomas, 'yes'], [P.joon, 'yes']) }),
    ev('cal-work', 'Design review', at(since(2), 14), at(since(2), 15), { location: 'Room 2', repeat: 'weekly', notes: 'One project each week. Bring drawings on paper.', ...mt(P.priya, 'yes', [P.joon, 'yes'], [P.tomas, 'maybe']) }),
    ev('cal-work', 'Focus time', at(since(3), 9, 45), at(since(3), 12), { repeat: 'weekly', reminder: null, notes: 'No calls.' }),
    ev('cal-work', 'Week wrap-up', at(since(5), 15, 30), at(since(5), 16), { location: 'Studio kitchen', repeat: 'weekly', ...mt(ME.work, null, [P.priya, 'yes'], [P.amara, 'yes'], [P.tomas, 'yes'], [P.joon, 'yes']) }),
    ev('cal-personal', 'Run club', at(since(3), 18, 30), at(since(3), 19, 45), { location: 'Bus stop, Pier Road', repeat: 'weekly', reminder: 30 }),

    // the last two weeks
    ev('cal-work', 'Handover from Marek', at(work(-9), 8, 30), at(work(-9), 9, 30), { location: 'Fjord site', ...mt(P.tomas, 'yes', [P.marek, 'yes']) }),
    ev('cal-work', 'Ridge shelter with Hana', at(work(-5), 10, 30), at(work(-5), 11, 15), { location: 'Kestrel Coffee', ...mt(ME.work, null, [P.hana, 'yes'], [P.tomas, 'yes']) }),
    ev('cal-work', 'Quote for larch cladding', at(work(-8), 11), at(work(-8), 11, 30), { online: true, ...mt(P.sigrid, 'yes', [P.amara, 'yes']) }),
    ev('cal-personal', 'Ida Strand Trio', at(-6, 19, 30), at(-6, 21, 30), { location: 'Harbour Hall, row F', notes: 'With Maya. Seats 11 and 12.', reminder: 60 }),
    ev('cal-family', 'Swimming gala, Elsie', at(next(6, -10), 10), at(next(6, -10), 12), { location: 'Harbour Pool' }),
    ev('cal-work', 'Interview: summer intern', at(work(-3), 13), at(work(-3), 13, 45), { online: true, ...mt(P.priya, 'yes') }),
    ev('cal-work', 'Pricing for the configurator', at(work(-2), 15, 30), at(work(-2), 16, 15), { location: 'Room 1', ...mt(P.joon, 'yes', [P.amara, 'yes']) }),
    ev('cal-work', 'Monthly numbers', at(work(-1), 11), at(work(-1), 12), { location: 'Room 1', repeat: 'monthly', ...mt(P.amara, 'yes') }),

    // today and the days after it, with a few that overlap
    ev('cal-work', 'Window samples', at(today, 11), at(today, 11, 45), { location: 'Studio', notes: 'Erik brings the frosted glass for the bathroom.', ...mt(ME.work, null, [P.erik, 'yes'], [P.priya, 'yes']) }),
    ev('cal-work', 'Call with Leo and Camille', at(today, 14), at(today, 14, 45), { online: true, notes: 'Colour of the timber, date for a visit, door handles.', ...mt(ME.work, null, [P.leo, 'yes'], [P.camille, 'maybe'], [P.priya, 'yes']) }),
    ev('cal-work', 'Budget check', at(today, 14, 30), at(today, 15, 30), { location: 'Room 1', ...mt(P.amara, 'maybe', [P.tomas, 'yes']) }),
    ev('cal-personal', 'Pick up the kite string', at(today, 17, 15), at(today, 17, 45), { location: 'Mast Street 5' }),
    ev('cal-work', 'Window schedule: read and approve', at(work(1), 13), at(work(1), 14, 30), { reminder: null, notes: 'Seven window types. Compare the sizes with the plan, revision C.' }),
    ev('cal-work', 'Crane booking with the harbour office', at(work(1), 14), at(work(1), 14, 30), { online: true, ...mt(P.tomas, 'yes') }),
    ev('cal-work', 'Halden start cutting glass', at(D.glass, 12), at(D.glass, 12, 30), { notes: 'Last moment to change a size.', reminder: 60 }),
    ev('cal-work', 'Door handles and lighting', at(D.glass, 15), at(D.glass, 16), { location: 'Room 2', ...mt(P.joon, 'waiting', [P.priya, 'yes']) }),
    ev('cal-family', 'Lunch at Mum\'s', at(D.sunday, 13), at(D.sunday, 16), { location: 'Orchard Lane 6', notes: 'Bring dark bread.', reminder: 60 }),
    ev('cal-work', 'Larch delivery at the pier', at(D.timber, 8), at(D.timber, 10), { location: 'North pier', ...mt(P.tomas, 'yes', [P.sigrid, 'yes']) }),
    ev('cal-personal', 'Dentist', at(D.dentist, 8, 30), at(D.dentist, 9, 15), { location: 'Quay Road 11', reminder: 60 }),
    days('cal-work', 'Tomas away', work(6), work(7) - work(6) + 1),
    ev('cal-work', 'Lake house: first look at the photos', at(work(6), 10), at(work(6), 11), { location: 'Room 2', ...mt(ME.work, null, [P.priya, 'yes'], [P.joon, 'waiting']) }),
    ev('cal-personal', 'Boiler service', at(D.boiler, 13), at(D.boiler, 15), { location: 'Home', notes: 'Pavel from Varme Heating, 555 0172.' }),
    ev('cal-personal', 'Dinner with Maya', at(work(7), 19), at(work(7), 21, 30), { location: 'Maya\'s place' }),

    // further ahead
    days('cal-family', 'Mum\'s birthday', D.mum, 1, { repeat: 'yearly', reminder: 1440 }),
    days('cal-family', 'Elsie\'s birthday', -5, 1, { repeat: 'yearly' }),
    days('cal-family', 'Jonas\'s birthday', 24, 1, { repeat: 'yearly', reminder: 1440 }),
    days('cal-gmail', 'Lisbon', D.lisbon, D.home - D.lisbon + 1, { location: 'Lisbon', notes: 'Booking K7RM2Q. Room at Casa do Largo.' }),
    ev('cal-gmail', 'Night train to Lisbon', at(D.lisbon, 17, 52), at(D.lisbon + 1, 14, 20), { location: 'Harbour Central', notes: 'Coach 12, berth 21. Booking K7RM2Q.', reminder: 120 }),
    ev('cal-gmail', 'Tile museum with Ines', at(D.lisbon + 2, 10), at(D.lisbon + 2, 12, 30), { location: 'Tile museum, Lisbon', guests: [{ ...P.ines, status: 'yes' }, { ...ME.gmail, status: 'yes' }], organizer: ME.gmail }),
    ev('cal-gmail', 'Night train home', at(D.lisbon + 4, 15, 40), at(D.home, 12, 5), { location: 'Lisbon Oriente', notes: 'Coach 9, berth 14.', reminder: 120 }),
    days('cal-work', 'Timber building fair', D.fair, 3, { location: 'Exhibition hall 4', notes: 'Priya and Robin on the stand on the first day.' }),
    ev('cal-work', 'Fjord cabin: roof goes on', at(work(19), 8), at(work(19), 16), { location: 'Fjord site', ...mt(P.tomas, 'yes', [P.priya, 'yes'], [P.leo, 'maybe']) }),
  ];
}

// --- tasks ----------------------------------------------------------------------------------------
function sampleTasks(D) {
  let n = 1;
  const task = (list, title, due, extra = {}) => ({ id: `k-${n++}`, list, title, notes: '', due: due === null ? null : at(due, 0), done: false, doneAt: null, important: false, myDay: false, steps: [], messageId: null, ...extra });
  const steps = (...list) => list.map(([title, done], i) => ({ id: `s-${n}-${i + 1}`, title, done: !!done }));
  const done = (day, h) => ({ done: true, doneAt: day === 0 ? ago(h) : at(day, h) });
  return [
    task('l-cabin', 'Approve the window schedule', D.glass, { important: true, myDay: true, messageId: 'm-1', notes: 'Halden cut the glass that afternoon.', steps: steps(['Compare sizes with revision C', true], ['Check the bedroom sill, 45 cm'], ['Reply to Priya']) }),
    task('l-cabin', 'Answer Sigrid about the larch', 0, { important: true, myDay: true, messageId: 'm-sigrid', notes: 'All boards late, or the first third on time?' }),
    task('l-cabin', 'Send the site photo to Leo and Camille', -2),
    task('l-cabin', 'Choose door handles with Joon', D.glass, { steps: steps(['Black steel lever'], ['Birch knob'], ['Leather pull']) }),
    task('l-cabin', 'Book the crane for the timber', work(1), { notes: 'Harbour office, 555 0170. Only one truck at a time.' }),
    task('l-cabin', 'Extend the site insurance', D.timber),
    task('l-cabin', 'Order the longer screws for the outer posts', -4, done(-4, 15)),
    task('l-tasks', 'Write back to Daniel Okafor', 0, { myDay: true, notes: 'Ask for the survey and photos. The draft is in Drafts.' }),
    task('l-tasks', 'Prepare the lift plan for the rangers', work(1), { important: true, steps: steps(['Two mornings with Tomas', true], ['Weights per lift', true], ['One page as PDF']) }),
    task('l-tasks', 'Review the intern applications', work(-1)),
    task('l-tasks', 'Fix the glass prices on the website', work(4), { notes: 'Issue 214. Joon has the new list.' }),
    task('l-tasks', 'Update the project page of the ridge shelter', null),
    task('l-tasks', 'Send Amara the two slips', work(-4), done(work(-4), 12)),
    task('l-home', 'Water Rosa\'s tomatoes', next(3, 2), { notes: 'On the landing. Take her bins out too.' }),
    task('l-home', 'Buy dark bread at the harbour', D.sunday - 1, {}),
    task('l-home', 'Return the lighthouse book', 4),
    task('l-home', 'Pack for Lisbon', D.lisbon - 1, { steps: steps(['Shoes with grip'], ['Travel adapter'], ['Something for Ines from the bakery'], ['Print the ticket']) }),
    task('l-home', 'Find a present for Mum', D.mum - 2, { important: true, notes: 'She liked the blue jug at the market.' }),
    task('l-home', 'Renew the library card', -8, done(-8, 18)),
  ];
}

// --- mail that is still on its way ------------------------------------------------------------------
/** Delivered one at a time when Robin checks for mail. */
export function sampleArrivals() {
  const D = plan(), visit = work(5);
  return [
    { key: 'leo-reply', account: 'work', thread: 't-fjord', from: P.leo, to: [ME.work], cc: [P.priya, P.tomas], subject: 'Re: Fjord cabin: final elevations', html: `<p>Priya, this is the picture that goes on the fridge now. The old one has retired.</p><p>From our side it is a yes to everything, Robin. Camille asks one small thing: could the lamp by the door be on a sensor? We always arrive with our hands full.</p><p>And may we come out one weekend and see the posts?</p><p>Leo</p>`, bucket: 'focused', tab: 'primary', categories: ['c-client'] },
    { key: 'cycles-receipt', account: 'outlook', from: S.cycles, to: [ME.outlook], subject: 'Your receipt from Harbour Cycles', html: receipt('Harbour Cycles', '#0f5132', 'New brake pads and a clean chain. Your bike is ready, we are open until 18:00.', [['Brake pads, front and back', 22], ['Fitting', 14]], 36), bucket: 'other', tab: 'updates', designed: true },
    { key: 'kestrel-news', account: 'gmail', from: S.kestrel, to: [ME.gmail], subject: 'New on the shelf: a washed coffee from Rwanda', html: designed('Red apple, black tea, and very little bitterness.', `<div style="padding:20px 24px;background:#4a2c1d;color:#ffffff;border-radius:6px 6px 0 0"><b style="font-size:19px">Kestrel Coffee</b></div><div style="padding:24px 24px 6px"><h1 style="margin:0 0 10px;font-size:25px;line-height:1.2;color:#3a2115">Gitesi, washed, from Rwanda</h1><p style="margin:0 0 14px">We roasted the first sacks this week. It tastes of red apple and black tea, and it stays sweet when it cools down, so you can forget about your cup for a while.</p><table style="width:100%;border-collapse:collapse;margin:0 0 20px"><tr><td style="padding:9px 0;border-top:1px solid #e6d9cf">250 g, whole beans</td><td style="padding:9px 0;border-top:1px solid #e6d9cf;text-align:right">€11.50</td></tr><tr><td style="padding:9px 0;border-top:1px solid #e6d9cf">1 kg, whole beans</td><td style="padding:9px 0;border-top:1px solid #e6d9cf;text-align:right">€39.00</td></tr></table><p style="margin:0">${button('Order a bag', 'coffee/gitesi', '#4a2c1d')}</p></div>${foot(`Kestrel Coffee, Harbour Street 31. <a href="${LINK}/unsubscribe" style="color:#5c6270">Unsubscribe</a>`)}`), bucket: 'other', tab: 'promotions', unsubscribe: true, designed: true },
    { key: 'jonas-kite', account: 'icloud', from: P.jonas, to: [ME.icloud], subject: 'The kite', html: `<p>Elsie has drawn a plan for the kite. It has teeth. She says you will know what kind of string it needs.</p><p>If you bring it on ${weekday(at(D.sunday))} we can try it on the beach after lunch. Pepper stays on the lead this time.</p><p>J</p>`, bucket: 'focused', tab: 'primary', categories: ['c-family'] },
    { key: 'visit-invite', account: 'work', from: P.priya, to: [ME.work], subject: 'Invitation: Visit with the Fontaines', html: `<p>Leo and Camille would like to see the posts before the walls go up. I suggested ${dayLong(at(visit))} after school, so that Margot can come along.</p><p>Tomas has a small life vest. If you cannot make it, join by video from the studio and I will hold up the phone.</p><p>Priya</p>`, bucket: 'focused', tab: 'primary', categories: ['c-client'], invite: { uid: 'u-visit', title: 'Visit with the Fontaines', start: at(visit, 15), end: at(visit, 16, 30), location: 'Fjord site, boat shed', online: true, notes: 'Boat from the pier at 14:30. Life vests are on board.', organizer: P.priya, guests: [{ ...P.leo, status: 'yes' }, { ...P.camille, status: 'yes' }, { ...P.tomas, status: 'yes' }, { ...ME.work, status: 'waiting' }] } },
  ];
}
