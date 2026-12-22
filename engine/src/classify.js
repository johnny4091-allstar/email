// Focused or Other, and the tab of a message: Primary, Social, Promotions or Updates. Decided from the headers, from what
// the provider says, and from the people the person knows. Also what arrivals.js and search.js share: reading headers,
// comparing text, and hearing about every change.
import { ALL_PROVIDERS } from '../../js/data/providers.js';
import { lower } from './util.js';

// Letters with two forms that the index does not tell apart: the micro sign, the final sigma, …
const TWINS = { 'µ': 'μ', 'ſ': 's', 'ς': 'σ', 'ϐ': 'β', 'ϑ': 'θ', 'ϕ': 'φ', 'ϖ': 'π', 'ϰ': 'κ', 'ϱ': 'ρ', 'ϵ': 'ε' };
/** Lower case without accents: how names and text are compared. */
export const fold = (s) => {
  const t = String(s ?? '').toLowerCase();
  return /^[\x00-\x7f]*$/.test(t) ? t : t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/[µſςϐϑϕϖϰϱϵ]/g, (c) => TWINS[c]); // eslint-disable-line no-control-regex
};

const watchers = new WeakMap();
/** Everything that goes through store.apply() passes here once, however many parts are interested. */
function watched(ctx) {
  let w = watchers.get(ctx.store);
  if (!w) {
    watchers.set(ctx.store, w = { before: new Set(), after: new Set() });
    const apply = ctx.store.apply, oops = (e) => ctx.log?.('error', `watch: ${e?.stack || e}`);
    ctx.store.apply = async (ops, options) => {
      const how = { from: options?.from ?? 'ui' };
      for (const f of w.before) try { await f(ops, how); } catch (e) { oops(e); }
      const changes = await apply(ops, options);
      if (changes.length) for (const f of w.after) try { f(changes, how); } catch (e) { oops(e); }
      return changes;
    };
  }
  return w;
}
/**
 * fn(changes, { from }) after every change to the data, whether it came from the interface, a server or the engine.
 * onCommit() leaves out what comes from a server, and a message read on another device is exactly that.
 */
export const watchChanges = (ctx, fn) => { const { after } = watched(ctx); after.add(fn); return () => after.delete(fn); };
/** fn(ops, { from }) before a change is saved. It may complete the items that are about to be stored. */
export const beforeChanges = (ctx, fn) => { const { before } = watched(ctx); before.add(fn); return () => before.delete(fn); };

// --- headers -----------------------------------------------------------------------------------------------
/** Headers in any of the forms the parts use (object, Map, list of pairs or of { key, value }, raw text) as name -> values. */
export function readHeaders(headers) {
  const out = new Map();
  const add = (k, v) => { if (v === undefined || v === null) return; const key = lower(k); if (!out.has(key)) out.set(key, []); out.get(key).push(...(Array.isArray(v) ? v : [v]).map((x) => String(x?.value ?? x).replace(/\r?\n[ \t]*/g, ' ').trim())); };
  if (!headers) return out;
  if (headers instanceof Uint8Array) headers = new TextDecoder().decode(headers);
  if (typeof headers === 'string') {
    for (const l of headers.split(/\r?\n(?![ \t])/)) { const i = l.indexOf(':'); if (i > 0) add(l.slice(0, i), l.slice(i + 1)); }
  } else if (headers instanceof Map) headers.forEach((v, k) => add(k, v));
  else if (Array.isArray(headers)) for (const h of headers) { if (Array.isArray(h)) add(h[0], h[1]); else if (h) add(h.key ?? h.name, h.value ?? h.line); }
  else for (const [k, v] of Object.entries(headers)) add(k, v);
  return out;
}

