// The download page for everybody: plain HTML without scripts it needs.
import { size, systemName } from '../public/js/words.js';

const html = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const KINDS = [
  { id: 'windows', name: 'Windows', steps: ['Open the downloaded file and follow the steps.', 'If Windows says it does not know the program, choose “More info”, then “Run anyway”.'] },
  { id: 'android', name: 'Android', steps: ['Open the downloaded file on your phone.', 'Android asks once whether your browser may install apps. Allow it, then choose “Install”.'] },
];

export function downloadPage(found) {
  const any = KINDS.some((k) => found[k.id]);
  const card = ({ id, name, steps }) => {
    const r = found[id];
    if (!r) return `<section class="get"><h2>${name}</h2><p class="mute">Not here yet.</p></section>`;
    const hash = Buffer.from(r.sha512, 'base64').toString('hex');
    return `<section class="get"><h2>${name}</h2>
      <a class="btn send" href="${html(r.address)}" rel="nofollow">Download for ${name}</a>${r.host ? `<p class="mute">From ${html(r.host)}</p>` : ''}
      <p class="facts">Version ${html(r.version)}, ${size(r.size)}<br>${html(systemName(id, r.system))}<br><time datetime="${new Date(r.out).toISOString().slice(0, 10)}">${new Date(r.out).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}</time></p>
      ${r.notes ? `<h3>What is new</h3><p class="notes">${html(r.notes)}</p>` : ''}
      <h3>Installing</h3><ol>${steps.map((s) => `<li>${s}</li>`).join('')}</ol>
      <details><summary>Check the file</summary><p>SHA-512 of ${html(r.name)}</p><code>${hash}</code></details></section>`;
  };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download Aerogram</title><meta name="description" content="Aerogram, one inbox for all your mail accounts, for Windows and Android."><link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/base.css"><link rel="stylesheet" href="/assets/css/download.css"><script type="module" src="/assets/js/backdrop.js"></script></head>
<body class="open"><canvas class="sky" aria-hidden="true"></canvas>
<main class="page"><header class="frame"><img src="/assets/icon.svg" width="64" height="64" alt=""><h1>Aerogram</h1><p>${any ? 'All your mail accounts in one inbox. After this the app keeps itself up to date.' : 'There is nothing to download yet. Come back soon.'}</p></header>
${any ? `<div class="gets">${KINDS.map(card).join('')}</div>` : ''}<footer class="foot"><a href="/privacy">Privacy policy</a></footer></main></body></html>`;
}
