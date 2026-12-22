// Finding out how to connect a mailbox from its address. Our own table first, then what the domain and Mozilla's
// list publish. Only the domain leaves the device, never the address, always over https, and never to an address
// inside this computer or the local network. Whatever does not come from the table is marked `guessed`: DNS can be
// forged, so a person confirms the servers before a password is sent.
import { MailError, lower } from './util.js';
import { answers } from './auth/check.js';
import { providerById, providerFor, settingsFor, parseAddress } from '../../js/data/providers.js';

const BUDGET = 6000, EACH = 3500, HEAD_START = 1200, KEEP = 10 * 60 * 1000, LARGEST = 64 * 1024;
const LIST_HOST = 'autoconfig.thunderbird.net', LIST = `https://${LIST_HOST}/v1.1/`;

// --- addresses that discovery never contacts -------------------------------------------------------------------
const V4 = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]];
const v4 = (ip) => { const p = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)?.slice(1).map(Number); return p && p.every((n) => n < 256) ? p.reduce((a, n) => a * 256 + n, 0) : null; };
function v6(ip) { // -> eight numbers
  let text = ip.toLowerCase().split('%')[0];
  const tail = /(^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) { const n = v4(tail[2]); if (n === null) return null; text = `${text.slice(0, -tail[2].length)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`; }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const [a, b] = halves.map((h) => (h ? h.split(':') : [])), all = b ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return all.length === 8 && all.every((x) => /^[0-9a-f]{1,4}$/.test(x)) ? all.map((x) => Number.parseInt(x, 16)) : null;
}
/** Is this an address on the public internet? */
export function isPublic(ip) {
  const n = v4(ip);
  if (n !== null) return !V4.some(([net, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4(net) / 2 ** (32 - bits)));
  const x = v6(ip);
  if (!x) return false;
  const inner = (hi, lo) => isPublic(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  if (x.slice(0, 5).every((y) => y === 0) && (x[5] === 0xffff || x[5] === 0)) return x[5] === 0xffff && inner(x[6], x[7]); // ::1, ::, and IPv4 written as IPv6
  if (x[0] === 0x64 && x[1] === 0xff9b) return inner(x[6], x[7]);
  if (x[0] === 0x2002) return inner(x[1], x[2]);
  return (x[0] & 0xe000) === 0x2000 && !(x[0] === 0x2001 && x[1] === 0xdb8);
}
const INSIDE = /(^|\.)(localhost|local|localdomain|internal|intranet|private|corp|home|lan|home\.arpa|invalid|onion)$/;
/** A server name in its plain form, or '' when it is not one of the public internet. Accepts names with other letters. */
export function publicName(name) {
  let host;
  try { host = new URL(`https://${String(name).trim().replace(/\.$/, '')}`); } catch { return ''; }
  const h = host.hostname;
  return host.href === `https://${h}/` && h.length < 254 && /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(h) && !INSIDE.test(h) ? h : '';
}

// --- the configuration file of a domain ---------------------------------------------------------------------------
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(amp|lt|gt|quot|apos);/g, (_, x) => ENTITY[x]).trim();
const inside = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, 'gi'))].map((m) => ({ type: /\btype\s*=\s*["']([^"']*)["']/i.exec(m[1] || '')?.[1].toLowerCase() || '', body: m[2] }));
const field = (xml, tag) => plain(inside(xml, tag)[0]?.body || '');
/** Read a Thunderbird-style file: { name, imap, smtp, smtpAlso, user, dav } or null when it offers nothing safe. */
export function readConfig(xml, { domain }) {
  if (typeof xml !== 'string' || xml.length > LARGEST || !/<clientConfig[\s>]/i.test(xml) || /<!(DOCTYPE|ENTITY)/i.test(xml)) return null;
  const text = xml.replace(/<!--[\s\S]*?-->/g, ''), box = inside(text, 'emailProvider')[0]?.body || text;
  const servers = (tag, type) => inside(box, tag).filter((s) => s.type === type).map(({ body }) => {
    const how = field(body, 'socketType').toUpperCase(), user = field(body, 'username').toUpperCase(), ways = inside(body, 'authentication').map((a) => lower(plain(a.body)));
    return {
      host: publicName(field(body, 'hostname').replace(/%EMAILDOMAIN%/gi, domain)), port: Number(field(body, 'port')), security: how === 'SSL' ? 'SSL/TLS' : how === 'STARTTLS' ? 'STARTTLS' : '',
      form: user === '%EMAILLOCALPART%' ? 'local' : 'address', oauthOnly: ways.length > 0 && ways.every((w) => w === 'oauth2'),
    };
  }).filter((s) => s.host && s.security && Number.isInteger(s.port) && s.port > 0 && s.port < 65536).sort((a, b) => (a.security === b.security ? 0 : a.security === 'SSL/TLS' ? -1 : 1));
  const [imap] = servers('incomingServer', 'imap'), [smtp, ...more] = servers('outgoingServer', 'smtp');
  if (!imap || !smtp) return null;
  const only = ({ host, port, security }) => ({ host, port, security }), forms = (s) => (s.form === 'local' ? ['local', 'address'] : ['address', 'local']);
  const web = (tag, type) => { try { const u = new URL(field(inside(box, tag).find((x) => x.type === type)?.body || '', 'serverURL')); return u.protocol === 'https:' && publicName(u.hostname) ? u.href : null; } catch { return null; } };
  const dav = { calendar: web('calendar', 'caldav'), contacts: web('addressBook', 'carddav') };
  return {
    name: field(box, 'displayShortName').slice(0, 60) || field(box, 'displayName').slice(0, 60), imap: only(imap), smtp: only(smtp), smtpAlso: more[0] ? only(more[0]) : null,
    user: { imap: forms(imap), smtp: forms(smtp) }, dav: dav.calendar || dav.contacts ? dav : null, oauthOnly: imap.oauthOnly,
  };
}

