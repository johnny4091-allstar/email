// Reads the invitation in a message (RFC 5545 and 5546), as much of it as the message shows.
// The calendar part of the engine gets the text itself for everything beyond that.

const WINDOWS = `UTC=UTC|GMT Standard Time=Europe/London|Greenwich Standard Time=Atlantic/Reykjavik|W. Europe Standard Time=Europe/Berlin|Central Europe Standard Time=Europe/Budapest|Romance Standard Time=Europe/Paris|Central European Standard Time=Europe/Warsaw|W. Central Africa Standard Time=Africa/Lagos|Morocco Standard Time=Africa/Casablanca|GTB Standard Time=Europe/Bucharest|E. Europe Standard Time=Europe/Chisinau|FLE Standard Time=Europe/Kiev|South Africa Standard Time=Africa/Johannesburg|Egypt Standard Time=Africa/Cairo|Israel Standard Time=Asia/Jerusalem|Jordan Standard Time=Asia/Amman|Middle East Standard Time=Asia/Beirut|Syria Standard Time=Asia/Damascus|Kaliningrad Standard Time=Europe/Kaliningrad|Turkey Standard Time=Europe/Istanbul|Arabic Standard Time=Asia/Baghdad|Arab Standard Time=Asia/Riyadh|Belarus Standard Time=Europe/Minsk|Russian Standard Time=Europe/Moscow|E. Africa Standard Time=Africa/Nairobi|Iran Standard Time=Asia/Tehran|Arabian Standard Time=Asia/Dubai|Azerbaijan Standard Time=Asia/Baku|Georgian Standard Time=Asia/Tbilisi|Caucasus Standard Time=Asia/Yerevan|Mauritius Standard Time=Indian/Mauritius|Russia Time Zone 3=Europe/Samara|Afghanistan Standard Time=Asia/Kabul|West Asia Standard Time=Asia/Tashkent|Pakistan Standard Time=Asia/Karachi|Ekaterinburg Standard Time=Asia/Yekaterinburg|India Standard Time=Asia/Kolkata|Sri Lanka Standard Time=Asia/Colombo|Nepal Standard Time=Asia/Kathmandu|Central Asia Standard Time=Asia/Almaty|Bangladesh Standard Time=Asia/Dhaka|Myanmar Standard Time=Asia/Yangon|SE Asia Standard Time=Asia/Bangkok|N. Central Asia Standard Time=Asia/Novosibirsk|North Asia Standard Time=Asia/Krasnoyarsk|China Standard Time=Asia/Shanghai|Singapore Standard Time=Asia/Singapore|W. Australia Standard Time=Australia/Perth|Taipei Standard Time=Asia/Taipei|Ulaanbaatar Standard Time=Asia/Ulaanbaatar|North Asia East Standard Time=Asia/Irkutsk|Tokyo Standard Time=Asia/Tokyo|Korea Standard Time=Asia/Seoul|Yakutsk Standard Time=Asia/Yakutsk|Cen. Australia Standard Time=Australia/Adelaide|AUS Central Standard Time=Australia/Darwin|E. Australia Standard Time=Australia/Brisbane|AUS Eastern Standard Time=Australia/Sydney|Tasmania Standard Time=Australia/Hobart|West Pacific Standard Time=Pacific/Port_Moresby|Vladivostok Standard Time=Asia/Vladivostok|Central Pacific Standard Time=Pacific/Guadalcanal|New Zealand Standard Time=Pacific/Auckland|Fiji Standard Time=Pacific/Fiji|Tonga Standard Time=Pacific/Tongatapu|Samoa Standard Time=Pacific/Apia|Azores Standard Time=Atlantic/Azores|Cape Verde Standard Time=Atlantic/Cape_Verde|E. South America Standard Time=America/Sao_Paulo|Argentina Standard Time=America/Buenos_Aires|Greenland Standard Time=America/Godthab|Montevideo Standard Time=America/Montevideo|Bahia Standard Time=America/Bahia|SA Eastern Standard Time=America/Cayenne|Newfoundland Standard Time=America/St_Johns|Atlantic Standard Time=America/Halifax|SA Western Standard Time=America/La_Paz|Pacific SA Standard Time=America/Santiago|Central Brazilian Standard Time=America/Cuiaba|Venezuela Standard Time=America/Caracas|Paraguay Standard Time=America/Asuncion|Eastern Standard Time=America/New_York|US Eastern Standard Time=America/Indianapolis|SA Pacific Standard Time=America/Bogota|Eastern Standard Time (Mexico)=America/Cancun|Cuba Standard Time=America/Havana|Central Standard Time=America/Chicago|Central Standard Time (Mexico)=America/Mexico_City|Canada Central Standard Time=America/Regina|Central America Standard Time=America/Guatemala|Mountain Standard Time=America/Denver|Mountain Standard Time (Mexico)=America/Mazatlan|US Mountain Standard Time=America/Phoenix|Pacific Standard Time=America/Los_Angeles|Pacific Standard Time (Mexico)=America/Tijuana|Alaskan Standard Time=America/Anchorage|Hawaiian Standard Time=Pacific/Honolulu|UTC-11=Etc/GMT+11|Dateline Standard Time=Etc/GMT+12`;
let zoneNames;
const windowsZone = (name) => (zoneNames ??= new Map(WINDOWS.split('|').map((x) => { const at = x.indexOf('='); return [x.slice(0, at).toLowerCase(), x.slice(at + 1)]; }))).get(name.toLowerCase());

