// "Update available": tells the person about a new version, and brings it with one press (docs/UPDATES.md).
import { html, Btn, DialogHead, Icon, layersOpen, openDialog, useEffect, useRef, useState } from '../lib/ui.js';
import { state, ui, useApp } from '../store.js';
import { platform } from '../backend.js';
import { ask } from '../live.js';
import { splashOn } from '../lib/splash.js';
import { offerNow, offerWords } from '../updates.js';

const KEPT = 'aerogram-update-later';
const later = () => { try { return JSON.parse(localStorage.getItem(KEPT)); } catch { return null; } };
let open = false;

function Offer({ close }) {
  const u = useApp().ui.update, [wants, want] = useState(false), before = useRef(u?.state), there = !!u?.version, w = there && offerWords(u, { android: platform === 'android', wants });
  useEffect(() => {
    const was = before.current;
    before.current = u?.state;
    if (!there) return close(true);
    // One press is enough: what had to be loaded first is installed as soon as it is there.
    if (wants && u.state === 'ready' && was !== 'ready') { want(false); if (was !== 'installing') ask('installUpdate'); }
    if (wants && u.state === 'failed') want(false);
    return undefined;
  }, [u?.state, there]);
  if (!there) return null;
  const go = () => { if (u.how !== 'self') { ask('installUpdate'); return close(true); } if (u.state !== 'ready') want(true); ask('installUpdate'); return undefined; };
  return html`<${DialogHead} title="Update available" onClose=${() => close()} />
    <div class="dbody upd"><p><${Icon} n="download" size=${22} /><b>Aerogram ${u.version}</b></p><p role="status">${w.text}</p>
      ${w.part != null && html`<progress max="100" value=${w.part} aria-label="Loaded"></progress>`}
      ${u.notes && !w.busy && html`<div><h3>What is new</h3><p class="pre">${u.notes}</p></div>`}</div>
    <footer class="dfoot">${w.busy ? html`<${Btn} onClick=${() => close()}>Hide<//>` : html`<${Btn} onClick=${() => close()}>Later<//><${Btn} kind="solid" data-autofocus onClick=${go}>${w.button}<//>`}</footer>`;
}
export function openUpdate() {
  if (open || !ui.update?.version) return;
  open = true;
  const { version } = ui.update;
  openDialog((close) => html`<${Offer} close=${close} />`, { label: 'Update available', width: 440, onClose: (done) => {
    open = false;
    if (done !== true) try { localStorage.setItem(KEPT, JSON.stringify({ version, at: Date.now() })); } catch { /* then it is said again at the next start */ }
  } });
}
/** Called whenever something changed. Never in the middle of writing or of another question. */
export function offerUpdate() {
  const free = !open && !splashOn() && !layersOpen() && !ui.composers.length && !ui.drawer && state.accounts.length > 0 && document.visibilityState === 'visible';
  if (free && offerNow(ui.update, later())) openUpdate();
}
