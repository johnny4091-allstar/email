// A QR code for the second step, made here so that the secret goes to no other website.
// Bytes, error correction M, versions 1 to 10: up to 213 characters.
const BLOCKS = [[10, [16]], [16, [28]], [26, [44]], [18, [32, 32]], [24, [43, 43]], [16, [27, 27, 27, 27]], [18, [31, 31, 31, 31]], [22, [38, 38, 39, 39]], [22, [36, 36, 36, 37, 37]], [26, [43, 43, 43, 43, 44]]];
const MARKS = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EXP = [], LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x << 1 ^ (x & 128 ? 0x11d : 0); }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function correction(data, n) {
  let g = [1];
  for (let i = 0; i < n; i++) g = [...g, 0].map((c, j) => c ^ mul(g[j - 1] || 0, EXP[i]));
  const rest = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rest[i]; if (f) g.forEach((c, j) => { rest[i + j] ^= mul(c, f); }); }
  return rest.slice(data.length);
}
function codewords(bytes, version) {
  const [ec, sizes] = BLOCKS[version - 1], room = sizes.reduce((a, b) => a + b), long = version > 9 ? 16 : 8;
  let bits = `0100${bytes.length.toString(2).padStart(long, '0')}${[...bytes].map((b) => b.toString(2).padStart(8, '0')).join('')}`;
  bits += '0'.repeat(Math.min(4, room * 8 - bits.length));
  bits += '0'.repeat(-bits.length & 7);
  const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  for (let i = 0; data.length < room; i++) data.push(i % 2 ? 17 : 236);
  const blocks = sizes.map((n) => data.splice(0, n)), extra = blocks.map((b) => correction(b, ec)), out = [];
  for (let i = 0; i < Math.max(...sizes); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const b of extra) out.push(b[i]);
  return out;
}
const remainder = (value, by, bits) => { let r = value << bits; for (let i = 31 - Math.clz32(r); i >= bits; i = 31 - Math.clz32(r)) r ^= by << (i - bits); return r; };
const MASKS = [(y, x) => (y + x) % 2, (y) => y % 2, (y, x) => x % 3, (y, x) => (y + x) % 3, (y, x) => ((y >> 1) + Math.floor(x / 3)) % 2, (y, x) => (y * x) % 2 + (y * x) % 3, (y, x) => ((y * x) % 2 + (y * x) % 3) % 2, (y, x) => ((y + x) % 2 + (y * x) % 3) % 2];

/** How hard a pattern is to read: long runs, blocks of one colour, too much of one colour. */
function trouble(grid) {
  const n = grid.length;
  let sum = 0, dark = 0;
  for (let a = 0; a < n; a++) for (const at of [(i) => grid[a][i], (i) => grid[i][a]]) for (let i = 1, run = 1; i <= n; i++) { if (i < n && at(i) === at(i - 1)) { run++; continue; } if (run >= 5) sum += run - 2; run = 1; }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { dark += grid[y][x]; if (y && x && grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) sum += 3; }
  return sum + Math.floor(Math.abs(dark / n / n - 0.5) * 20) * 10;
}

/** -> rows of 0 and 1, or null when the text is too long. */
export function qr(text) {
  const bytes = new TextEncoder().encode(text);
  const version = BLOCKS.findIndex(([, sizes], i) => bytes.length + (i > 8 ? 3 : 2) <= sizes.reduce((a, b) => a + b)) + 1;
  if (!version) return null;
  const n = 17 + 4 * version, grid = Array.from({ length: n }, () => Array(n).fill(0)), fixed = Array.from({ length: n }, () => Array(n).fill(false));
  const set = (y, x, v) => { if (y >= 0 && x >= 0 && y < n && x < n) { grid[y][x] = v ? 1 : 0; fixed[y][x] = true; } };
  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cy, cx] of [[3, 3], [3, n - 4], [n - 4, 3]]) for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const d = Math.max(Math.abs(y), Math.abs(x)); set(cy + y, cx + x, d !== 2 && d !== 4); }
  const marks = MARKS[version - 1], end = marks.length - 1;
  marks.forEach((cy, i) => marks.forEach((cx, j) => {
    if ((!i && !j) || (!i && j === end) || (i === end && !j)) return;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(cy + y, cx + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
  }));
  const format = (mask) => {
    const bits = (mask << 10 | remainder(mask, 0x537, 10)) ^ 0x5412, bit = (i) => bits >> i & 1;
    for (let i = 0; i < 15; i++) {
      set(i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, 8, bit(i));
      set(8, i < 8 ? n - 1 - i : i < 9 ? 7 : 14 - i, bit(i));
    }
    set(n - 8, 8, 1);
  };
  format(0);
  if (version > 6) { const bits = version << 12 | remainder(version, 0x1f25, 12); for (let i = 0; i < 18; i++) { const a = Math.floor(i / 3), b = n - 11 + i % 3; set(a, b, bits >> i & 1); set(b, a, bits >> i & 1); } }

  const stream = codewords(bytes, version).map((b) => b.toString(2).padStart(8, '0')).join('');
  let at = 0;
  for (let x = n - 1, up = true; x > 0; x -= 2, up = !up) {
    if (x === 6) x--;
    for (let i = 0; i < n; i++) for (const c of [x, x - 1]) { const y = up ? n - 1 - i : i; if (!fixed[y][c]) grid[y][c] = Number(stream[at++] || 0); }
  }
  const plain = grid.map((r) => [...r]);
  let best = null;
  MASKS.forEach((mask, m) => {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x]) grid[y][x] = plain[y][x] ^ (mask(y, x) === 0 ? 1 : 0);
    format(m);
    const cost = trouble(grid);
    if (!best || cost < best.cost) best = { cost, rows: grid.map((r) => [...r]) };
  });
  return best.rows;
}