const clocks = new Map();
/** The clock of a named zone, or null for a name nobody knows. */
function clock(zone) {
  if (!clocks.has(zone)) {
    let f = null;
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', era: 'short' }); } catch { /* unknown */ }
    if (clocks.size > 200) clocks.clear();
    clocks.set(zone, f);
  }
  return clocks.get(zone);
}
const offsetAt = (f, time) => { const p = Object.fromEntries(f.formatToParts(time).map((x) => [x.type, +x.value])); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(time / 1000) * 1000; };
/** The moment when a clock in this zone shows `wall` (a time written as if it were UTC). */
function fromWall(f, wall) {
  const first = wall - offsetAt(f, wall), second = wall - offsetAt(f, first);
  return first === second ? first : wall - offsetAt(f, second) === second ? second : first;
}
const minutes = (o) => { const m = /^([+-])(\d\d)(\d\d)/.exec(o || ''); return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0; };
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** A zone the sender described only in the message itself. */
function fromRules(zone, wall) {
  const year = new Date(wall).getUTCFullYear();
  let best = null;
  for (const r of zone.rules) {
    const start = parts(r.start);
    if (!start) continue;
    const rule = Object.fromEntries((r.rule || '').split(';').map((x) => x.split('='))), day = /^(-?\d)?(\w\w)$/.exec(rule.BYDAY || '');
    for (const y of [year - 1, year]) {
      let at = Date.UTC(start[0], start[1], start[2], start[3], start[4], start[5]);
      if (rule.BYMONTH && day) {
        const month = rule.BYMONTH - 1, n = +(day[1] || 1), want = DAYS.indexOf(day[2]);
        const edge = new Date(Date.UTC(y, n > 0 ? month : month + 1, n > 0 ? 1 : 0, start[3], start[4], start[5])), diff = n > 0 ? (want - edge.getUTCDay() + 7) % 7 + (n - 1) * 7 : -((edge.getUTCDay() - want + 7) % 7) + (n + 1) * 7;
        at = edge.getTime() + diff * 86400000;
      }
      if (at <= wall && (!best || at > best.at)) best = { at, offset: r.to };
    }
  }
  return wall - minutes(best?.offset ?? zone.rules[0]?.to) * 60000;
}
const parts = (v) => { const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(String(v || '').trim()); return m && [+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), m[7], !m[4]]; };

