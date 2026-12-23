// The start of the apps: northern lights, an envelope that drops in, words that bounce into place. It plays for 12 seconds at every
// start while the mailboxes open behind it, and ends at once with Skip, Escape, Enter or Back. Loaded before main.js, so it stands on its own.
import { curtain, noise, ridge } from './sky.js';

export const LONG = 12000;
const LEAVE = 800, NAME = 'Aerogram', FROM = 2.7; // the envelope lands first
/** What is said, when it comes and when it goes, in seconds. */
export const LINES = [['All your accounts', 4.3, 6.2], ['Mail, calendar and tasks', 6.6, 8.6], ['One calm inbox', 9]];

let box = null;
const heard = new Set();
export const splashOn = () => !!box;
export const onSplashEnd = (fn) => heard.add(fn);
/** Returns whether there was anything to end. */
export function endSplash() {
  if (!box) return false;
  const old = box;
  box = null;
  old.classList.add('done');
  setTimeout(() => old.remove(), LEAVE);
  removeEventListener('keydown', keys, true);
  const app = document.getElementById('app');
  app.inert = false;
  if (matchMedia('(pointer: fine)').matches) app.querySelector('[data-autofocus]')?.focus();
  for (const fn of heard) fn();
  return true;
}
/** Nobody sees yet what a key would do behind the lights. Ctrl+W and Alt+F4 go on closing the window. */
function keys(e) {
  if (['Escape', 'Enter', ' '].includes(e.key)) endSplash();
  else if (['Tab', 'F4', 'w', 'W'].includes(e.key) && (e.key === 'Tab' || e.ctrlKey || e.altKey)) return;
  e.preventDefault(); e.stopPropagation();
}

const span = (text, at) => `<span style="--d:${at.toFixed(2)}s">${text}</span>`;
function paint() {
  const w = innerWidth, h = innerHeight, r = Math.min(1.5, devicePixelRatio || 1), GREEN = '74,232,164', TEAL = '46,176,196', VIOLET = '138,98,232', PINK = '214,96,196';
  const [stars, a, b, land] = [...box.querySelectorAll('canvas')].map((c, i) => { c.width = w * (i % 3 ? 1.16 : 1) * r; c.height = h * r; const g = c.getContext('2d'); g?.scale(r, r); return g; });
  if (!stars || !land) return; // the plain night behind it is enough
  const z = noise(3), wide = w * 1.16;
  for (let i = 0; i < w * h / 3600; i++) {
    const s = z(i * 5.3 + 2);
    stars.fillStyle = `rgba(226,240,255,${(0.15 + 0.7 * s * s).toFixed(2)})`;
    stars.beginPath(); stars.arc(z(i * 1.7) * w, z(i * 2.9 + 80) * h * 0.86, 0.5 + 0.9 * s * s, 0, 7); stars.fill();
  }
  curtain(a, wide, { seed: 2, hues: [GREEN, TEAL, VIOLET], edge: (x) => h * 0.25 + h * 0.05 * Math.sin(x / 130), rise: () => h * 0.3, power: () => 0.72 });
  curtain(a, wide, { seed: 7, hues: [TEAL, VIOLET, PINK], edge: (x) => h * 0.13 + h * 0.04 * Math.cos(x / 170 + 1), rise: () => h * 0.2, power: () => 0.5 });
  curtain(b, wide, { seed: 19, hues: [GREEN, TEAL, PINK], edge: (x) => h * 0.3 + h * 0.06 * Math.sin(x / 190 + 2), rise: () => h * 0.36, power: () => 0.6 });
  ridge(land, w, h, { seed: 11, base: h * 0.1, tall: 90, step: 6, color: '#0c2036' });
  ridge(land, w, h, { seed: 13, base: h * 0.055, tall: 70, step: 6, color: '#0a182b' });
  ridge(land, w, h, { seed: 17, base: 14, tall: 34, step: 5, color: '#060d1b', trees: 1.8 });
}
function start() {
  box = document.createElement('div');
  box.className = 'splash';
  box.innerHTML = `<canvas></canvas><canvas class="lights"></canvas><canvas class="lights more"></canvas><canvas></canvas>
    <div class="mid"><svg viewBox="4 11 56 42" aria-hidden="true"><defs><linearGradient id="splash-g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#63f0b4"/><stop offset=".55" stop-color="#4fd3e3"/><stop offset="1" stop-color="#a79bff"/></linearGradient></defs><rect x="4" y="11" width="56" height="42" rx="9" fill="url(#splash-g)"/><path d="M13 24.5 32 38l19-13.5" fill="none" stroke="#051826" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <div class="name" role="img" aria-label="${NAME}">${[...NAME].map((c, i) => span(c, FROM + i * 0.11)).join('')}</div>
      <div class="say">${LINES.map(([text, from, to]) => `<p${to ? ` class="goes" style="--end:${to}s"` : ''}>${text.split(' ').map((w, i) => span(w, from + i * 0.24)).join(' ')}</p>`).join('')}</div></div>
    <button type="button">Skip</button><i class="line"></i>`;
  box.querySelector('button').onclick = endSplash;
  document.body.append(box);
  document.getElementById('app').inert = true;
  addEventListener('keydown', keys, true);
  try { paint(); } catch (e) { console.error(e); }
  setTimeout(endSplash, LONG - LEAVE);
}
// Only in the apps, and not when somebody pressed Try again: that is the same start.
const inApp = globalThis.window && (window.aerogram?.post || window.AerogramLink);
if (inApp && performance.getEntriesByType?.('navigation')[0]?.type !== 'reload') start();
