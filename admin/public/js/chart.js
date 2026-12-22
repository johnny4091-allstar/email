// The share of each version over 30 days: one column a day, the newest version at the bottom so its rise is easy to follow.
import { html, number, shortDay, useState } from './ui.js';
import { codeOf } from './words.js';

const pct = (n, all) => (all ? Math.round((n / all) * 100) : 0);
const share = (n, all) => { const p = pct(n, all); return n && !p ? 'under 1%' : `${p}%`; };

/** The four versions used most, newest first; the rest is one group. Made once for all systems, so a version has the same colour everywhere. */
export function groups(days) {
  const sum = new Map();
  for (const d of days) for (const [v, n] of Object.entries(d.versions)) sum.set(v, (sum.get(v) || 0) + n);
  const top = [...sum].filter(([v]) => v !== 'other').sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v]) => v).sort((a, b) => codeOf(b) - codeOf(a));
  const list = top.map((v, i) => ({ v, name: v, tone: `s${i + 1}`, of: (d) => d.versions[v] || 0 }));
  return sum.size > top.length ? [...list, { v: 'other', name: 'Other', tone: 's0', of: (d) => d.all - top.reduce((n, x) => n + (d.versions[x] || 0), 0) }] : list;
}
/** The last whole day, or today when the server is new. */
export const lastDay = (days) => (days.at(-2).all ? { ...days.at(-2), word: 'yesterday' } : { ...days.at(-1), word: 'today' });

export function Share({ days, name, all }) {
  const [at, point] = useState(null), [table, setTable] = useState(false);
  const list = all.filter((g) => days.some(g.of)), now = lastDay(days), shown = days.filter((d) => d.all);
  if (!shown.length) return html`<p class="mute none">No device has asked for updates yet. The first ones show up here on the day they start.</p>`;
  const move = (e) => { const box = e.currentTarget.getBoundingClientRect(); point(Math.max(0, Math.min(29, Math.floor((e.clientX - box.left) / box.width * 30)))); };
  const keys = (e) => { const to = { ArrowLeft: (at ?? 30) - 1, ArrowRight: (at ?? 28) + 1, Home: 0, End: 29, Escape: null }[e.key]; if (to === undefined) return; e.preventDefault(); point(to === null ? null : Math.max(0, Math.min(29, to))); };
  const d = at === null ? null : days[at];
  const read = (x) => (x.all ? list.filter((g) => g.of(x)).map((g) => `${g.name} ${share(g.of(x), x.all)}`).join(', ') : 'no devices');
  return html`<figure class="share">
    <figcaption><h3>Versions in use, last 30 days</h3><button type="button" class="btn quiet" aria-pressed=${String(table)} onClick=${() => setTable(!table)}>${table ? 'Show the chart' : 'Show as a table'}</button></figcaption>
    ${table ? html`<div class="scroll" tabindex="0" role="region" aria-label=${`Versions on ${name} by day`}><table class="days num"><thead><tr><th>Day</th>${list.map((g) => html`<th key=${g.v}>${g.name}</th>`)}<th>Devices</th></tr></thead>
      <tbody>${[...shown].reverse().map((x) => html`<tr key=${x.day}><th scope="row">${shortDay(x.day)}</th>${list.map((g) => html`<td key=${g.v}>${share(g.of(x), x.all)}</td>`)}<td>${number(x.all)}</td></tr>`)}</tbody></table></div>`
    : html`<div class="plot"><div class="scale num" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      <div class="cols" tabindex="0" role="img" aria-label=${`Share of versions on ${name}. ${d ? `${shortDay(d.day)}: ${read(d)}` : `${now.word === 'today' ? 'Today' : 'Yesterday'}: ${read(now)}`}. Arrow keys go from day to day.`} onPointerMove=${move} onPointerDown=${move} onPointerLeave=${() => point(null)} onKeyDown=${keys} onBlur=${() => point(null)}>
        ${days.map((x, i) => html`<div key=${x.day} class=${i === at ? 'col at' : 'col'}>${x.all > 0 && list.filter((g) => g.of(x)).map((g) => html`<i key=${g.v} class=${g.tone} style=${{ flexGrow: g.of(x) }}></i>`)}</div>`)}</div>
      <div class="dates num" aria-hidden="true"><span>${shortDay(days[0].day)}</span><span>${shortDay(days[14].day)}</span><span>Today</span></div>
      ${d && html`<div class=${at > 14 ? 'tip left' : 'tip'} style=${{ '--at': at }} aria-hidden="true"><b>${shortDay(d.day)}</b>${d.all ? html`${list.filter((g) => g.of(d)).map((g) => html`<p key=${g.v}><i class=${g.tone}></i><strong class="num">${share(g.of(d), d.all)}</strong> ${g.name}</p>`)}<small>${number(d.all)} devices</small>` : html`<small>No devices</small>`}</div>`}</div>`}
    <ul class="legend">${list.map((g) => html`<li key=${g.v}><i class=${g.tone}></i><span>${g.name}</span><span class="num mute">${number(g.of(now))} ${g.of(now) === 1 ? 'device' : 'devices'}</span><b class="num">${share(g.of(now), now.all)}</b></li>`)}</ul>
  </figure>`;
}