// --- who sent it ---------------------------------------------------------------------------------------------
const NO_REPLY = /(^|[._+-])(no|not|do[._-]?not|dont|never|ne)[._-]?(reply|reponse|respond|answer|repondre)|^(noreply|donotreply|nepasrepondre|keine[._-]?antwort|no[._-]?contestar|no[._-]?responder)/;
const ROBOT = /^(mailer-?daemon|postmaster|bounces?|daemon|root|cron|www-data|automated?|auto|robot|bot|system|mailer|notif(y|ications?|ication)?|alerts?)([._+-]|$)|[._+-](bounces?|notifications?|mailer|robot)$/;
const MARKETING = /^(news|newsletters?|marketing|promo(tions?|s)?|offers?|deals?|sales?|campaigns?|specials?|rewards|e?mailings?|emails?|nieuwsbrief|angebote?|ofertas?|offres?)([._+-]|$)/;
const SOCIAL = ['facebook.com', 'facebookmail.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'pinterest.com', 'reddit.com', 'redditmail.com', 'tiktok.com', 'snapchat.com', 'discord.com', 'discordapp.com', 'meetup.com',
  'nextdoor.com', 'quora.com', 'tumblr.com', 'vk.com', 'xing.com', 'strava.com', 'mastodon.social', 'bsky.app', 'threads.net', 'youtube.com', 'twitch.tv', 'whatsapp.com', 'telegram.org', 'couchsurfing.com', 'badoo.com', 'tinder.com', 'hinge.co', 'bumble.com'];
const SHARED_DOMAINS = new Set(ALL_PROVIDERS.flatMap((p) => p.domains || []));

const localPart = (email) => lower(email).split('@')[0];
const domainOf = (email) => lower(email).split('@')[1] || '';
export const isNoReply = (email) => NO_REPLY.test(localPart(email));
/** An address nobody reads: no-reply, bounces, daemons, and the addresses that run mailing lists. */
export const isRobot = (email) => isNoReply(email) || ROBOT.test(localPart(email)) || /^(owner-|listserv|majordomo|mailman)|-(owner|request|bounces?|errors?|confirm|subscribe|unsubscribe)$/.test(localPart(email));
const under = (domain, list) => list.some((d) => domain === d || domain.endsWith(`.${d}`));

/** What the headers say about how a message was sent. */
export function traits(m, headers = readHeaders(m.headers)) {
  const has = (k) => headers.has(k), first = (k) => lower(headers.get(k)?.[0]);
  const precedence = first('precedence'), submitted = first('auto-submitted');
  return {
    list: !!m.list || has('list-id') || has('list-post') || has('list-help') || has('mailing-list') || precedence === 'list',
    talk: has('list-post') && !/^no\b/.test(first('list-post')), // people can write to it
    unsubscribe: !!m.unsubscribe || has('list-unsubscribe'),
    bulk: /^(bulk|junk|list)\b/.test(precedence) || has('feedback-id') || has('x-campaign') || has('x-campaignid') || has('x-campaign-id') || has('x-mailgun-sid') || has('x-mc-user') || has('x-sg-eid') || has('x-csa-complaints') || has('x-mailer-recptid'),
    auto: !!m.auto || (!!submitted && !/^no\b/.test(submitted)),
    noReply: isNoReply(m.from?.email), robot: isRobot(m.from?.email),
  };
}