function when(prop, zones) {
  const p = prop && parts(prop.value);
  if (!p) return null;
  if (p[7] || prop.params.VALUE === 'DATE') return { time: new Date(p[0], p[1], p[2]).getTime(), day: true };
  const wall = Date.UTC(...p.slice(0, 6)), name = prop.params.TZID?.slice(0, 200);
  if (p[6]) return { time: wall };
  if (!name) return { time: new Date(...p.slice(0, 6)).getTime() }; // the clock on the wall, wherever one is
  const known = [name, windowsZone(name), /([A-Za-z_]+\/[A-Za-z_+-]+(?:\/[A-Za-z_]+)?)$/.exec(name)?.[1], name.split('/').slice(-2).join('/')].find((z) => z && clock(z));
  if (known) return { time: fromWall(clock(known), wall) };
  const own = zones.get(name);
  return { time: own?.rules.length ? fromRules(own, wall) : new Date(...p.slice(0, 6)).getTime() };
}
function duration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v || '');
  return m ? (m[1] === '-' ? -1 : 1) * (((+(m[2] || 0) * 7 + +(m[3] || 0)) * 24 + +(m[4] || 0)) * 60 + +(m[5] || 0)) * 60000 + +(m[6] || 0) * 1000 : 0;
}
const text = (v) => String(v ?? '').replace(/\\([nN,;\\])/g, (_, c) => (/n/i.test(c) ? '\n' : c)).replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim();
/** NAME;PARAM=value;PARAM="quoted":value */
function property(line) {
  let i = 0, quoted = false;
  const cuts = [];
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') quoted = !quoted; else if (!quoted && c === ';') cuts.push(i); else if (!quoted && c === ':') break; }
  if (i >= line.length) return null;
  const params = {};
  cuts.push(i);
  for (let k = 0; k < cuts.length - 1; k++) { const p = line.slice(cuts[k] + 1, cuts[k + 1]), at = p.indexOf('='); if (at > 0) params[p.slice(0, at).toUpperCase()] = p.slice(at + 1).replace(/"/g, ''); }
  return { name: line.slice(0, cuts[0]).toUpperCase(), params, value: line.slice(i + 1) };
}
const STATUS = { ACCEPTED: 'yes', DECLINED: 'no', TENTATIVE: 'maybe' };
const address = (v) => { const m = /^\s*(?:mailto:)?([^\s<>,;"]+@[^\s<>,;"]+)\s*$/i.exec(v || ''); return m ? m[1].toLowerCase() : ''; };
const person = (p) => ({ name: text(p.params.CN).replace(/^['"]|['"]$/g, '').replace(/\n/g, ' ') || '', email: address(p.value) || address(p.params.EMAIL) });
const MEET = /https:\/\/(?:[\w-]+\.)*(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si|gotomeeting\.com|chime\.aws)\/[^\s<>"\\]{1,900}/i;

/**
 * -> { method, uid, sequence, title, start, end, allDay, location, online, notes, organizer, guests, repeat, instance } or null.
 * Times are milliseconds; an all-day event runs from the first midnight to the one after its last day, on this device's clock.
 */
export function readInvite(source, hint = '') {
  const lines = String(source || '').slice(0, 2e6).replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const zones = new Map(), events = [], stack = [];
  let method = '', zone = null, rule = null, event = null;
  for (const line of lines) {
    const p = property(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      const kind = p.value.trim().toUpperCase();
      stack.push(kind);
      if (kind === 'VTIMEZONE') zone = { rules: [] };
      else if (zone && (kind === 'STANDARD' || kind === 'DAYLIGHT')) zone.rules.push(rule = {});
      else if (kind === 'VEVENT' && events.length < 50) events.push(event = { guests: [] });
      continue;
    }
    if (p.name === 'END') { const kind = stack.pop(); if (kind === 'VTIMEZONE') { if (zone?.id) zones.set(zone.id, zone); zone = null; } else if (kind === 'VEVENT') event = null; else if (kind === 'STANDARD' || kind === 'DAYLIGHT') rule = null; continue; }
    const at = stack.at(-1);
    if (at === 'VCALENDAR' && p.name === 'METHOD') method = p.value.trim().toUpperCase();
    else if (at === 'VTIMEZONE' && p.name === 'TZID') zone.id = p.value.trim();
    else if (rule) { if (p.name === 'DTSTART') rule.start = p.value; else if (p.name === 'RRULE') rule.rule = p.value.trim(); else if (p.name === 'TZOFFSETTO') rule.to = p.value.trim(); } else if (event && at === 'VEVENT') {
      if (p.name === 'ATTENDEE') { if (event.guests.length < 500 && !/^(ROOM|RESOURCE)$/i.test(p.params.CUTYPE || '')) event.guests.push({ ...person(p), status: STATUS[(p.params.PARTSTAT || '').toUpperCase()] || 'waiting' }); } else event[p.name] ??= p;
    }
  }
  method = method || String(hint).toUpperCase();
  const e = events.find((x) => !x['RECURRENCE-ID']) || events[0], start = e && when(e.DTSTART, zones);
  if (!e || (!start && method !== 'REPLY')) return null;
  const day = !!start?.day, ends = when(e.DTEND, zones);
  let end = ends ? ends.time : start ? start.time + duration(e.DURATION?.value) : null;
  if (start && day && end <= start.time) { const d = new Date(start.time); end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); }
  if (start && end < start.time) end = start.time;
  const location = text(e.LOCATION?.value).slice(0, 5000), notes = text(e.DESCRIPTION?.value).slice(0, 20000), link = [e['X-GOOGLE-CONFERENCE'], e['X-MICROSOFT-SKYPETEAMSMEETINGURL'], e.CONFERENCE].map((p) => p?.value.trim()).find((v) => /^https:\/\//i.test(v || ''));
  const freq = Object.fromEntries((e.RRULE?.value || '').trim().toUpperCase().split(';').map((x) => x.split('='))), days = (freq.BYDAY || '').split(',').sort().join();
  const cancelled = method === 'CANCEL' || (method !== 'REPLY' && /CANCELLED/i.test(e.STATUS?.value || ''));
  return {
    method: cancelled ? 'CANCEL' : method || 'PUBLISH', uid: (e.UID?.value || '').trim().slice(0, 1000), sequence: parseInt(e.SEQUENCE?.value, 10) || 0,
    title: text(e.SUMMARY?.value).replace(/\s+/g, ' ').slice(0, 1000), start: start?.time ?? null, end, allDay: day,
    location: location.replace(/\s*\n\s*/g, ', ').slice(0, 1000), online: link || MEET.exec(location)?.[0] || MEET.exec(notes)?.[0] || '', notes,
    organizer: e.ORGANIZER ? person(e.ORGANIZER) : null, guests: e.guests.filter((g) => g.email),
    repeat: +(freq.INTERVAL || 1) !== 1 ? null : freq.FREQ === 'WEEKLY' && days === 'FR,MO,TH,TU,WE' ? 'weekdays' : { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' }[freq.FREQ] || null,
    instance: !!e['RECURRENCE-ID'],
  };
}