// Endings under which people register names, as far as two labels are needed to tell (co.uk, com.au, …).
const SECOND = /^(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/;
/** The names of mail servers, the first choice first. Accepts records and plain "10 mx.example" lines. */
const mxNames = (records) => (Array.isArray(records) ? records : []).map((r) => (typeof r === 'string' ? { exchange: r.split(/\s+/).pop(), priority: Number.parseInt(r, 10) || 0 } : r || {}))
  .sort((a, b) => a.priority - b.priority).map((r) => lower(r.exchange).replace(/\.$/, '')).filter(Boolean);
/** The result of a job, or null when it fails or takes longer than `most`. */
const patient = (job, most) => new Promise((done) => {
  const timer = setTimeout(() => done(null), most), end = (x) => { clearTimeout(timer); done(x ?? null); };
  Promise.resolve(job).then(end, () => end(null));
});
/** The registered name a host belongs to: imap.mail.hale.co.uk -> hale.co.uk */
export const ownerOf = (host) => { const l = host.split('.'); return l.slice(SECOND.test(l.slice(-2).join('.')) ? -3 : -2).join('.'); };

export function createDiscovery({ host }) {
  const running = new Map(), kept = new Map(); // domain -> search, domain -> { at, found }

  function search(domain) {
    let stopped = false;
    const until = Date.now() + BUDGET, left = (most = EACH) => Math.max(0, Math.min(most, until - Date.now()));
    const within = (job, most) => patient(job, left(most));
    const lookups = new Map();
    const dns = (name, type) => { const key = `${type} ${name}`; if (!lookups.has(key)) lookups.set(key, within(host.resolve(name, type)).then((x) => (Array.isArray(x) ? x : []))); return lookups.get(key); };
    /** One public address of a server, or null when it has none or any of its addresses is private. */
    async function addressOf(name) {
      const ips = (await Promise.all([dns(name, 'A'), dns(name, 'AAAA')])).flat().map((x) => String(x?.address ?? x));
      return ips.length && ips.every(isPublic) ? ips[0] : null;
    }
    async function read(url, hops = 0) {
      const u = new URL(url), name = publicName(u.hostname);
      if (stopped || !left() || u.protocol !== 'https:' || u.username || u.port || !name || (u.host !== LIST_HOST && !(await addressOf(name))) || stopped || !left()) return null;
      const r = await host.http(u.href, { headers: { accept: 'application/xml, text/xml' }, timeout: left(), redirect: 'manual' });
      const to = Object.entries(r.headers || {}).find(([k]) => k.toLowerCase() === 'location')?.[1];
      if (r.status >= 300 && r.status < 400 && to && hops < 3) return read(new URL(to, u).href, hops + 1);
      return r.status === 200 && r.body.length <= LARGEST ? new TextDecoder().decode(r.body) : null;
    }
    const file = async (url, source) => { const got = readConfig(await read(url), { domain }); return got && { ...got, source }; };
    /** The first answer in this order, although all are asked at the same time. */
    const firstOf = async (jobs, most) => { const all = jobs.map((j) => within(j, most)); for (const job of all) { const got = await job; if (got) return got; } return null; };
    const published = (d) => firstOf([file(`https://autoconfig.${d}/.well-known/client-autoconfig.xml`, 'autoconfig'), file(`https://autoconfig.${d}/mail/config-v1.1.xml`, 'autoconfig'), file(`https://${d}/.well-known/autoconfig/mail/config-v1.1.xml`, 'autoconfig'), file(LIST + d, 'list')]);

    async function byMx() {
      const mx = mxNames(await dns(domain, 'MX'));
      const provider = providerFor(domain, mx);
      if (provider) return { provider, ...settingsFor(provider, domain, mx), source: 'mx' };
      const owners = [...new Set(mx.filter(publicName).map(ownerOf))].filter((d) => d !== domain && d !== ownerOf(domain)).slice(0, 2);
      const got = owners.length ? await firstOf(owners.map(published)) : null;
      return got && { ...got, source: 'mx' };
    }
    async function srv(service) {
      const [best] = (await dns(`_${service}._tcp.${domain}`, 'SRV')).filter((r) => publicName(r?.name)).sort((a, b) => a.priority - b.priority || b.weight - a.weight); // "." means: not offered
      return best ? { host: publicName(best.name), port: Number(best.port) } : null;
    }
    const davRecords = async () => {
      const [calendar, contacts] = (await Promise.all([srv('caldavs'), srv('carddavs')])).map((s) => s && `https://${s.host}${s.port === 443 ? '' : `:${s.port}`}/`);
      return calendar || contacts ? { calendar, contacts } : null;
    };
    async function byRecords() {
      const [imaps, imap, smtps, smtp] = await Promise.all(['imaps', 'imap', 'submissions', 'submission'].map(srv));
      const secure = (s, security) => s && { ...s, security }, out = secure(smtps, 'SSL/TLS') || secure(smtp, 'STARTTLS'), into = secure(imaps, 'SSL/TLS') || secure(imap, 'STARTTLS');
      return into && out ? { imap: into, smtp: out, smtpAlso: smtps && smtp ? secure(smtp, 'STARTTLS') : null, source: 'srv' } : null;
    }
    /** Knock at the usual names. Only a server with a valid certificate counts, and nothing is sent to it. */
    async function byTrying(busy) {
      if ((await within(busy, HEAD_START)) || stopped) return null; // found already
      const knock = async (kind, name, port, security) => {
        const address = await addressOf(name);
        if (!address || stopped || !(await answers(kind, { host: name, address, port, security }))) return null;
        return { host: name, port, security };
      };
      const [imap, ...out] = await Promise.all([
        firstOf([`imap.${domain}`, `mail.${domain}`].map((n) => knock('imap', n, 993, 'SSL/TLS'))),
        firstOf([`smtp.${domain}`, `mail.${domain}`].map((n) => knock('smtp', n, 465, 'SSL/TLS'))), firstOf([`smtp.${domain}`, `mail.${domain}`].map((n) => knock('smtp', n, 587, 'STARTTLS'))),
      ]), [smtp, second] = out.filter(Boolean);
      return imap && smtp ? { imap, smtp, smtpAlso: second || null, source: 'tried' } : null;
    }

    const run = (async () => {
      const order = [published(domain), byMx(), byRecords()], known = firstOf(order, BUDGET);
      const [got, mx, dav] = await Promise.all([firstOf([known, byTrying(known)], BUDGET), within(order[1]), within(davRecords())]);
      if (!got) return null;
      // A web host may publish its own servers for a domain whose mail is really at Google or Microsoft. Offer both.
      const other = got.source !== 'mx' && mx?.provider ? mx : null;
      return { ...got, dav: got.dav || dav, others: other ? [other] : [] };
    })();
    return { run, stop: () => { stopped = true; } };
  }

  return {
    /**
     * -> { provider (an entry of the table), imap, smtp, smtpAlso, user, dav, help, guessed, source, others }
     * source: table | autoconfig | list | mx | srv | tried | none. Rejects with 'cancelled' after cancel().
     */
    async find(email, { provider: chosen } = {}) {
      const address = parseAddress(email);
      if (!address) throw new MailError('invalid', 'Enter a full address, such as name@company.example.');
      const { domain } = address, known = chosen ? providerById(chosen) : providerFor(domain), other = providerById('imap');
      const name = publicName(domain);
      if (known && known.id !== 'imap' && known.id !== 'exchange') {
        // Zoho and Yandex have several server names. For an own domain its mail servers tell which ones are right.
        const mx = known.zones && name && providerFor(domain) !== known ? mxNames(await patient(host.resolve(name, 'MX'), EACH)) : [], settings = settingsFor(known, domain, mx);
        if (mx.length && providerFor(domain, mx) === known) kept.set(name, { at: Date.now(), found: { provider: known, ...settings, source: 'mx' } });
        return { provider: known, ...settings, guessed: false, source: 'table', others: [] };
      }
      const blank = { provider: known || other, ...settingsFor(other), guessed: true, source: 'none', others: [] };
      if (!name) return { ...blank, imap: { ...other.imap }, smtp: { ...other.smtp } };
      const fill = (got) => ({ ...blank, ...got, provider: got.provider || blank.provider, user: got.user || blank.user, help: got.help || (got.oauthOnly ? { note: 'This provider says that it lets apps in through its own sign-in page only. A password may not work here.' } : {}), others: (got.others || []).map((o) => ({ ...blank, ...o })) });
      const old = kept.get(name);
      if (old && Date.now() - old.at < KEEP) return fill(old.found);
      let job = running.get(name);
      if (!job) {
        for (const x of running.values()) x.cancel(); // the person went on to another address
        const { run, stop } = search(name);
        let cancel;
        const stopped = new Promise((_, reject) => { cancel = () => { stop(); running.delete(name); reject(new MailError('cancelled', 'The search was stopped.')); }; });
        stopped.catch(() => {});
        job = { cancel, result: Promise.race([run, stopped]).finally(() => { if (running.get(name) === job) running.delete(name); }) };
        job.result.catch(() => {});
        running.set(name, job);
      }
      const found = await job.result;
      if (found) kept.set(name, { at: Date.now(), found });
      // Nothing found: names to start from, for the person to correct.
      return found ? fill(found) : { ...blank, imap: { host: `${known?.id === 'exchange' ? 'mail' : 'imap'}.${name}`, port: 993, security: 'SSL/TLS' }, smtp: { host: `${known?.id === 'exchange' ? 'mail' : 'smtp'}.${name}`, port: 587, security: 'STARTTLS' } };
    },
    /** What was found for this domain a moment ago, if anything. */
    recent: (domain) => kept.get(publicName(domain))?.found || null,
    cancel() { for (const x of [...running.values()]) x.cancel(); },
  };
}