// --- what it is about ------------------------------------------------------------------------------------------
const URGENT = /\b(verification|security|access|login|log-?in|sign-?in|one[- ]time|confirmation|authenti[a-z]+) (code|pin|passcode|password|alert|link|attempt)\b|\b(otp|2fa|passcode)\b|\breset (your |the )?password\b|\bpassword reset\b|\b(code|pin)\b.{0,12}\b\d{4,8}\b|\b\d{4,8}\b.{0,20}\b(code|pin)\b|\bverify your\b|\bconfirm your (e-?mail|account|address)\b/i;
const OFFER = /\d\s?%|[%€$£]\s?\d+ off|\b(off|sale|save|deals?|discount|coupon|voucher|offers?|promo|free shipping|last chance|ends (today|tonight|soon)|black friday|cyber monday|new arrivals?|just dropped|shop now|limited time|exclusive|rabatt|angebot|korting|aanbieding|soldes|promotion|oferta|descuento|sconto|offerta)\b/i;
const BUSINESS = /\b(receipt|invoice|order|shipped|shipment|shipping|deliver(y|ed|ies)|dispatch(ed)?|tracking|ticket|booking|booked|reservation|itinerary|statement|payment|paid|refund|bill|renewal|subscription|appointment|reminder|confirmation|confirmed|account|terms|policy|rechnung|bestellung|lieferung|buchung|factuur|bestelling|levering|facture|commande|livraison|pedido|factura|ordine|fattura)\b/i;
const TABS = { primary: 'primary', personal: 'primary', social: 'social', promotions: 'promotions', promo: 'promotions', updates: 'updates', forums: 'updates', notification: 'updates', group: 'updates', reservations: 'updates', purchases: 'updates' };

/** The provider's own category, as "promotions", "CATEGORY_PROMOTIONS" or "^smartlabel_promo", or null. */
export function providerTab(m) {
  for (const x of [m.category, m.gmail?.category, ...[m.labels, m.gmail?.labels].flatMap((l) => (Array.isArray(l) ? l : l instanceof Set ? [...l] : []))]) {
    const key = typeof x === 'string' && /^(?:\\?category[_/ ]|\^smartlabel_)?([a-z]+)$/i.exec(x)?.[1].toLowerCase();
    if (key && Object.hasOwn(TABS, key) && (x === m.category || x === m.gmail?.category || /category|smartlabel/i.test(x))) return TABS[key];
  }
  return null;
}

function bulkTab(m, t) {
  const subject = m.subject || '', who = localPart(m.from?.email);
  if (under(domainOf(m.from?.email), SOCIAL)) return 'social';
  if (t.talk) return 'updates';
  if (BUSINESS.test(subject) && !OFFER.test(subject)) return 'updates';
  if (t.unsubscribe && (OFFER.test(subject) || MARKETING.test(who) || t.bulk)) return 'promotions';
  return MARKETING.test(who) && OFFER.test(subject) ? 'promotions' : 'updates';
}

/**
 * One message. `who` is what arrivals.js looked up: { mine, contacts, written: Sets of addresses (own, saved, written to),
 * threads: Set of conversations the person wrote in, domains: Set of own organisations, choices: Map email -> bucket }
 */
export function classify(m, who) {
  const from = lower(m.from?.email), t = traits(m), given = providerTab(m), domain = domainOf(from);
  const known = who.mine.has(from) || who.contacts.has(from) || who.written.has(from);
  const answers = !t.unsubscribe && m.thread != null && who.threads.has(m.thread);
  const colleague = !t.robot && !t.bulk && who.domains.has(domain);
  const mass = t.list || t.unsubscribe || t.bulk || t.auto || t.robot || (MARKETING.test(localPart(from)) && !known);
  const tab = given || (mass && !known && !answers && !colleague ? bulkTab(m, t) : 'primary');
  let bucket;
  if (known || answers || colleague || m.invite) bucket = 'focused';
  else if (URGENT.test(m.subject || '') && tab !== 'promotions') bucket = 'focused'; // a code someone is waiting for
  else if (m.focus === 'focused' || m.focus === 'other') bucket = m.focus;           // Outlook's own answer
  else bucket = given ? (given === 'primary' ? 'focused' : 'other') : mass ? 'other' : 'focused';
  return { bucket: who.choices.get(from) || bucket, tab };
}

/** Domains that belong to one organisation, not to a mail service everybody uses. */
export const ownDomains = (accounts) => new Set(accounts.map((a) => domainOf(a.email)).filter((d) => d && !SHARED_DOMAINS.has(d) && !ALL_PROVIDERS.some((p) => p.regional?.test(d))));
