// Who did what, when.
import { get, useLoad } from '../api.js';
import { html, Btn, Choice, Head, toast, useState, Waiting } from '../ui.js';
import { ByDay } from './release.js';

export function Activity() {
  const [kind, show] = useState('all');
  return html`<${Head} title="Activity" /><div class="filter"><${Choice} name="kind" label="What to show" value=${kind} onChange=${show} options=${[{ v: 'all', label: 'Everything' }, { v: 'releases', label: 'Releases' }, { v: 'people', label: 'People, settings' }]} /></div><${List} key=${kind} kind=${kind} />`;
}
function List({ kind }) {
  const path = `/activity?kind=${kind}`, load = useLoad(path), [older, add] = useState([]), [more, setMore] = useState(true);
  if (!load.data) return html`<${Waiting} load=${load} />`;
  const entries = [...load.data.entries, ...older];
  const next = async () => { try { const r = await get(`${path}&before=${entries.at(-1).id}`); add([...older, ...r.entries]); setMore(r.more); } catch (e) { toast(e.message); } };
  return html`<div class="pad log"><${ByDay} entries=${entries} />${!entries.length && html`<p class="mute">Nothing of this kind yet.</p>`}${load.data.more && more && html`<${Btn} onClick=${next}>Show older<//>`}</div>`;
}
