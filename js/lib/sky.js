// The Aurora theme's backdrop: a night sky with northern lights, painted once onto two canvases behind the app.
// The second canvas holds a brighter set of curtains that fades in while mail is being checked (see .sky.lit).
export const noise = (seed) => {
  // Smooth 1-D value noise, repeatable so the sky looks the same on every visit.
  const at = (i) => { const s = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453; return s - Math.floor(s); };
  return (x) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return at(i) * (1 - u) + at(i + 1) * u; };
};

/** One curtain: bright green lower edge, teal and violet rays above it. edge(x) and rise(x) are in pixels. */
export function curtain(g, w, { seed, edge, rise, power, hues }) {
  const fold = noise(seed), ray = noise(seed + 9), fine = noise(seed + 23), veil = noise(seed + 41);
  g.globalCompositeOperation = 'lighter';
  for (let x = 0; x < w; x += 2) {
    const bend = (fold(x / 90) - 0.5) * 46, y = edge(x) + bend;
    const strands = 0.35 + 0.65 * ray(x / 15) * (0.55 + 0.45 * fine(x / 4.5));
    const a = power(x) * strands * (0.45 + 0.8 * veil(x / 210));
    if (a < 0.01) continue;
    const tall = rise(x) * (0.55 + 0.75 * ray(x / 38 + 50));
    const grad = g.createLinearGradient(0, y + 16, 0, y - tall);
    const c = (rgb, k) => `rgba(${rgb},${Math.min(1, a * k).toFixed(3)})`;
    grad.addColorStop(0, c(hues[0], 0));
    grad.addColorStop(Math.min(0.2, 16 / (tall + 16)), c(hues[0], 1));
    grad.addColorStop(0.36, c(hues[1], 0.62));
    grad.addColorStop(0.68, c(hues[2], 0.36));
    grad.addColorStop(1, c(hues[2], 0));
    g.fillStyle = grad;
    g.fillRect(x, y - tall, 2.6, tall + 16);
  }
  g.globalCompositeOperation = 'source-over';
}

export function ridge(g, w, h, { seed, base, tall, step, color, trees }) {
  const n = noise(seed), m = noise(seed + 5);
  g.fillStyle = color;
  g.beginPath(); g.moveTo(0, h);
  for (let x = 0; x <= w + step; x += step) g.lineTo(x, h - base - tall * n(x / 120) - tall * 0.3 * m(x / 31));
  g.lineTo(w, h); g.fill();
  if (!trees) return;
  for (let x = 0; x < w; x += 7 + 9 * m(x)) { // spruces along the near shore
    const y = h - base - tall * n(x / 120) - tall * 0.3 * m(x / 31) + 3, s = (9 + 15 * n(x * 3.7)) * trees;
    g.beginPath(); g.moveTo(x, y - s);
    for (const [dx, dy] of [[0.17, 0.4], [0.09, 0.4], [0.26, 0.74], [0.14, 0.74], [0.34, 1.1], [-0.34, 1.1], [-0.14, 0.74], [-0.26, 0.74], [-0.09, 0.4], [-0.17, 0.4]]) g.lineTo(x + dx * s, y - s + dy * s);
    g.fill();
  }
}

export function paintSky(still, bright) {
  const w = innerWidth, h = innerHeight;
  for (const c of [still, bright]) { c.width = w; c.height = h; }
  const g = still.getContext('2d'), b = bright.getContext('2d');
  if (!g || !b) return;
  const sky = g.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#0a1030'); sky.addColorStop(0.45, '#0b1b38'); sky.addColorStop(1, '#0d2c40');
  g.fillStyle = sky; g.fillRect(0, 0, w, h);
  const r = noise(3);
  for (let i = 0; i < w * h / 5200; i++) {
    const s = r(i * 5.3 + 2);
    g.fillStyle = `rgba(226,240,255,${(0.12 + 0.6 * s * s).toFixed(2)})`;
    g.beginPath(); g.arc(r(i * 1.7) * w, r(i * 2.9 + 80) * h * 0.86, 0.4 + 0.8 * s * s, 0, 7); g.fill();
  }
  const GREEN = '74,232,164', TEAL = '46,176,196', VIOLET = '138,98,232', PINK = '214,96,196';
  // On a wide window one big curtain falls behind the folder pane; on a phone only the top bar shows the sky, so the lights sit there.
  const phone = w < 640, left = (x) => (phone ? 0 : Math.exp(-((x / (w < 1080 ? 130 : 330)) ** 2))), low = phone ? 38 : 96;
  curtain(g, w, { seed: 2, hues: [GREEN, TEAL, VIOLET], edge: (x) => low + (phone ? 10 : 22) * Math.sin(x / (phone ? 90 : 260)) + h * 0.5 * left(x), rise: (x) => 150 + h * 0.42 * left(x), power: (x) => (phone ? 0.62 : 0.5) - 0.1 * left(x) });
  curtain(g, w, { seed: 7, hues: [TEAL, VIOLET, PINK], edge: (x) => (phone ? 24 : 58) + 18 * Math.cos(x / 190 + 1) + h * 0.24 * left(x), rise: () => 130, power: (x) => 0.34 - 0.08 * left(x) });
  ridge(g, w, h, { seed: 11, base: 64, tall: 74, step: 6, color: '#0c2036' });
  ridge(g, w, h, { seed: 13, base: 26, tall: 56, step: 6, color: '#0a182b' });
  ridge(g, w, h, { seed: 17, base: 6, tall: 26, step: 5, color: '#070f1f', trees: true });
  curtain(b, w, { seed: 19, hues: [GREEN, TEAL, PINK], edge: (x) => (phone ? 40 : 84) + (phone ? 12 : 26) * Math.sin(x / 210 + 2) + h * 0.36 * left(x), rise: (x) => 170 + h * 0.3 * left(x), power: () => 0.62 });
}

/** Paint now and again whenever the window size changes. Returns a function that stops it. */
export function startSky(still, bright) {
  let timer;
  const again = () => { clearTimeout(timer); timer = setTimeout(() => paintSky(still, bright), 120); };
  paintSky(still, bright);
  addEventListener('resize', again);
  return () => removeEventListener('resize', again);
}
