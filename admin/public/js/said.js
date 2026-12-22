// How the page talks about releases and about what happened.
import { CHANNELS, PLATFORMS, size } from './words.js';
export { CHANNELS, PLATFORMS, size };

export const reach = (percent) => (percent >= 100 ? 'All devices' : `${percent} of 100 devices`);
export const stateOf = (r) => (r.state === 'draft' ? { word: 'Not out yet', icon: 'package', tone: 'rest' }
  : r.state === 'paused' ? { word: 'Paused', icon: 'pause', tone: 'warn' }
    : r.state === 'withdrawn' ? { word: 'Taken back', icon: 'undo-2', tone: 'bad' }
      : r.replaced ? { word: `Replaced by ${r.replaced}`, icon: 'circle-check', tone: 'rest' }
        : r.percent === 100 ? { word: 'Out', icon: 'circle-check', tone: 'go' } : { word: 'Going out', icon: 'trending-up', tone: 'go' });

const ROLE = { owner: 'Owner', editor: 'Editor' };
const FIELDS = {
  percent: ['Who gets it', reach], plan: ['Raised by itself', (v) => (v ? `${v} more each day` : 'no')], channel: ['For', (v) => CHANNELS[v]], minimum: ['Oldest version that is still fine', (v) => v || 'any'],
  important: ['Important', (v) => (v ? 'yes' : 'no')], notes: ['What is new', (v) => v || 'nothing'], role: ['Role', (v) => ROLE[v]], name: ['Name', (v) => v], links: ['Links that ended with it', (v) => v], on: ['Second step for all', (v) => (v ? 'needed' : 'free to choose')], id: ['Key', (v) => v], size: ['File', size], from: ['Read from', (v) => v],
};
const SAYS = {
  setup: () => 'set up this page',
  'signin.device': () => 'signed in on a new device', 'signin.recovery': (e) => `signed in with a recovery code, ${e.after?.left ?? 0} left`,
  'me.password': () => 'set a new password', 'me.reset': () => 'set a new password with a link made on the server', 'me.name': () => 'changed the name',
  'me.second.on': () => 'turned on the second step', 'me.second.new': () => 'moved the second step to another phone', 'me.second.off': () => 'turned off the second step', 'me.codes': () => 'made new recovery codes',
  'person.invite': (e) => `invited ${e.target}`, 'person.uninvite': (e) => `took back the link for ${e.target}`, 'person.join': (e) => `joined with ${e.target}`,
  'person.role': (e) => `changed the role of ${e.target}`, 'person.remove': (e) => `removed ${e.target}`, 'person.link': (e) => `made a link for a new password for ${e.target}`, 'person.second.off': (e) => `switched off the second step of ${e.target}`,
  'release.add': (e) => `added ${e.target}`, 'release.publish': (e) => `brought out ${e.target}`, 'release.change': (e) => `changed ${e.target}`, 'release.pause': (e) => `paused ${e.target}`, 'release.resume': (e) => `let ${e.target} go on`,
  'release.withdraw': (e) => `took back ${e.target}`, 'release.discard': (e) => `discarded ${e.target}`, 'release.clear': (e) => `deleted the file of ${e.target}`, 'release.forget': (e) => `freed the number of ${e.target}`, 'release.changed': (e) => `paused ${e.target}, because the file elsewhere is no longer the one that was signed`, 'release.copy': (e) => `paused ${e.target}, because the server was brought back from a copy`,
  'release.plan': (e) => (e.after?.percent ? `raised ${e.target}` : `stopped raising ${e.target}`),
  'settings.key.add': (e) => `added the key “${e.target}”`, 'settings.key.remove': (e) => `removed the key “${e.target}”`, 'settings.second': () => 'changed who needs the second step',
};
const OWN = { add: 'added it', publish: 'brought it out', change: 'changed it', pause: 'paused it', resume: 'let it go on', withdraw: 'took it back', clear: 'deleted its file', plan: 'raised it', changed: 'paused it, because the file elsewhere is no longer the one that was signed', copy: 'paused it, because the server was brought back from a copy' };
/** An entry of the log: { text, changes: [{ label, from, to }] }. `own` on the page of the release itself, where its name says nothing new. */
export function said(e, own) {
  const keys = Object.keys(FIELDS).filter((k) => (e.after && k in e.after) || (e.before && k in e.before));
  const show = (side, k) => (side && k in side ? FIELDS[k][1](side[k]) : null);
  // What a draft happened to hold before it came out says nothing.
  const first = e.what === 'release.publish';
  return { text: own && OWN[e.what.slice(8)] || (SAYS[e.what] || (() => e.what))(e), changes: keys.map((k) => ({ label: FIELDS[k][0], from: first ? null : show(e.before, k), to: show(e.after, k), long: k === 'notes' })) };
}
