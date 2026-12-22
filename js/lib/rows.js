// Which rows of a very long list are drawn: those around what is seen, and a few the keyboard needs. Plain arithmetic, no page.

/** Where every row begins, with one entry more than there are rows: the last one is the height of the whole list. */
export function offsets(rows, heights, guess) {
  const at = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) at[i + 1] = at[i] + (heights.get(rows[i].id) ?? guess);
  return at;
}
/** The row at this height; the first or the last one when it is outside the list. */
export function rowAt(at, y) {
  let from = 0, to = at.length - 2;
  while (from < to) { const mid = (from + to + 1) >> 1; if (at[mid] <= y) from = mid; else to = mid - 1; }
  return Math.max(0, from);
}
/** What to draw between these heights: [[from, to], …] in order, without the row `to` itself. `also` are rows that are drawn wherever they are, with `near` on both sides. */
export function stretches(at, top, bottom, also = [], near = 2) {
  const n = at.length - 1, out = [];
  if (!n) return out;
  const all = [[rowAt(at, top), rowAt(at, bottom) + 1], ...also.filter((i) => i >= 0 && i < n).map((i) => [Math.max(0, i - near), Math.min(n, i + near + 1)])].sort((a, b) => a[0] - b[0]);
  for (const [from, to] of all) { const last = out.at(-1); if (last && from <= last[1]) last[1] = Math.max(last[1], to); else out.push([from, to]); }
  return out;
}
