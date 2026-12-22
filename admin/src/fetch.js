// Reads a file from an address elsewhere once, only to compare it. Never from inside the server's own network.
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { refuse } from './http.js';

const inside = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) inside.addSubnet(net, bits, 'ipv4');
const outside6 = new BlockList(); // of IPv6 only the public part is let through, without the ranges that lead back to IPv4
outside6.addSubnet('2000::', 3, 'ipv6');
const lead4 = new BlockList();
for (const [net, bits] of [['2001::', 32], ['2002::', 16], ['2001:db8::', 32]]) lead4.addSubnet(net, bits, 'ipv6');
export const isInside = (ip) => (isIP(ip) === 4 ? inside.check(ip, 'ipv4') : isIP(ip) === 6 ? !outside6.check(ip, 'ipv6') || lead4.check(ip, 'ipv6') : true);

const home = () => refuse(422, 'inside', 'That address lies inside a private network.', 'The apps could not reach it. Use an address everybody can open.');
/** Checks the address that is really connected to, so a name that changes its mind in between does not help. */
const guarded = (host, options, done) => lookup(host, { ...options, all: true }, (error, found) => {
  if (error) return done(error);
  if (!found.length || found.some((a) => isInside(a.address))) { try { home(); } catch (e) { return done(e); } }
  return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
});

/** -> the SHA-512 of the file in base64. */
export async function fetchOnce(url, { size, signal, progress = () => {}, private: allowed = false, ca, minutes = 60 }) {
  const all = AbortSignal.any([signal, AbortSignal.timeout(minutes * 60000)].filter(Boolean));
  for (let hop = 0; hop < 6; hop++) {
    const to = new URL(url), host = to.hostname.replace(/^\[|\]$/g, '');
    if (to.protocol !== 'https:') refuse(422, 'url', 'The address leads to a page without https.', 'Use an address that stays on https.');
    if (!allowed && isIP(host) && isInside(host)) home();
    const res = await new Promise((ok, fail) => {
      request(to, { headers: { 'user-agent': 'updates', accept: '*/*' }, signal: all, ca, agent: false, ...(!allowed && { lookup: guarded }) }, ok).on('error', fail).setTimeout(30000, function late() { this.destroy(new Error('no answer')); }).end();
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.destroy(); url = new URL(res.headers.location, to).href; continue; }
    if (res.statusCode !== 200) { res.destroy(); refuse(422, 'answer', `That address answers with ${res.statusCode}.`, 'Open it in a browser. It must start the download without signing in.'); }
    const told = res.headers['content-length'];
    if (told && Number(told) !== size) { res.destroy(); refuse(422, 'hash', 'The file there is not the one that was signed.', `It has ${told} bytes, the signed one has ${size}. Upload the file from the folder tools/release.mjs made to that place, then try again.`); }
    const hash = createHash('sha512');
    let got = 0;
    for await (const part of res) {
      if ((got += part.length) > size) { res.destroy(); refuse(422, 'hash', 'The file there is not the one that was signed.', 'It is longer than the signed one.'); }
      hash.update(part); progress(got);
    }
    return hash.digest('base64');
  }
  return refuse(422, 'url', 'The address leads on and on.', 'Use the address of the file itself.');
}
