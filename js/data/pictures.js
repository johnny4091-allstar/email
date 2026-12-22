// Pictures used by the sample mail, drawn as SVG so the preview needs no image files.
// pictureUrl('cabin-hero') returns a data: address, or null for an unknown key.

// --- drawing helpers ------------------------------------------------------------------------------
const r = (n) => Math.round(n * 10) / 10;
const rng = (seed) => { let s = seed; return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; };
const pts = (list) => list.map(([x, y]) => `${r(x)} ${r(y)}`).join('L');
const poly = (list) => `M${pts(list)}Z`;
/** A soft curve through the points. */
const curve = (list, closed = false) => {
  const n = list.length, p = (i) => (closed ? list[(i + n) % n] : list[Math.max(0, Math.min(n - 1, i))]);
  let d = `M${pts([list[0]])}`;
  for (let i = 0; i < (closed ? n : n - 1); i += 1) {
    const [a, b, c, e] = [p(i - 1), p(i), p(i + 1), p(i + 2)];
    d += `C${r(b[0] + (c[0] - a[0]) / 6)} ${r(b[1] + (c[1] - a[1]) / 6)} ${r(c[0] - (e[0] - b[0]) / 6)} ${r(c[1] - (e[1] - b[1]) / 6)} ${r(c[0])} ${r(c[1])}`;
  }
  return closed ? `${d}Z` : d;
};
/** Break a coarse line into a natural ridge. */
const rough = (list, amount, seed, times = 4) => {
  const rand = rng(seed);
  let out = list, k = amount;
  for (let t = 0; t < times; t += 1) {
    const next = [out[0]];
    for (let i = 1; i < out.length; i += 1) {
      const [a, b] = [out[i - 1], out[i]], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      next.push([(a[0] + b[0]) / 2 + (rand() - 0.5) * len * k * 0.5, (a[1] + b[1]) / 2 + (rand() - 0.5) * len * k], b);
    }
    out = next; k *= 0.8;
  }
  return out;
};
const path = (d, fill, more = '') => `<path d="${d}" fill="${fill}" ${more}/>`;
const line = (d, stroke, width, more = '') => `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" ${more}/>`;
const rect = (x, y, w, h, fill, more = '') => `<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" fill="${fill}" ${more}/>`;
const oval = (x, y, rx, ry, fill, more = '') => `<ellipse cx="${r(x)}" cy="${r(y)}" rx="${r(rx)}" ry="${r(ry)}" fill="${fill}" ${more}/>`;
const fade = (id, a, b, more = 'x1="0" y1="0" x2="0" y2="1"') => `<linearGradient id="${id}" ${more}><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
const glow = (id, color, strength = 1) => `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${strength}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;
const drawing = (w, h, defs, body) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>${defs}</defs>${body}</svg>`;
/** The sides of a mountain that face away from the light: from each peak down to the foot. Use a fill that fades out downwards. */
const shaded = (ridge, base, fill, seed, lean = 0.3) => {
  const rand = rng(seed);
  let out = '';
  for (let i = 1; i < ridge.length - 1; i += 1) {
    const [x, y] = ridge[i];
    if (ridge.some((p) => Math.abs(p[0] - x) < 44 && p[1] < y)) continue;
    let j = i;
    while (j < ridge.length - 1 && ridge[j + 1][1] >= ridge[j][1] - 5 && ridge[j][0] - x < 190) j += 1;
    if (ridge[j][0] - x < 14) continue;
    const spine = [], h = base - y;
    let sx = x;
    for (let k = 1; k <= 8; k += 1) { sx += (h / 8) * lean * (rand() * 2.6 - 0.75); spine.push([sx, y + (h * k) / 8]); }
    out += path(poly([...ridge.slice(i, j + 1), [Math.max(ridge[j][0] + h * 0.35, sx + 20), base], ...spine.reverse()]), fill);
  }
  return out;
};
const pine = (x, y, h, fill, seed) => {
  const rand = rng(seed), left = [], right = [], n = 6;
  for (let i = 0; i <= n; i += 1) {
    const t = i / n, w = h * 0.2 * (0.12 + t) * (0.85 + rand() * 0.3), yy = y - h + h * 0.92 * t;
    left.unshift([x - w * 0.55, yy - h * 0.03], [x - w, yy + h * 0.03]);
    right.push([x + w * (0.9 + rand() * 0.2), yy + h * 0.03], [x + w * 0.55, yy - h * 0.03]);
  }
  return path(poly([[x, y - h * 1.04], ...right, [x + h * 0.02, y - h * 0.06], [x + h * 0.02, y], [x - h * 0.02, y], [x - h * 0.02, y - h * 0.06], ...left]), fill);
};

// --- the Fjord cabin, seen from the water in the evening ----------------------------------------------
function cabinHero() {
  const W = 1200, H = 640, EYE = 352, SHORE = 507;
  // A real two-point perspective, so walls, windows, deck and roof agree with each other.
  // u runs along the front (0 to 16.2 m), v into the picture (0 to 6 m), h is the height over the floor.
  const P = (u, v, h) => { const s = 1 / (1 + (0.17 * u) / 16.2 + (0.13 * v) / 6); return [512 + ((3560 * 0.17 * u) / 16.2 - (930 * 0.13 * v) / 6) * s, EYE + (404 - 34.5 * h - EYE) * s]; };
  const wall = (u1, u2, h1, h2, v = 0) => poly([P(u1, v, h1), P(u2, v, h1), P(u2, v, h2), P(u1, v, h2)]);
  const side = (v1, v2, h1, h2) => poly([P(0, v1, h1), P(0, v2, h1), P(0, v2, h2), P(0, v1, h2)]);

  const far = rough([[-20, 262], [60, 226], [130, 250], [205, 186], [262, 214], [330, 172], [392, 226], [470, 250], [560, 214], [660, 262], [800, 300]], 0.2, 11);
  const mid = rough([[-20, 196], [46, 172], [110, 214], [168, 236], [214, 262], [262, 300], [318, 330], [352, 352]], 0.22, 23);
  const midRight = rough([[392, 352], [470, 316], [540, 268], [610, 246], [676, 190], [742, 208], [806, 148], [876, 170], [960, 104], [1040, 128], [1120, 70], [1186, 128], [1230, 118]], 0.2, 37);
  const closed = (ridge, base) => poly([...ridge, [ridge.at(-1)[0], base], [ridge[0][0], base]]);
  const hill = rough([[560, 420], [660, 366], [760, 318], [860, 284], [960, 232], [1060, 214], [1220, 150]], 0.1, 51);

  const rand = rng(77);
  let pines = '';
  for (let i = 0; i < 34; i += 1) { const x = 700 + i * 15.4 + rand() * 10, y = 352 - (x - 700) * 0.2 + rand() * 24; pines += pine(x, y, 34 + rand() * 24, '#1d3145', 100 + i); }
  let nearPines = '';
  [[1062, 398, 120], [1096, 404, 150], [1132, 408, 118], [1160, 412, 168], [1192, 414, 140], [1036, 396, 82]].forEach(([x, y, h], i) => { nearPines += pine(x, y, h, i % 2 ? '#0f1b2a' : '#142334', 300 + i); });

  // cabin
  let boards = '';
  for (let u = 0.12; u < 16.2; u += 0.24) boards += `M${pts([P(u, 0, 0), P(u, 0, 2.72)])}`;
  let endBoards = '';
  for (let v = 0.2; v < 6; v += 0.24) endBoards += `M${pts([P(0, v, 0), P(0, v, 2.75 + (1 - Math.abs(v - 3) / 3) * 1.15)])}`;
  let seams = '';
  for (let u = 0.3; u < 16.6; u += 0.62) seams += `M${pts([P(u - 0.2, -0.55, 2.62), P(u - 0.2, 3, 3.98)])}`;
  const pane = 1.86, front = 3.5;
  let panes = '', frames = '';
  for (let i = 0; i < 5; i += 1) {
    const u = front + i * pane;
    panes += path(wall(u + 0.05, u + pane - 0.05, 0.04, 2.36), 'url(#room)');
    frames += line(wall(u + 0.03, u + pane - 0.03, 0.03, 2.38), '#17141a', 2.6);
  }
  const at = (u, h) => P(u, 0.02, h);
  const inside = `<clipPath id="glass"><path d="${wall(front, front + 5 * pane, 0.04, 2.36)}"/></clipPath><g clip-path="url(#glass)">
    ${path(poly([at(front, 0), at(front + 9.3, 0), at(front + 9.3, 0.3), at(front, 0.3)]), '#a8622d', 'opacity=".55"')}
    ${path(poly([at(front + 0.3, 0.3), at(front + 2.6, 0.3), at(front + 2.6, 2.1), at(front + 0.3, 2.1)]), '#b56a2c', 'opacity=".42"')}
    ${[0.62, 1.02, 1.42, 1.8].map((h) => line(`M${pts([at(front + 0.4, h), at(front + 2.5, h)])}`, '#7c4218', 1.6, 'opacity=".75"')).join('')}
    ${Array.from({ length: 34 }, (_, i) => { const u = front + 0.45 + (i % 12) * 0.17, h = [0.62, 1.02, 1.42][Math.floor(i / 12)]; return path(wall(u, u + 0.09, h, h + 0.16 + rand() * 0.13), ['#7a3b1c', '#8f5a2b', '#5d3a2c', '#a5432b'][i % 4], 'opacity=".8"'); }).join('')}
    ${line(`M${pts([at(front + 5.15, 2.36), at(front + 5.15, 1.74)])}`, '#5a3216', 1.2)}${path(poly([at(front + 4.86, 1.52), at(front + 5.44, 1.52), at(front + 5.26, 1.76), at(front + 5.04, 1.76)]), '#5a2f14')}
    ${path(wall(front + 3.9, front + 6.5, 0.7, 0.78), '#6b3514')}${[4.05, 6.35].map((u) => line(`M${pts([at(front + u, 0.7), at(front + u, 0.04)])}`, '#6b3514', 2.4)).join('')}
    ${[4.5, 5.7].map((u) => path(poly([at(front + u, 0.04), at(front + u + 0.44, 0.04), at(front + u + 0.44, 0.44), at(front + u + 0.4, 0.95), at(front + u + 0.04, 0.95), at(front + u, 0.44)]), '#7c431c', 'opacity=".8"')).join('')}
    ${path(curve([at(front + 6.78, 0.05), at(front + 6.76, 0.8), at(front + 6.71, 1.28), at(front + 6.83, 1.42), at(front + 6.95, 1.46), at(front + 7.07, 1.42), at(front + 7.21, 1.28), at(front + 7.17, 0.8), at(front + 7.13, 0.05)], true), '#3d2013')}${oval(...at(front + 6.95, 1.62), 3.6, 4.4, '#3d2013')}
    ${path(wall(front + 8.35, front + 8.95, 0.05, 0.75), '#2f1c16')}${line(`M${pts([at(front + 8.65, 0.75), at(front + 8.65, 2.4)])}`, '#2f1c16', 3)}${path(wall(front + 8.45, front + 8.85, 0.2, 0.55), '#ff9d3c')}
  </g>`;
  const deckEdge = poly([P(1.2, -2, 0), P(14.2, -2, 0), P(14.2, -2, -0.2), P(1.2, -2, -0.2)]);
  let deckBoards = '', posts = '';
  for (let v = -1.7; v < 0; v += 0.3) deckBoards += `M${pts([P(1.2, v, 0), P(14.2, v, 0)])}`;
  for (let u = 1.6; u < 14.3; u += 2.1) posts += line(`M${pts([P(u, -1.9, -0.2), P(u, -1.9, -1.5)])}`, '#231d22', 3.6);
  const tread = (i) => [-2.1 - i * 0.27, -0.12 - i * 0.24];
  const steps = `${[10.75, 12.05].map((u) => line(`M${pts([P(u, -2, -0.1), P(u, ...tread(6))])}`, '#2b2228', 3)).join('')}${Array.from({ length: 6 }, (_, i) => { const [v, h] = tread(i); return path(poly([P(10.65, v + 0.2, h), P(12.15, v + 0.2, h), P(12.15, v, h), P(10.65, v, h)]), '#8a6a5c') + path(poly([P(10.65, v, h), P(12.15, v, h), P(12.15, v, h - 0.08), P(10.65, v, h - 0.08)]), '#43333a'); }).join('')}`;

  const cabin = `
    ${path(poly([P(0, 0, 0), P(0, 6, 0), P(0, 6, 2.75), P(0, 3, 4), P(0, 0, 2.75)]), 'url(#end)')}${line(endBoards, '#191820', 0.9, 'opacity=".5"')}
    ${path(side(2.2, 3.7, 0.95, 2.15), 'url(#dim)')}${line(side(2.2, 3.7, 0.95, 2.15), '#17141a', 2)}
    ${path(wall(0, 16.2, 0, 2.75), '#2b2429')}${line(boards, '#161218', 0.9, 'opacity=".55"')}
    ${panes}${inside}${frames}
    ${path(wall(13.35, 15.25, 0.45, 2.05), 'url(#dim)')}${line(wall(13.35, 15.25, 0.45, 2.05), '#17141a', 2.4)}${line(`M${pts([P(14.3, 0, 0.45), P(14.3, 0, 2.05)])}`, '#17141a', 1.6)}
    ${path(wall(1.5, 2.5, 0, 2.15), '#5a3524')}${line(wall(1.5, 2.5, 0, 2.15), '#17141a', 1.6)}${path(wall(1.72, 2.02, 0.9, 1.9), '#ffcf86')}${oval(...P(2.86, 0, 1.92), 3, 4, '#ffe2ab')}${oval(...P(2.86, 0, 1.92), 34, 30, 'url(#lamp)', 'opacity=".55"')}
    ${path(poly([P(-0.35, -0.6, 2.6), P(16.55, -0.6, 2.6), P(16.55, 3, 4), P(-0.35, 3, 4)]), 'url(#roof)')}${line(seams, '#2a344a', 1.1, 'opacity=".55"')}
    ${path(poly([P(-0.35, -0.6, 2.6), P(16.55, -0.6, 2.6), P(16.55, -0.6, 2.46), P(-0.35, -0.6, 2.46)]), '#15131a')}
    ${path(poly([P(-0.35, -0.6, 2.6), P(-0.35, 3, 4), P(-0.35, 6.6, 2.6), P(-0.35, 6.6, 2.44), P(-0.35, 3, 3.84), P(-0.35, -0.6, 2.44)]), '#1c1a24')}
    ${line(`M${pts([P(-0.35, 3, 4.01), P(16.55, 3, 4.01)])}`, '#a9b3cf', 1.6, 'opacity=".8"')}
    ${path(poly([P(11.7, 2.4, 3.6), P(12.15, 2.4, 3.6), P(12.15, 2.4, 5), P(11.7, 2.4, 5)]), '#1d1b24')}${path(poly([P(11.6, 2.4, 5), P(12.25, 2.4, 5), P(12.25, 2.4, 5.12), P(11.6, 2.4, 5.12)]), '#3a3c4c')}
    ${path(poly([P(1.2, -2, 0), P(14.2, -2, 0), P(14.2, 0, 0), P(1.2, 0, 0)]), '#6d4f45')}${path(poly([P(front, -2, 0), P(front + 9.3, -2, 0), P(front + 9.3, 0, 0), P(front, 0, 0)]), '#e2a262', 'opacity=".75"')}${line(deckBoards, '#3b2a2a', 0.6, 'opacity=".5"')}
    ${posts}${path(deckEdge, '#3a2b2b')}${path(poly([P(front, -2, 0), P(front + 9.3, -2, 0), P(front + 9.3, -2, -0.05), P(front, -2, -0.05)]), '#f0b77a', 'opacity=".8"')}
    ${[2, 3.6].map((u) => `${line(`M${pts([P(u, -1.7, 0), P(u, -1.7, 0.42)])}`, '#241c20', 2)}`).join('')}${path(poly([P(1.8, -1.7, 0.42), P(3.8, -1.7, 0.42), P(3.8, -1.7, 0.52), P(1.8, -1.7, 0.52)]), '#8b654e')}`;

  // rock: ledges stepping down to the water, tops catching the sky, fronts in shade
  const ledge = (x1, x2, y, d, foot, seed, tone = 0) => {
    const back = rough([[x1 + d * 2.2, y], [(x1 + x2) / 2, y - 3], [x2 - d * 1.2, y + 1]], 0.05, seed, 4), lip = rough([[x1, y + d * 0.8], [x1 + (x2 - x1) * 0.35, y + d * 1.25], [x1 + (x2 - x1) * 0.7, y + d], [x2, y + d * 0.7]], 0.07, seed + 1, 4);
    const low = rough([[x2 + 14, foot], [(x1 + x2) / 2, foot + 2], [x1 - 16, foot]], 0.02, seed + 2, 3), rand = rng(seed + 3);
    let cracks = '';
    for (let i = 0; i < (x2 - x1) / 58; i += 1) { const [cx, cy] = lip[4 + Math.floor(rand() * (lip.length - 8))], h = (foot - cy) * (0.45 + rand() * 0.5); cracks += `M${pts([[cx, cy], [cx + 3 - rand() * 9, cy + h * 0.4], [cx + 6 - rand() * 14, cy + h]])}`; }
    return `${path(poly([...lip, ...low]), `url(#front${tone})`)}${line(cracks, '#25263a', 1.3, 'opacity=".5"')}${path(poly([...back, ...[...lip].reverse()]), `url(#top${tone})`)}`;
  };
  const tuft = (x, y, s, k) => Array.from({ length: 7 }, (_, i) => line(`M${x} ${y}q${r((i - 3) * 1.4)} ${-s} ${r((i - 3) * 3.2 + (k % 3))} ${r(-s * 1.7 - (i % 3) * 2)}`, i % 2 ? '#5b5a50' : '#7f765b', 1.2)).join('');
  const rock = `
    ${path(`M${pts(rough([[262, 506], [300, 482], [340, 462], [372, 428], [408, 408], [470, 404], [620, 404], [900, 400], [1060, 396], [1220, 388]].map(([x, y]) => (x === 408 ? [396, 399] : [x, y])), 0.05, 401, 4))}L1220 506Z`, 'url(#rockA)')}
    ${ledge(392, 620, 410, 9, 470, 411)}${ledge(840, 1220, 406, 9, 470, 421, 1)}${ledge(336, 560, 440, 11, 500, 431, 1)}${ledge(600, 900, 432, 12, 498, 441)}
    ${path(poly([P(1, -1.9, -0.75), P(14.4, -1.9, -0.75), P(14.6, -1.2, -1.25), P(0.8, -1.2, -1.25)]), '#1d1c2c', 'opacity=".45" filter="url(#soft)"')}
    ${ledge(1000, 1220, 436, 12, 500, 451)}${ledge(286, 400, 486, 7, 507, 455, 1)}${ledge(300, 470, 468, 9, 506, 461)}${ledge(470, 720, 466, 12, 507, 471, 1)}${ledge(740, 1010, 464, 13, 506, 481)}${ledge(980, 1220, 472, 9, 507, 491, 1)}
    ${path(poly([P(front - 0.2, -2.6, -1.7), P(front + 9.4, -2.6, -1.6), P(front + 9.8, -4, -2.1), P(front - 0.8, -4, -2.2)]), '#ffb469', 'opacity=".3" filter="url(#soft)"')}
    ${[[424, 420, 8], [414, 422, 7], [574, 448, 8], [584, 450, 7], [884, 444, 9], [896, 446, 7], [1066, 446, 10], [1078, 448, 8], [1180, 446, 10], [352, 450, 7], [730, 476, 8]].map(([x, y, s], i) => tuft(x, y, s, i)).join('')}`;

  const jetty = `
    ${[322, 292, 262, 232, 202].map((x, i) => line(`M${x} ${478 + i}V${506 + i}`, '#29242f', 4)).join('')}
    ${path('M192 477L322 470L334 475L194 484Z', '#7d6b73')}${path('M194 484L334 475V479.500L194 489Z', '#3a313b')}${line('M214 476L217 482.500M236 475L240 481M258 473.500L262 479.500M280 472.500L285 478M302 471.500L308 476.500', '#4d4049', 1)}
    ${path('M74 484C108 478 150 477 182 485C150 494 106 494 74 484Z', '#4a2530')}${line('M104 480.500L106 490M132 479L134 491M158 480.500L159 489.500', '#c9a08a', 3.4)}
    ${path('M74 484C106 494 150 494 182 485C182 495 178 502 172 508C146 512 112 511 98 506C86 501 78 492 74 484Z', 'url(#hull)')}${line('M74 484C106 494 150 494 182 485', '#f3ddd0', 2.2)}${line('M180 487Q190 492 198 485', '#d9cfd2', 1.1)}`;

  const land = `${pines}${nearPines}`;
  const defs = `
    ${fade('sky', '#0d1840', '#3f7f8f')}${fade('water', '#3f7c8a', '#0d1d3b')}${fade('far', '#3f5c86', '#5b93a0')}${fade('mid', '#283d64', '#41708a')}${fade('midR', '#21345a', '#386080')}${fade('hill', '#15243a', '#1f3548')}
    ${fade('roof', '#4e7288', '#2b4058', 'x1="0" y1="0" x2="1" y2="0"')}${fade('end', '#4a434f', '#332d38', 'x1="0" y1="0" x2="1" y2="0"')}${fade('room', '#ffd488', '#f09a45')}${fade('dim', '#f3b566', '#c97a3c')}
    ${[['farS', '#2c426e', 172, 330], ['midS', '#18294c', 172, 340], ['midRS', '#152547', 70, 340]].map(([id, c, a, b]) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="${a}" x2="0" y2="${b}"><stop offset="0" stop-color="${c}" stop-opacity=".7"/><stop offset="1" stop-color="${c}" stop-opacity=".04"/></linearGradient>`).join('')}
    ${fade('rockA', '#435a70', '#1b293b')}${fade('front0', '#3b4f65', '#182536')}${fade('front1', '#34475d', '#152131')}${fade('top0', '#56758a', '#6d99a2', 'x1="1" y1="0" x2="0" y2="0"')}${fade('top1', '#4c687e', '#628c98', 'x1="1" y1="0" x2="0" y2="0"')}${fade('hull', '#d24a40', '#8c2a35')}
    ${glow('sun', '#6fe6bd', 0.5)}<linearGradient id="lightA" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#5cf0a8" stop-opacity="0"/><stop offset=".09" stop-color="#6bf5b0"/><stop offset=".4" stop-color="#37bcc4" stop-opacity=".6"/><stop offset=".72" stop-color="#8a66e6" stop-opacity=".34"/><stop offset="1" stop-color="#8a66e6" stop-opacity="0"/></linearGradient><linearGradient id="lightB" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#37bcc4" stop-opacity="0"/><stop offset=".1" stop-color="#46d8c0"/><stop offset=".45" stop-color="#8a66e6" stop-opacity=".6"/><stop offset="1" stop-color="#d860c4" stop-opacity="0"/></linearGradient><filter id="veil" x="-2%" y="-5%" width="104%" height="110%"><feGaussianBlur stdDeviation="3.200 5"/></filter>${glow('lamp', '#ffc470', 0.8)}
    <filter id="soft" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="7"/></filter><filter id="haze" x="-10%" y="-80%" width="120%" height="260%"><feGaussianBlur stdDeviation="14"/></filter>
    <filter id="ripple" x="0" y="0" width="100%" height="100%" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse"><feTurbulence type="fractalNoise" baseFrequency=".006 .11" numOctaves="2" seed="4"/><feDisplacementMap in="SourceGraphic" scale="22" xChannelSelector="R" yChannelSelector="G"/></filter>
    <linearGradient id="mask" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity=".25"/></linearGradient><mask id="fadeOut"><rect y="340" width="1200" height="300" fill="url(#mask)"/></mask>
    <clipPath id="lake"><rect y="${EYE}" width="1200" height="${H - EYE}"/></clipPath>`;

  const scenery = `
    ${path(closed(far, 352), 'url(#far)')}${shaded(far, 352, 'url(#farS)', 5)}
    ${path(closed(mid, 354), 'url(#mid)')}${shaded(mid, 354, 'url(#midS)', 9)}
    ${path(closed(midRight, 354), 'url(#midR)')}${shaded(midRight, 354, 'url(#midRS)', 15)}
    ${rect(-10, 322, 800, 34, '#8fe6cf', 'opacity=".34" filter="url(#haze)"')}
    ${path(poly([...hill, [1220, 520], [560, 520]]), 'url(#hill)')}`;
  // Northern lights: narrow rays hanging from a winding lower edge, brighter and dimmer in turn.
  const curtainOf = (fill, edge, tall, from, to, seed, power) => {
    const dice = rng(seed);
    let out = '', glowing = 0.6, height = tall;
    for (let x = from; x < to; x += 7) {
      glowing += (dice() - 0.5) * 0.5; glowing = Math.max(0.22, Math.min(1, glowing));
      height += (dice() - 0.5) * tall * 0.3; height = Math.max(tall * 0.6, Math.min(tall * 1.3, height));
      const y = edge(x), ends = Math.min(1, (x - from) / 160, (to - x) / 160);
      out += rect(r(x), r(y - height), 8.5, r(height), `url(#${fill})`, `opacity="${r(glowing * ends * power * 10) / 10}"`);
    }
    return `<g filter="url(#veil)">${out}</g>`;
  };
  const lights = `${curtainOf('lightB', (x) => 150 + 34 * Math.sin(x / 150 + 0.6) - x * 0.05, 210, 240, 1230, 61, 0.75)}${curtainOf('lightA', (x) => 236 + 40 * Math.sin(x / 170) - x * 0.09, 260, -30, 900, 43, 1)}`;
  const starDice = rng(91);
  let stars = '';
  for (let i = 0; i < 90; i += 1) { const q = starDice(); stars += oval(r(starDice() * 1200), r(starDice() * 230), r(0.6 + q), r(0.6 + q), '#e6f4ff', `opacity="${r(0.25 + q * 0.6)}"`); }
  const near = `${land}${rock}`;
  let glints = '';
  for (let i = 0; i < 46; i += 1) { const y = EYE + 6 + (i / 46) ** 1.5 * 270, w = 20 + rand() * 130 * (0.3 + (y - EYE) / 260), x = rand() * 1200; if (y < SHORE + 14 && x + w > 300) continue; glints += rect(x, y, w, 0.8 + (y - EYE) / 190, rand() > 0.45 ? '#8fe8cf' : '#132647', `rx="1" opacity="${r(0.16 + rand() * 0.2)}"`); }
  let streaks = '';
  for (let i = 0; i < 30; i += 1) { const y = 512 + i * 4.1, spread = 26 + i * 3.6, x = [600, 660, 716, 772, 826][i % 5] + (rand() - 0.5) * 18; streaks += rect(x - spread / 2, y, spread * (0.6 + rand() * 0.6), 2.1, '#ffce87', `rx="1" opacity="${r(0.62 - i * 0.017)}"`); }

  return drawing(W, H, defs, `
    ${rect(0, 0, W, 360, 'url(#sky)')}${oval(300, 330, 470, 190, 'url(#sun)')}
    ${stars}${lights}
    ${scenery}
    ${rect(0, EYE, W, H - EYE, 'url(#water)')}
    <g clip-path="url(#lake)"><g filter="url(#ripple)"><g mask="url(#fadeOut)" opacity=".6"><g transform="matrix(1 0 0 -1 0 ${EYE * 2})">${lights}${scenery}</g></g>
      <g transform="matrix(1 0 0 -.72 0 ${SHORE * 1.72})" opacity=".82">${near}${jetty}${cabin}</g></g>
      ${rect(0, 560, W, 90, '#0c1a35', 'opacity=".35" filter="url(#haze)"')}${streaks}${glints}</g>
    ${line('M0 352H420', '#a6ecd8', 1.4, 'opacity=".7"')}
    ${path('M0 353C40 346 96 349 150 346S250 351 300 353Z', '#1d3350')}${rect(112, 341, 9, 6, '#16273f')}${path('M110 341L116.500 336L123 341Z', '#101d31')}${rect(114, 343, 2.4, 2.4, '#ffd894')}${rect(118, 343, 2, 2.4, '#ffd894')}
    ${near}${jetty}${cabin}${steps}
    ${line('M266 507Q420 503 560 508T860 507T1200 508', '#8fc3c4', 1.4, 'opacity=".55"')}
    ${oval(...P(8, -1, 1), 320, 96, 'url(#lamp)', 'opacity=".2"')}
    ${path(curve([P(11.9, 2.4, 5.2), [872, 214], [884, 196], [874, 176], [890, 150], [884, 176], [896, 198], [884, 216]], true), '#cfe8ea', 'opacity=".2"')}`);
}


// --- drawings of the cabin --------------------------------------------------------------------------
const FONT = 'font-family="Helvetica Neue, Helvetica, Arial, sans-serif"';
const words = (x, y, t, size, fill, more = '') => `<text x="${r(x)}" y="${r(y)}" font-size="${size}" fill="${fill}" ${FONT} ${more}>${t}</text>`;

function cabinElevations() {
  const W = 1400, H = 976, INK = '#262a33', DIM = '#2f55a8', S = 43;
  const seg = (x1, y1, x2, y2, w = 1.4, c = INK, more = '') => line(`M${r(x1)} ${r(y1)}L${r(x2)} ${r(y2)}`, c, w, more);
  const box = (x, y, w, h, fill = '#fff', lw = 1.6) => rect(x, y, w, h, fill, `stroke="${INK}" stroke-width="${lw}"`);
  const dims = (x0, y, stops, labels) => {
    let out = seg(x0 + stops[0] * S, y, x0 + stops.at(-1) * S, y, 1, DIM);
    stops.forEach((m, i) => {
      const x = x0 + m * S;
      out += seg(x, y - 16, x, y + 7, 1, DIM) + seg(x - 5, y + 5, x + 5, y - 5, 1.8, DIM);
      if (i) { const mid = x0 + ((m + stops[i - 1]) / 2) * S; if (labels[i - 1]) out += words(mid, y - 8, labels[i - 1], 15, DIM, 'text-anchor="middle"'); }
    });
    return out;
  };
  const level = (x, y, t) => `${path(`M${r(x)} ${r(y)}l-7 -11h14z`, '#fff', `stroke="${DIM}" stroke-width="1.2"`)}${seg(x - 60, y, x + 16, y, 1, DIM)}${words(x + 14, y - 5, t, 14, DIM)}`;
  const timber = (x, y, w, h, step = 6.4) => { let d = ''; for (let i = step; i < w; i += step) d += `M${r(x + i)} ${r(y)}v${r(h)}`; return rect(x, y, w, h, '#f3f1ee', `stroke="${INK}" stroke-width="1.8"`) + line(d, '#9b9690', 0.8); };
  const glass = (x, y, w, h) => box(x, y, w, h, '#e3edf4', 2) + line(`M${r(x + w * 0.18)} ${r(y + h * 0.46)}L${r(x + w * 0.44)} ${r(y + h * 0.14)}M${r(x + w * 0.2)} ${r(y + h * 0.62)}L${r(x + w * 0.6)} ${r(y + h * 0.14)}`, '#8fabc0', 1);
  const person = (x, y) => { const k = S / 100; return `<g transform="translate(${r(x)} ${r(y)}) scale(${k})">${oval(0, -164, 9.5, 12, '#c3c7cf')}${path('M-17 -148Q0 -156 17 -148L21 -92L15 -88L13 -84L15 0H4L0 -78L-6 0H-16L-13 -84L-15 -88L-21 -92Z', '#c3c7cf')}</g>`; };
  const rockLine = (x1, x2, y, seed) => {
    const top = rough([[x1, y + 16], [x1 + (x2 - x1) * 0.2, y], [x1 + (x2 - x1) * 0.55, y + 8], [x1 + (x2 - x1) * 0.85, y - 3], [x2, y + 12]], 0.07, seed, 4), rand = rng(seed);
    let hatch = '';
    for (let i = 2; i < top.length - 1; i += 2) hatch += `M${pts([[top[i][0], top[i][1] + 3], [top[i][0] - 7 - rand() * 5, top[i][1] + 14 + rand() * 9]])}`;
    return path(`M${pts(top)}L${x2} ${y + 40}L${x1} ${y + 40}Z`, '#fff') + line(`M${pts(top)}`, INK, 2.4, 'stroke-linejoin="round"') + line(hatch, '#7e828c', 1);
  };
  const tree = (x, y, h, seed) => { const rand = rng(seed); let d = `M${r(x)} ${r(y)}V${r(y - h)}`; for (let t = 0.14; t < 0.96; t += 0.075) { const w = h * 0.2 * (1.05 - t) * (0.7 + rand() * 0.6); d += `M${r(x - w)} ${r(y - h * t + w * 0.45)}L${r(x)} ${r(y - h * t)}L${r(x + w)} ${r(y - h * t + w * 0.45)}`; } return line(d, '#b4b8c0', 1); };
  const long = (x0, y0, mirror) => { // one of the long sides; y0 is the floor
    const X = (u) => x0 + (mirror ? 16.2 - u : u) * S, roofX = x0 - 0.35 * S;
    let seams = '';
    for (let u = 0.55; u < 16.9; u += 0.55) seams += `M${r(roofX + u * S)} ${r(y0 - 4 * S)}V${r(y0 - 2.6 * S)}`;
    const chimney = X(mirror ? 12.15 : 11.7);
    return `${box(chimney, y0 - 5.1 * S, 0.45 * S, 1.1 * S, '#e9ebef')}${timber(x0, y0 - 2.75 * S, 16.2 * S, 2.75 * S)}${rect(roofX, y0 - 4 * S, 16.9 * S, 1.4 * S, '#e9ebef', `stroke="${INK}" stroke-width="1.8"`)}${line(seams, '#a3a8b3', 0.9)}${rect(roofX, y0 - 2.6 * S, 16.9 * S, 5, INK)}`;
  };
  const gable = (x0, y0) => { let d = ''; for (let v = 0.15; v < 6; v += 0.15) d += `M${r(x0 + v * S)} ${r(y0)}V${r(y0 - (2.75 + (1 - Math.abs(v - 3) / 3) * 1.2) * S)}`;
    return `${path(poly([[x0, y0], [x0, y0 - 2.75 * S], [x0 + 3 * S, y0 - 3.95 * S], [x0 + 6 * S, y0 - 2.75 * S], [x0 + 6 * S, y0]]), '#f3f1ee', `stroke="${INK}" stroke-width="1.8"`)}${line(d, '#9b9690', 0.8)}${line(`M${pts([[x0 - 0.6 * S, y0 - 2.54 * S], [x0 + 3 * S, y0 - 4.04 * S], [x0 + 6.6 * S, y0 - 2.54 * S]])}`, INK, 5)}`; };
  const win = (x0, y0, u, w, sill, h) => glass(x0 + u * S, y0 - (sill + h) * S, w * S, h * S);

  const ax = 110, ay = 300, bx = 1010, cy = 716;
  const deck = (x0, y0) => { let d = ''; for (let u = 1.6; u < 14.3; u += 2.1) d += rect(x0 + u * S - 3, y0 + 8, 6, 44, '#fff', `stroke="${INK}" stroke-width="1.2"`); for (let i = 0; i < 6; i += 1) d += rect(x0 + (10.7) * S, y0 + 10 + i * 8, 1.4 * S, 3, '#fff', `stroke="${INK}" stroke-width="1"`); return d + rect(x0 + 1.2 * S, y0, 13 * S, 8, '#fff', `stroke="${INK}" stroke-width="1.6"`); };
  const posts = (x0, y0, list) => list.map((m) => rect(x0 + m * S - 4, y0, 8, 52, '#fff', `stroke="${INK}" stroke-width="1.2"`)).join('');
  let panes = '';
  for (let i = 0; i < 5; i += 1) panes += win(ax, ay, 3.5 + i * 1.86 + 0.03, 1.8, 0.04, 2.3);
  const south = `${tree(70, 352, 210, 3)}${tree(836, 340, 236, 5)}${tree(872, 344, 170, 8)}${long(ax, ay)}${panes}
    ${win(ax, ay, 13.35, 1.9, 0.45, 1.6)}${seg(ax + 14.3 * S, ay - 2.05 * S, ax + 14.3 * S, ay - 0.45 * S)}${box(ax + 1.5 * S, ay - 2.15 * S, S, 2.15 * S, '#e6ddd2')}${box(ax + 1.72 * S, ay - 1.9 * S, 0.3 * S, S, '#e3edf4', 1.2)}${oval(ax + 2.3 * S, ay - 1 * S, 2, 2, INK)}
    ${deck(ax, ay)}${rockLine(40, 900, 344, 21)}${person(ax + 9.6 * S, ay)}${dims(ax, 416, [0, 3.5, 5.36, 7.22, 9.08, 10.94, 12.8, 16.2], ['3500', '1860', '1860', '1860', '1860', '1860', '3400'])}${dims(ax, 450, [0, 16.2], ['16 200'])}
    ${level(878, ay, '+0.00')}${level(878, ay - 2.75 * S, '+2.75')}${level(878, ay - 4 * S, '+4.00')}`;
  const east = `${tree(1330, 344, 190, 13)}${posts(bx, ay, [0.4, 3, 5.6])}${gable(bx, ay)}${win(bx, ay, 3.6, 1.8, 0.75, 1.5)}${seg(bx + 4.5 * S, ay - 2.25 * S, bx + 4.5 * S, ay - 0.75 * S)}${rect(bx - 2 * S, ay, 2 * S, 8, '#fff', `stroke="${INK}" stroke-width="1.6"`)}${rect(bx - 1.9 * S, ay + 8, 6, 42, '#fff', `stroke="${INK}" stroke-width="1.2"`)}${rockLine(900, 1360, 344, 31)}${dims(bx, 416, [-2, 0, 6], ['2000', '6000'])}${person(bx - 1.1 * S, ay)}`;
  const north = `${tree(836, 756, 200, 17)}${tree(76, 760, 170, 19)}${posts(ax, cy, [0.5, 3, 5.5, 8.1, 10.7, 13.2, 15.7])}${long(ax, cy, true)}${win(ax, cy, 16.2 - 5.4, 0.4, 0.3, 1.9)}${win(ax, cy, 16.2 - 11.4, 0.4, 0.3, 1.9)}${win(ax, cy, 16.2 - 1.6, 0.6, 1.5, 0.6)}${rockLine(40, 880, 758, 41)}${dims(ax, 826, [0, 4.8, 5.2, 10.8, 11.2, 14.6, 15.2, 16.2], ['4800', '', '5600', '', '3400', '', ''])}${dims(ax, 860, [0, 16.2], ['16 200'])}
    ${path(poly([[ax + 6.2 * S, cy + 46], [ax + 8.4 * S, cy + 46], [ax + 8.4 * S, cy + 16], [ax + 6.2 * S, cy + 16]]), '#fff', `stroke="${INK}" stroke-width="1.2"`)}${Array.from({ length: 27 }, (_, i) => oval(ax + 6.36 * S + (i % 9) * 10.2, cy + 40 - Math.floor(i / 9) * 9, 4.3, 4.3, '#f3f1ee', `stroke="${INK}" stroke-width=".9"`)).join('')}`;
  const west = `${posts(bx, cy, [0.4, 3, 5.6])}${gable(bx, cy)}${win(bx, cy, 2.3, 1.5, 0.95, 1.2)}${rect(bx + 6 * S, cy, 2 * S, 8, '#fff', `stroke="${INK}" stroke-width="1.6"`)}${rect(bx + 7.8 * S, cy + 8, 6, 34, '#fff', `stroke="${INK}" stroke-width="1.2"`)}${rockLine(960, 1376, 758, 51)}${dims(bx, 826, [0, 6, 8], ['6000', '2000'])}`;
  const title = (x, y, a, b) => words(x, y, a, 21, INK, 'font-weight="600"') + words(x, y + 22, b, 15, '#5e6370');
  return drawing(W, H, '', `${rect(0, 0, W, H, '#ffffff')}${south}${east}${north}${west}
    ${title(40, 50, 'South, to the water', 'Scale 1:100, sizes in mm')}${title(960, 50, 'East', 'Scale 1:100')}${title(40, 494, 'North, to the woodshed', 'Scale 1:100, sizes in mm')}${title(960, 494, 'West', 'Scale 1:100')}
    ${seg(40, 904, 1360, 904, 1.6)}${words(40, 940, 'Fjord cabin', 20, INK, 'font-weight="600"')}${words(166, 940, 'Elevations, sheet A-201', 16, INK)}${words(700, 940, 'Drawn by Priya Nair', 16, INK)}${words(960, 940, 'Final, for construction', 16, INK)}${words(1360, 940, 'Northline', 20, INK, 'font-weight="600" text-anchor="end"')}`);
}

function floorPlan() {
  const W = 1200, H = 720, S = 60, X = (u) => 114 + u * S, Y = (v) => 512 - v * S, INK = '#2a2e37', DIM = '#2f55a8', FURN = '#8b8f99';
  const bx = (u, v, w, d, fill = '#fff', stroke = FURN, lw = 1.4, more = '') => rect(X(u), Y(v + d), w * S, d * S, fill, `stroke="${stroke}" stroke-width="${lw}" ${more}`);
  const wallRect = (u, v, w, d) => rect(X(u), Y(v + d), w * S, d * S, INK);
  const gap = (u, v, w, d) => rect(X(u) - 1, Y(v + d) - 1, w * S + 2, d * S + 2, '#fff');
  const seg = (a, b, c = INK, w = 1.4) => line(`M${r(X(a[0]))} ${r(Y(a[1]))}L${r(X(b[0]))} ${r(Y(b[1]))}`, c, w);
  const winH = (u, v, w) => gap(u, v, w, 0.3) + rect(X(u), Y(v + 0.3), w * S, 0.3 * S, '#dceaf3', `stroke="${INK}" stroke-width="1.4"`) + seg([u, v + 0.15], [u + w, v + 0.15], INK, 1.2);
  const winV = (u, v, d) => gap(u, v, 0.3, d) + rect(X(u), Y(v + d), 0.3 * S, d * S, '#dceaf3', `stroke="${INK}" stroke-width="1.4"`) + seg([u + 0.15, v], [u + 0.15, v + d], INK, 1.2);
  // a door: hinge at (u, v), leaf and swing given as directions
  const door = (u, v, w, dx, dy, sx, sy) => { const a = [X(u + dx * w), Y(v + dy * w)], b = [X(u + sx * w), Y(v + sy * w)], sweep = (dx * sy - dy * sx) > 0 ? 0 : 1; return line(`M${r(X(u))} ${r(Y(v))}L${pts([a])}`, INK, 2.2) + line(`M${pts([a])}A${w * S} ${w * S} 0 0 ${sweep} ${pts([b])}`, '#9aa0ab', 1.2); };
  const chair = (u, v) => bx(u - 0.21, v - 0.21, 0.42, 0.42, '#f6f3ee', FURN, 1.3, 'rx="5"');
  const bed = (u, v, w, d, pillows, down) => bx(u, v, w, d, '#f6f3ee', FURN, 1.5, 'rx="4"') + Array.from({ length: pillows }, (_, i) => bx(u + 0.12 + i * ((w - 0.12) / pillows), down ? v + 0.12 : v + d - 0.55, (w - 0.12) / pillows - 0.12, 0.42, '#fff', FURN, 1.2, 'rx="5"')).join('') + seg([u, down ? v + 0.75 : v + d - 0.75], [u + w, down ? v + 0.75 : v + d - 0.75], FURN, 1.2);
  const dim = (y, stops, names) => { let out = line(`M${X(stops[0])} ${y}H${X(stops.at(-1))}`, DIM, 1); stops.forEach((u, i) => { out += line(`M${r(X(u))} ${y - 9}V${y + 9}M${r(X(u) - 5)} ${y + 5}L${r(X(u) + 5)} ${y - 5}`, DIM, 1.3); if (i) out += words((X(u) + X(stops[i - 1])) / 2, y - 8, names[i - 1], 15, DIM, 'text-anchor="middle"'); }); return out; };
  const room = (u, v, name, area) => words(X(u), Y(v), name, 18, INK, 'text-anchor="middle" font-weight="600"') + words(X(u), Y(v) + 20, area, 15, '#5e6370', 'text-anchor="middle"');
  let deck = '';
  for (let v = 0.16; v < 2; v += 0.16) deck += `M${X(1.2)} ${r(Y(-v))}H${X(14.2)}`;
  let steps = '';
  for (let i = 1; i < 6; i += 1) steps += `M${X(10.7)} ${r(Y(-2 - i * 0.22))}H${X(12.1)}`;
  let panes = '';
  for (let i = 0; i < 5; i += 1) panes += winH(3.5 + i * 1.86 + 0.03, 0, 1.8);
  let floor = '';
  for (let v = 0.55; v < 5.7; v += 0.26) floor += `M${X(3.62)} ${r(Y(v))}H${X(12.7)}`;
  return drawing(W, H, '', `${rect(0, 0, W, H, '#ffffff')}
    ${rect(X(1.2), Y(0), 13 * S, 2 * S, '#faf8f4', `stroke="${INK}" stroke-width="1.6"`)}${line(deck, '#d8d2c6', 1)}${rect(X(10.7), Y(-2), 1.4 * S, 1.3 * S, '#fff', `stroke="${INK}" stroke-width="1.4"`)}${line(steps, INK, 1)}${line(`M${X(11.4)} ${Y(-2.1)}V${Y(-3.05)}m-6 -10l6 10l6 -10`, INK, 1.3)}
    ${line(floor, '#f0ece4', 1.2)}
    ${rect(X(0) + 9, Y(6) + 9, 16.2 * S - 18, 6 * S - 18, 'none', `stroke="${INK}" stroke-width="18"`)}
    ${wallRect(3.4, 0, 0.14, 6)}${wallRect(12.72, 0, 0.14, 6)}${wallRect(0.2, 3.72, 3.3, 0.14)}${wallRect(2.35, 3.72, 0.14, 2.1)}${wallRect(12.8, 2.95, 3.3, 0.14)}
    ${panes}${winH(13.35, 0, 1.9)}${winV(0, 2.2, 1.5)}${winV(15.9, 3.6, 1.8)}${winH(5, 5.7, 0.4)}${winH(11, 5.7, 0.4)}${winH(1, 5.7, 0.6)}
    ${gap(1.5, 0, 1, 0.3)}${door(1.5, 0.3, 1, 0, 1, 1, 0)}${gap(3.4, 1.4, 0.14, 0.95)}${door(3.4, 1.4, 0.95, -1, 0, 0, 1)}${gap(0.5, 3.72, 0.85, 0.14)}${door(0.5, 3.86, 0.85, 0, 1, 1, 0)}${gap(3.4, 4.4, 0.14, 0.85)}${door(3.4, 4.4, 0.85, -1, 0, 0, 1)}${gap(12.72, 1.7, 0.14, 0.9)}${door(12.86, 2.6, 0.9, 1, 0, 0, -1)}${gap(12.72, 3.4, 0.14, 0.9)}${door(12.86, 3.4, 0.9, 1, 0, 0, 1)}
    ${bx(5.7, 5.08, 5, 0.62, '#f6f3ee')}${bx(6.2, 5.18, 0.7, 0.42, '#fff', FURN, 1.3, 'rx="5"')}${[[8.3, 5.52], [8.65, 5.52], [8.3, 5.25], [8.65, 5.25]].map(([u, v]) => oval(X(u), Y(v), 7, 7, 'none', `stroke="${FURN}" stroke-width="1.3"`)).join('')}${bx(10.02, 5.08, 0.66, 0.62, '#fff')}
    ${bx(7.5, 2.7, 1.6, 0.85, '#f6f3ee', FURN, 1.5, 'rx="4"')}${[7.9, 8.7].map((u) => chair(u, 3.85) + chair(u, 2.4)).join('')}${chair(7.2, 3.12)}${chair(9.4, 3.12)}
    ${bx(4.1, 0.42, 4.4, 0.42, '#f6f3ee')}${words(X(6.3), Y(0.56), 'Bench', 13, '#5e6370', 'text-anchor="middle"')}
    ${bx(3.62, 2.5, 0.85, 2.1, '#f6f3ee', FURN, 1.5, 'rx="6"')}${seg([3.86, 2.6], [3.86, 4.5], FURN, 1.2)}${bx(5, 3.1, 0.6, 0.95, '#fff', FURN, 1.3, 'rx="4"')}${rect(X(3.9) - 14, Y(4.95) - 14, 28, 28, '#f6f3ee', `stroke="${FURN}" stroke-width="1.3" rx="14"`)}
    ${bx(12.05, 0.55, 0.5, 0.5, '#fff', INK, 1.6)}${line(`M${X(12.15)} ${Y(0.65)}l18 -18m0 18l-18 -18`, INK, 1)}
    ${bx(0.32, 4.95, 0.75, 0.75, '#fff', FURN, 1.3)}${line(`M${X(0.32)} ${Y(4.95)}l45 -45m0 45l-45 -45`, '#c9ccd3', 1)}${bx(1.75, 5.2, 0.5, 0.45, '#fff', FURN, 1.3, 'rx="8"')}${bx(1.83, 3.95, 0.4, 0.62, '#fff', FURN, 1.3, 'rx="12"')}
    ${bx(2.55, 5.3, 0.8, 0.4, '#f6f3ee')}${bx(0.35, 0.4, 0.45, 1.6, '#f6f3ee')}
    ${bed(14.1, 0.95, 1.7, 1.9, 1, false)}${bed(14.05, 3.35, 1.7, 2.1, 2, true)}${bx(12.95, 5.05, 1, 0.62, '#f6f3ee')}${bx(12.95, 0.36, 0.95, 0.42, '#f6f3ee')}
    ${room(6.6, 1.65, 'Living room', '54 m²')}${room(8.2, 4.5, 'Kitchen', '')}${room(2.1, 2.7, 'Hall', '10 m²')}${words(X(1.25), Y(4.62), 'Bath', 15, INK, 'text-anchor="middle" font-weight="600"')}${words(X(2.92), Y(4.05), 'Store', 14, INK, 'text-anchor="middle" font-weight="600"')}${words(X(13.46), Y(1.36), 'Small', 14, INK, 'text-anchor="middle" font-weight="600"')}${words(X(13.46), Y(1.36) + 17, '8.6 m²', 13, '#5e6370', 'text-anchor="middle"')}${words(X(13.5), Y(4.62), 'Large', 14, INK, 'text-anchor="middle" font-weight="600"')}${words(X(13.5), Y(4.62) + 17, '8.9 m²', 13, '#5e6370', 'text-anchor="middle"')}
    ${rect(X(6.6) - 34, Y(-0.98) - 17, 68, 24, '#faf8f4')}${words(X(6.6), Y(-1), 'Deck', 18, INK, 'text-anchor="middle" font-weight="600"')}
    ${dim(108, [0, 3.47, 12.79, 16.2], ['3470', '9320', '3410'])}${dim(74, [0, 16.2], ['16 200'])}${line(`M64 ${Y(0)}V${Y(6)}M55 ${Y(0)}h18M55 ${Y(6)}h18M59 ${Y(0) + 5}l10 -10M59 ${Y(6) + 5}l10 -10`, DIM, 1.2)}${words(54, Y(3), '6000', 15, DIM, `text-anchor="middle" transform="rotate(-90 54 ${Y(3)})"`)}
    <g transform="translate(1130 640)">${line('M0 26V-24M-9 -8L0 -26L9 -8', INK, 1.8)}${words(0, -32, 'N', 17, INK, 'text-anchor="middle" font-weight="600"')}</g>
    ${words(40, 40, 'Fjord cabin, floor plan', 20, INK, 'font-weight="600"')}${words(262, 40, 'Revision C, scale 1:50', 16, '#5e6370')}
    ${line(`M40 690H${W - 90}`, '#9fc0d6', 1.6, 'stroke-dasharray="26 8 4 8"')}${words(40, 680, 'Water', 15, '#4d7f9e')}`);
}

// --- the cabin inside, and the building site ------------------------------------------------------------
function cabinInterior() {
  const W = 1200, H = 800, VX = 590, VY = 356;
  // One-point perspective: x and y are measured on the window wall (170 px to a metre), s is how much nearer something stands.
  const Q = (x, y, s = 1) => [VX + (x - VX) * s, VY + (y - VY) * s];
  const L = 220, R = 1020, TOP = 166, FLOOR = 560;
  const flat = (x1, x2, y, s1, s2) => poly([Q(x1, y, s1), Q(x2, y, s1), Q(x2, y, s2), Q(x1, y, s2)]);
  const up = (x1, x2, y1, y2, s) => poly([Q(x1, y1, s), Q(x2, y1, s), Q(x2, y2, s), Q(x1, y2, s)]);
  const onWall = (x, y1, y2, s1, s2) => poly([Q(x, y1, s1), Q(x, y1, s2), Q(x, y2, s2), Q(x, y2, s1)]);
  let ceiling = '', boards = '', planks = '';
  for (let x = L; x <= R; x += 40) { ceiling += `M${pts([Q(x, TOP), Q(x, TOP, 2.6)])}`; boards += `M${pts([Q(x, FLOOR), Q(x, FLOOR, 2.6)])}`; }
  for (let y = TOP + 26; y < FLOOR; y += 26) planks += `M${pts([Q(L, y), Q(L, y, 2.6)])}M${pts([Q(R, y), Q(R, y, 2.6)])}`;
  const rand = rng(9), g1 = L + 34, pw = (R - L - 68) / 5, gt = TOP + 34, gb = FLOOR - 8;
  let panes = '', sun = '';
  for (let i = 0; i < 5; i += 1) {
    const x = g1 + i * pw;
    panes += line(up(x + 3, x + pw - 3, gt, gb, 1), '#241f22', 6);
    sun += path(poly([Q(x + 12, FLOOR, 1.05), Q(x + pw - 12, FLOOR, 1.05), Q(x + pw + 32, FLOOR, 1.62), Q(x + 56, FLOOR, 1.62)]), '#ffe9bd', 'opacity=".5"');
  }
  const far = rough([[200, 300], [270, 262], [330, 284], [420, 232], [500, 276], [600, 292], [700, 262], [800, 296], [1040, 300]], 0.18, 71), nearM = rough([[660, 336], [740, 300], [820, 262], [900, 210], [960, 226], [1060, 180]], 0.18, 73), leftM = rough([[200, 236], [260, 252], [330, 300], [400, 330], [440, 338]], 0.16, 79);
  const base = (m, y) => poly([...m, [m.at(-1)[0], y], [m[0][0], y]]);
  const view = `<g clip-path="url(#pane)">${rect(L, TOP, R - L, 200, 'url(#day)')}${path(curve([[300, 218], [380, 208], [470, 212], [540, 220], [440, 224]], true), '#ffffff', 'opacity=".6"')}${path(curve([[640, 236], [720, 228], [800, 232], [860, 238], [740, 242]], true), '#ffffff', 'opacity=".5"')}
    ${path(base(far, 340), '#a9bfd0')}${path(base(leftM, 342), '#7d9bb0')}${path(base(nearM, 342), '#6b8ba0')}${shaded(nearM, 342, 'url(#mS)', 6)}${rect(L, 338, R - L, 160, 'url(#sea)')}${Array.from({ length: 26 }, () => rect(L + rand() * 780, 344 + rand() * 90, 24 + rand() * 70, 1.6, '#e8f3f5', 'opacity=".5"')).join('')}
    ${path('M332 372L336 318L358 368Z', '#fbf8f0')}${path('M330 372L320 366L331 330Z', '#e7e2d6')}${path('M312 373H364L354 383H322Z', '#b64a3c')}
    ${path(`${curve([[200, 470], [280, 446], [360, 452], [470, 438], [600, 456], [760, 444], [900, 432], [1040, 442]])}L1040 570L200 570Z`, '#8f9197')}${path(curve([[230, 462], [300, 450], [380, 455], [330, 463]], true), '#b7b8bb')}${path(curve([[720, 452], [860, 438], [960, 440], [860, 450]], true), '#b7b8bb')}
    ${pine(930, 450, 180, '#3f5f57', 81)}${pine(974, 456, 236, '#365249', 83)}${pine(890, 446, 120, '#54756b', 85)}
    ${rect(L, 508, R - L, 50, '#a88c72')}${[518, 528, 539].map((y) => line(`M${L} ${y}H${R}`, '#8b715a', 1.2)).join('')}</g>`;
  const chair = (x, s, back) => { // back: we see it from behind
    const w = 78, seat = 482, legs = [[x + 6, s * 0.97], [x + w - 6, s * 0.97], [x + 2, s * 1.1], [x + w - 2, s * 1.1]].map(([lx, ls]) => line(`M${pts([Q(lx, seat, ls), Q(lx + (lx < x + 30 ? -4 : 4), FLOOR, ls)])}`, '#3b2a22', 5 * s)).join('');
    const bs = back ? s * 1.1 : s * 0.97;
    return `${legs}${path(flat(x, x + w, seat, s * 0.97, s * 1.1), '#c9a373')}${path(up(x, x + w, seat, seat + 7, s * 1.1), '#9a7348')}
      ${line(`M${pts([Q(x + 4, seat, bs), Q(x, seat - 70, bs)])}M${pts([Q(x + w - 4, seat, bs), Q(x + w, seat - 70, bs)])}`, '#3b2a22', 4.6 * s)}${line(curve([Q(x - 3, seat - 58, bs), Q(x + w * 0.25, seat - 78, bs * 1.01), Q(x + w * 0.75, seat - 78, bs * 1.01), Q(x + w + 3, seat - 58, bs)]), '#4b372c', 9 * s, 'stroke-linecap="round"')}${line(`M${pts([Q(x + w / 2 - 5, seat, bs), Q(x + w / 2 - 9, seat - 76, bs)])}M${pts([Q(x + w / 2 + 5, seat, bs), Q(x + w / 2 + 9, seat - 76, bs)])}`, '#4b372c', 2.6 * s)}`;
  };
  const books = [], hues = ['#7e3b2f', '#c08a3e', '#41586b', '#e2d6c2', '#5d6b4f', '#9c4a35', '#2f3b46', '#d7b98c'];
  [250, 326, 402].forEach((y, k) => { let t = 1.16; while (t < 1.86) { const w = 0.014 + rand() * 0.022, h = 42 + rand() * 18; if (rand() > 0.16) books.push(path(onWall(L + 10, y - h, y, t, t + w), hues[Math.floor(rand() * 8)])); t += w + 0.003; } });
  const shelf = `${path(onWall(L + 1, 176, 420, 1.12, 1.92), '#6f4a30', 'opacity=".5"')}${books.join('')}${[250, 326, 402].map((y) => path(poly([Q(L, y, 1.12), Q(L, y, 1.92), Q(L + 22, y, 1.92), Q(L + 22, y, 1.12)]), '#8a5f3e') + path(poly([Q(L + 22, y, 1.12), Q(L + 22, y, 1.92), Q(L + 22, y + 6, 1.92), Q(L + 22, y + 6, 1.12)]), '#5c3d27')).join('')}`;
  const tx1 = 610, tx2 = 880, ty = 434;
  const table = `${oval(...Q(760, FLOOR, 1.56), 270, 34, '#5a3a24', 'opacity=".28"')}${chair(640, 1.26, false)}${chair(780, 1.26, false)}
    ${[[tx1 + 14, 1.34], [tx2 - 14, 1.34], [tx1 + 14, 1.66], [tx2 - 14, 1.66]].map(([x, s]) => line(`M${pts([Q(x, ty + 6, s), Q(x, FLOOR, s)])}`, '#7a5030', 11)).join('')}
    ${path(flat(tx1, tx2, ty, 1.3, 1.72), 'url(#wood)')}${path(up(tx1, tx2, ty, ty + 9, 1.72), '#8f6038')}
    ${oval(...Q(700, ty, 1.5), 34, 9, '#f4efe6')}${oval(...Q(700, ty - 2, 1.5), 24, 5.5, '#ddd3c4')}${path(curve([Q(772, ty, 1.46), Q(764, ty - 18, 1.46), Q(772, ty - 34, 1.46), Q(784, ty - 34, 1.46), Q(792, ty - 18, 1.46), Q(784, ty, 1.46)], true), '#4f7383')}${line(`M${pts([Q(778, ty - 32, 1.46), Q(764, ty - 78, 1.46)])}M${pts([Q(778, ty - 32, 1.46), Q(782, ty - 92, 1.46)])}M${pts([Q(778, ty - 32, 1.46), Q(798, ty - 74, 1.46)])}`, '#5f7550', 2.4)}${[[764, 78], [782, 92], [798, 74], [772, 62], [790, 60]].map(([x, d], i) => oval(...Q(x, ty - d, 1.46), 8, 13, i % 2 ? '#7f9a6c' : '#94ab7c', `transform="rotate(${(x - 780) * 1.6} ${pts([Q(x, ty - d, 1.46)])})"`)).join('')}
    ${chair(626, 1.68, true)}${chair(776, 1.68, true)}`;
  const lampAt = Q(746, 292, 1.5);
  const pendant = `${line(`M${pts([Q(746, TOP, 1.5), lampAt])}`, '#2a2424', 2.4)}${path(`M${r(lampAt[0] - 62)} ${r(lampAt[1] + 40)}C${r(lampAt[0] - 58)} ${r(lampAt[1] + 4)} ${r(lampAt[0] - 26)} ${r(lampAt[1] - 8)} ${r(lampAt[0])} ${r(lampAt[1] - 8)}C${r(lampAt[0] + 26)} ${r(lampAt[1] - 8)} ${r(lampAt[0] + 58)} ${r(lampAt[1] + 4)} ${r(lampAt[0] + 62)} ${r(lampAt[1] + 40)}Z`, 'url(#shade)')}${oval(lampAt[0], lampAt[1] + 40, 62, 8, '#ffe6b0')}`;
  const bench = `${path(up(g1 + 6, 640, 484, FLOOR, 1.12), '#7b5436')}${[300, 372, 444, 516, 588].map((x) => line(`M${pts([Q(x, 488, 1.12), Q(x, FLOOR, 1.12)])}`, '#5f3f28', 1.4)).join('')}${path(flat(g1 + 6, 640, 484, 1.01, 1.12), '#c4966a')}
    ${path(curve([Q(270, 482, 1.05), Q(276, 440, 1.03), Q(318, 436, 1.03), Q(326, 482, 1.05)], true), '#d39a35')}${path(curve([Q(312, 484, 1.08), Q(322, 446, 1.06), Q(364, 446, 1.06), Q(368, 484, 1.08)], true), '#5d7f8e')}${path(curve([Q(590, 482, 1.05), Q(588, 444, 1.03), Q(626, 440, 1.03), Q(634, 482, 1.05)], true), '#b8573d')}`;
  const stove = `${path(flat(930, 1016, FLOOR - 1, 1.02, 1.24), '#55565c')}${path(up(950, 960, TOP - 4, 400, 1.12), '#1d1b1e')}${path(up(922, 990, 396, FLOOR - 14, 1.14), 'url(#iron)')}${path(up(918, 994, 390, 397, 1.14), '#3a383d')}${path(up(932, 980, 416, 478, 1.145), '#2b1710')}${path(curve([Q(938, 478, 1.145), Q(942, 452, 1.145), Q(950, 460, 1.145), Q(956, 432, 1.145), Q(964, 456, 1.145), Q(970, 446, 1.145), Q(975, 478, 1.145)], true), '#ff9a3d')}${path(curve([Q(948, 478, 1.145), Q(954, 456, 1.145), Q(958, 462, 1.145), Q(966, 478, 1.145)], true), '#ffd884')}${line(up(932, 980, 416, 478, 1.145), '#0f0e10', 3)}${line(`M${pts([Q(934, FLOOR - 14, 1.14), Q(932, FLOOR, 1.14)])}M${pts([Q(978, FLOOR - 14, 1.14), Q(980, FLOOR, 1.14)])}`, '#1d1b1e', 5)}`;
  const armchair = `${oval(212, 742, 180, 26, '#5a3a24', 'opacity=".28"')}${line('M104 738L128 640M300 744L278 640M160 700L170 640M330 700L300 640', '#3b2a22', 9, 'stroke-linecap="round"')}
    ${path(curve([[96, 640], [84, 540], [96, 470], [140, 446], [206, 452], [236, 486], [250, 560], [258, 640]], true), '#4f6f78')}${path(curve([[112, 636], [106, 556], [122, 492], [160, 474], [200, 480], [222, 520], [232, 600], [236, 640]], true), '#64868f')}
    ${path(curve([[108, 640], [180, 612], [280, 614], [322, 634], [316, 668], [200, 680], [112, 670]], true), '#41606a')}${path(curve([[120, 632], [190, 606], [276, 608], [312, 628], [220, 650], [130, 646]], true), '#6f929b')}
    ${path(curve([[132, 470], [170, 456], [204, 470], [212, 540], [196, 590], [150, 596], [128, 540]], true), '#efe6d6')}${line('M150 480q6 14-2 26M176 474q-4 20 4 34M164 520q8 12 0 28M190 520q-6 14 2 26M146 548q8 10 2 24M178 556q8 8 2 22', '#d6c8b2', 2.4, 'stroke-linecap="round"')}`;
  return drawing(W, H, `${fade('day', '#93bdd6', '#dfe9ea')}${fade('sea', '#b4ccd6', '#5f8597')}${fade('mS', '#4b6c84', '#6b8ba0')}${fade('roofIn', '#a87a52', '#dcb185')}${fade('wallL', '#d9ac80', '#9a6d49', 'x1="1" y1="0" x2="0" y2="0"')}${fade('wallR', '#c08f65', '#8a603f', 'x1="0" y1="0" x2="1" y2="0"')}${fade('floorIn', '#c79a6c', '#8c6241')}${fade('wood', '#e3b987', '#c08e5c')}${fade('iron', '#3b393e', '#1f1d21', 'x1="0" y1="0" x2="1" y2="0"')}${fade('shade', '#c4553e', '#8f3325', 'x1="0" y1="0" x2="1" y2="0"')}<clipPath id="pane"><path d="${up(g1, R - 34, gt, gb, 1)}"/></clipPath>`, `
    ${rect(0, 0, W, H, '#b98a61')}${path(flat(L, R, TOP, 1, 2.7), 'url(#roofIn)')}${line(ceiling, '#8d6340', 1.3, 'opacity=".6"')}
    ${[1.16, 1.42, 1.82].map((s) => path(up(L, R, TOP, TOP + 20, s), '#7c5435') + path(flat(L, R, TOP + 20, s, s * 0.97), '#5f3e27')).join('')}
    ${path(onWall(L, TOP, FLOOR, 1, 2.7), 'url(#wallL)')}${path(onWall(R, TOP, FLOOR, 1, 2.7), 'url(#wallR)')}${line(planks, '#7d5638', 1.2, 'opacity=".5"')}
    ${path(flat(L, R, FLOOR, 1, 2.7), 'url(#floorIn)')}${line(boards, '#7a5437', 1.3, 'opacity=".5"')}
    ${rect(L, TOP, R - L, FLOOR - TOP, '#c79a6e')}${view}${panes}${sun}
    ${path(flat(300, 560, FLOOR, 1.3, 1.95), '#e9dcc6', 'opacity=".92"')}${line(flat(312, 548, FLOOR, 1.33, 1.91), '#b8573d', 3)}
    ${shelf}${bench}${stove}${armchair}${table}${pendant}`);
}

function sitePhoto() {
  const W = 1200, H = 800, HOR = 318;
  // Same idea as the cabin from the water, but seen from the land side: u runs along the fjord, v towards the water.
  const P = (u, v, h) => { const s = 1 / (1 + (1.38 * u) / 16.2 + (0.7 * v) / 6); return [400 + ((1290 * 1.38 * u) / 16.2 - (820 * 0.7 * v) / 6) * s, HOR + (2.1 - h) * 108 * s]; };
  const bar = (a, b, h1, h2) => poly([P(...a, h2), P(...b, h2), P(...b, h1), P(...a, h1)]);
  const rand = rng(17), base = (m, y) => poly([...m, [m.at(-1)[0], y], [m[0][0], y]]);
  const far = rough([[-20, 210], [90, 168], [190, 206], [300, 150], [420, 214], [540, 236], [680, 196], [800, 232], [960, 210], [1220, 250]], 0.18, 91), left = rough([[-20, 120], [70, 138], [150, 206], [240, 250], [330, 300], [380, 318]], 0.18, 93), right = rough([[700, 318], [800, 270], [900, 216], [990, 176], [1070, 120], [1140, 134], [1230, 74]], 0.18, 97);
  const us = [0.4, 3, 5.6, 8.2, 10.8, 13.4, 15.8];
  const foot = (u, v) => -0.12 - v * 0.05 + Math.sin(u * 1.7) * 0.1;
  const post = (u, v) => { const [x, y1] = P(u, v, 0.78), [, y2] = P(u, v, foot(u, v)), w = 15 / (1 + (1.38 * u) / 16.2 + (0.7 * v) / 6); return `${path(poly([[x, y2 + w * 0.1], [x + w * 5.5, y2 + w * 0.9], [x + w * 5.8, y2 + w * 1.4], [x, y2 + w * 0.6]]), '#5d6470', 'opacity=".35"')}${rect(x - w * 0.8, y2 - w * 0.3, w * 1.6, w * 0.8, '#6f757e')}${rect(x - w / 2, y1, w, y2 - y1, '#e2b67c')}${rect(x + w * 0.1, y1, w * 0.4, y2 - y1, '#b27f48')}`; };
  let joists = '';
  for (let u = 9.8; u > 0.2; u -= 0.6) joists += path(bar([u, 0.2], [u, 5.8], 0.82, 1.0), '#b9854e') + path(poly([P(u, 0.2, 1), P(u, 5.8, 1), P(u + 0.12, 5.8, 1), P(u + 0.12, 0.2, 1)]), '#f0cc97');
  const cross = [0, 2].map((i) => line(`M${pts([P(us[i], 0.3, 0.7), P(us[i + 1], 0.3, 0.02)])}M${pts([P(us[i], 0.3, 0.02), P(us[i + 1], 0.3, 0.7)])}`, '#c4925a', 5)).join('');
  const frame = `${us.slice().reverse().map((u) => post(u, 5.7)).join('')}${path(bar([0, 5.7], [16.2, 5.7], 0.74, 0.98), '#c08d56')}${joists}${us.slice().reverse().map((u) => post(u, 0.3)).join('')}${cross}
    ${path(bar([-0.1, 0.3], [16.3, 0.3], 0.72, 0.98), 'url(#beam)')}${path(poly([P(-0.1, 0.3, 0.98), P(16.3, 0.3, 0.98), P(16.3, 0.55, 0.98), P(-0.1, 0.55, 0.98)]), '#f3d3a2')}${path(poly([P(-0.1, 0.3, 0.98), P(-0.1, 0.55, 0.98), P(-0.1, 0.55, 0.72), P(-0.1, 0.3, 0.72)]), '#d8aa70')}`;
  // a flat top of rock with its front edge in shade
  const slab = (list, fill) => { const d = curve(rough(list, 0.09, Math.round(list[0][0] + list[0][1] + 300), 1), true); return path(d, '#7e7d82', 'transform="translate(3 9)" opacity=".55"') + path(d, fill); };
  const rock = `${path(`M${pts(rough([[-20, 446], [120, 416], [300, 404], [520, 400], [760, 392], [960, 386], [1220, 396]], 0.05, 141))}L1220 820L-20 820Z`, 'url(#rock)')}
    ${slab([[-20, 470], [150, 436], [330, 430], [420, 446], [260, 470], [90, 492], [-20, 520]], '#b7b4b1')}${slab([[520, 520], [760, 470], [980, 452], [1220, 462], [1220, 500], [960, 506], [720, 540]], '#b4b1ae')}${slab([[60, 590], [300, 556], [560, 570], [640, 600], [420, 640], [170, 640]], '#bcb9b5')}${slab([[700, 640], [960, 590], [1220, 580], [1220, 660], [980, 690], [760, 690]], '#bab7b3')}${slab([[-20, 700], [200, 690], [480, 716], [600, 760], [300, 810], [-20, 810]], '#c0bdb8')}
    ${line(`M${pts(rough([[0, 560], [180, 540], [330, 520], [470, 470]], 0.12, 5))}M${pts(rough([[620, 610], [700, 700], [840, 760], [900, 810]], 0.14, 8))}M${pts(rough([[980, 460], [1010, 540], [1100, 580], [1180, 690]], 0.14, 11))}M${pts(rough([[420, 650], [520, 700], [640, 720]], 0.14, 13))}`, '#77777c', 2.4, 'opacity=".7"')}
    ${[[88, 520], [104, 524], [604, 566], [1130, 540], [1150, 536], [36, 646], [872, 704], [890, 710], [560, 676]].map(([x, y], i) => oval(x, y, 20 + (i % 3) * 8, 6 + (i % 2) * 2, i % 2 ? '#7f8a58' : '#96985f')).join('')}`;
  const man = (x, y, k) => `<g transform="translate(${x} ${y}) scale(${k})">${path(poly([[4, 0], [150, 26], [156, 36], [10, 10]]), '#5d6470', 'opacity=".35"')}
    ${path('M-22 -92L-26 -4H-6L0 -78L8 -4H28L22 -94Z', '#34445c')}${path('M8 -4H28L22 -94L6 -90Z', '#28364b')}${path('M-28 -4H-4V4H-32ZM6 -4H30L36 4H6Z', '#5a3d28')}
    ${path('M-26 -168C-18 -178 18 -178 26 -168L28 -88H-28Z', '#ef7d2b')}${path('M6 -175C16 -174 24 -172 26 -168L28 -88H8Z', '#cf6219')}${rect(-28, -122, 56, 9, '#f3efdc')}${line('M-15 -173V-90M15 -173V-90', '#f3efdc', 6)}
    ${path('M-26 -166C-36 -160 -40 -140 -40 -118L-30 -92L-22 -96L-28 -118L-20 -140Z', '#4a5f7d')}${path('M26 -166C38 -158 44 -140 52 -124L70 -112L66 -103L42 -112L22 -138Z', '#3f536f')}
    ${path('M58 -132L92 -140L98 -112L64 -104Z', '#f7f4ec')}${line('M66 -126L90 -132M68 -119L92 -125', '#a9adb5', 2)}
    ${rect(-7, -188, 14, 16, '#c78f6b')}${oval(0, -198, 15, 17, '#d9a27d')}${path('M4 -212C14 -210 16 -200 14 -190C10 -182 4 -181 2 -181Z', '#bd8259')}${path('M-14 -190C-12 -178 12 -178 14 -190C8 -186 -8 -186 -14 -190Z', '#6b4a35')}${path('M-20 -204C-20 -226 20 -226 20 -204L26 -201H-20Z', '#f8f6ef')}${path('M4 -221C16 -220 20 -212 20 -204L26 -201H8Z', '#d5d3cb')}</g>`;
  const beams = Array.from({ length: 12 }, (_, i) => { const row = Math.floor(i / 4), x = 800 + (i % 4) * 46 + row * 4, y = 748 - row * 34; return `${path(poly([[x, y - 30], [x + 160, y - 96], [x + 204, y - 96], [x + 42, y - 30]]), row === 2 ? '#efcb96' : '#c9995f')}${path(poly([[x + 42, y - 30], [x + 204, y - 96], [x + 204, y - 68], [x + 42, y]]), '#a97943')}${rect(x, y - 30, 42, 30, '#e6bd86')}${line(`M${x + 8} ${y - 6}Q${x + 20} ${y - 34} ${x + 36} ${y - 8}M${x + 14} ${y - 4}Q${x + 21} ${y - 22} ${x + 30} ${y - 5}`, '#c4935a', 1.6)}`; }).join('');
  return drawing(W, H, `${fade('day', '#86b4d4', '#d5e4ea')}${fade('sea', '#a9c7d6', '#4f7c95')}${fade('fA', '#a7bed0', '#c3d2db')}${fade('fB', '#6d90a6', '#93aebc')}${fade('fC', '#587d8e', '#83a1a9')}${fade('sB', '#456a85', '#7d9cad')}${fade('rock', '#a9a7a6', '#8b8a8d')}${fade('beam', '#d9a96b', '#c08d56', 'x1="0" y1="0" x2="1" y2="0"')}<filter id="cl" x="-5%" y="-30%" width="110%" height="160%"><feGaussianBlur stdDeviation="6 3"/></filter>`, `
    ${rect(0, 0, W, 330, 'url(#day)')}<g filter="url(#cl)">${[[120, 70, 260, 22], [230, 88, 220, 16], [560, 52, 300, 24], [640, 78, 240, 16], [900, 40, 220, 14]].map(([x, y, w, h]) => path(curve([[x, y], [x + w * 0.2, y - h * 0.8], [x + w * 0.45, y - h], [x + w * 0.7, y - h * 0.6], [x + w, y], [x + w * 0.5, y + h * 0.35]], true), '#ffffff', 'opacity=".72"')).join('')}</g>
    ${path(base(far, 322), 'url(#fA)')}${shaded(far, 322, 'url(#sB)', 21).replaceAll('/>', ' opacity=".25"/>')}${path(base(left, 324), 'url(#fB)')}${shaded(left, 324, 'url(#sB)', 23).replaceAll('/>', ' opacity=".5"/>')}${path(base(right, 324), 'url(#fC)')}${shaded(right, 324, 'url(#sB)', 27).replaceAll('/>', ' opacity=".6"/>')}
    ${rect(0, HOR, W, 140, 'url(#sea)')}${Array.from({ length: 60 }, () => { const t = rand(); return rect(rand() * 1200, HOR + 4 + t * 84, 18 + t * 90, 1 + t * 1.4, rand() > 0.4 ? '#e4f0f3' : '#3f6a84', 'opacity=".45"'); }).join('')}
    ${path('M612 350H742L728 368H626Z', '#3b4a58')}${rect(632, 338, 74, 12, '#d9ab6f')}${line('M632 344H706', '#b27f48', 1.4)}${rect(712, 326, 20, 24, '#e9e6dd')}${line('M664 338V292L700 312', '#d2572f', 3.4)}
    ${rock}${frame}${man(236, 640, 1.12)}
    ${path(poly([[838, 762], [1160, 690], [1200, 700], [900, 780]]), '#5d6470', 'opacity=".4"')}${beams}${path('M880 680L1040 614L1052 614L892 680V748L880 748Z', '#e9e4d8', 'opacity=".9"')}
    ${path(poly([[560, 726], [640, 744], [648, 752], [566, 740]]), '#5d6470', 'opacity=".4"')}${path('M508 676H568L560 738H516Z', '#d8483a')}${path('M544 676H568L560 738H546Z', '#ad3128')}${oval(538, 676, 30, 8, '#7a2019')}${line('M508 676Q538 632 568 676', '#6b6e75', 3)}
    ${path('M430 604L520 620L522 626L430 612Z', '#5d6470', 'opacity=".35"')}${line('M430 440V608', '#f4f1ea', 7)}${[450, 478, 506, 534, 562, 590].map((y) => rect(426.5, y, 7, 14, '#d2412f')).join('')}`);
}

// --- things in shop letters -----------------------------------------------------------------------------
function boots() {
  const boot = (dark) => { const [a, b, c, d] = dark ? ['#8a5430', '#5c351d', '#4a2a18', '#a86d42'] : ['url(#hide)', '#744425', '#5a331d', '#cf9563']; return `
    ${path('M34 356C28 380 30 398 38 402L210 402L232 396L380 402C440 404 508 402 528 384C536 374 532 360 526 350Z', '#2d2b2c')}${Array.from({ length: 11 }, (_, i) => rect(48 + i * 42 + (i > 3 ? 14 : 0), 396, 24, 13, '#1d1b1c', 'rx="3"')).join('')}
    ${path('M32 336C30 352 31 364 36 372L228 372C300 374 420 380 500 374C524 370 534 358 526 338Z', '#e4d8c4')}${line('M36 358H522', '#c5b69d', 2)}
    ${path('M104 34C92 90 94 140 88 190C82 240 40 280 34 344L524 346C530 312 512 286 470 270C424 254 384 244 346 214C314 188 292 150 284 104C280 80 278 60 276 40C220 22 160 20 104 34Z', a)}
    ${path('M148 344L524 346C529 320 518 298 492 280C440 300 330 306 230 302L150 299Z', '#3b2415', 'opacity=".22"')}
    ${path('M390 344C388 312 402 280 436 258C494 276 532 300 524 346Z', b)}${path('M412 292C432 272 456 272 484 286C460 284 436 286 412 292Z', d, 'opacity=".8"')}
    ${path('M34 344C38 296 66 262 80 226C116 226 142 246 150 280C156 304 152 326 150 344Z', b)}
    ${path('M284 104C292 150 314 188 346 214C330 226 312 226 296 214C262 188 244 146 236 98C232 74 230 54 228 32C246 34 262 36 276 40C278 60 280 80 284 104Z', c)}
    ${path('M248 30C262 10 290 12 296 34C300 70 304 104 318 138L346 214C314 190 292 150 284 104C280 80 278 60 276 40Z', '#93592f')}
    ${path('M98 52C94 36 100 20 118 17C168 6 220 10 262 26C274 30 278 42 272 54C220 38 160 36 98 52Z', '#3a3a3c')}${line('M110 31C160 18 214 20 264 36', '#6a6a6e', 3)}
    ${path('M98 62C76 60 70 32 82 14C88 6 100 8 102 18C90 26 90 42 102 52Z', '#c8392f')}
    ${line('M160 340C164 300 158 262 136 236C120 218 100 213 86 213M382 340C380 306 394 272 428 250', '#e9c9a0', 2, 'stroke-dasharray="6 5" opacity=".85"')}${line('M222 40C228 100 240 156 270 194C292 220 330 236 372 246', '#e9c9a0', 2, 'stroke-dasharray="6 5" opacity=".85"')}
    ${line('M120 76C112 124 114 160 106 202', d, 7, 'opacity=".35" stroke-linecap="round"')}
    ${[[238, 60, 290, 52], [244, 92, 298, 86], [252, 122, 304, 118], [264, 150, 316, 148], [280, 176, 330, 176], [302, 200, 348, 204]].map(([x1, y1, x2, y2], i, l) => { const n = l[i + 1]; return (n ? line(`M${x1} ${y1}L${n[2]} ${n[3]}M${x2} ${y2}L${n[0]} ${n[1]}`, i % 2 ? '#b32d26' : '#cf3d33', 7.5, 'stroke-linecap="round"') : line(`M${x1} ${y1}L${x2} ${y2}`, '#cf3d33', 7.5, 'stroke-linecap="round"')) + oval(x1, y1, 6, 6, '#d8b15c') + oval(x1, y1, 2.5, 2.5, '#4a2a18'); }).join('')}
    ${line('M264 54C300 20 344 30 338 56C334 74 296 66 268 56M266 54C236 28 204 52 214 70C222 84 250 70 266 56', '#cf3d33', 7, 'stroke-linecap="round"')}${line('M268 58C286 84 288 108 280 128M262 58C258 84 262 100 256 116', '#b32d26', 6, 'stroke-linecap="round"')}${oval(266, 55, 9, 8, '#b32d26')}`; };
  return drawing(1200, 720, `${fade('hide', '#b87748', '#8a5330')}<filter id="s1" x="-10%" y="-60%" width="120%" height="220%"><feGaussianBlur stdDeviation="9"/></filter>`, `${rect(0, 0, 1200, 720, '#dcd2bd')}
    ${path('M140 540L900 540C1010 548 1060 562 1010 574C880 590 420 588 280 578C170 572 122 552 140 540Z', '#a9987a', 'opacity=".75" filter="url(#s1)"')}
    <g transform="translate(120 122) scale(1.04)">${boot(true)}</g>
    ${path('M420 600L1010 598C1090 606 1130 620 1080 630C920 640 520 640 440 626C410 618 404 608 420 600Z', '#8f7f64', 'opacity=".55" filter="url(#s1)"')}
    <g transform="translate(430 132) scale(1.18)">${boot(false)}</g>`);
}

function lamp() {
  return drawing(1200, 720, `${fade('red', '#d9553c', '#8f2a1d', 'x1="0" y1="0" x2="1" y2="0"')}<linearGradient id="ray" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe3a6"/><stop offset="1" stop-color="#f0b765" stop-opacity=".28"/></linearGradient>${fade('stem', '#e6c37a', '#96702f', 'x1="0" y1="0" x2="1" y2="0"')}${fade('shelf', '#a4754a', '#875a36')}${fade('cup', '#e9e2d4', '#b9ae9a', 'x1="0" y1="0" x2="1" y2="0"')}<filter id="b" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="16"/></filter><filter id="b2" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="6"/></filter><clipPath id="up"><rect width="1200" height="566"/></clipPath>`, `
    ${rect(0, 0, 1200, 720, '#2e4a46')}
    <g clip-path="url(#up)">${path('M420 300L780 300L1010 600L190 600Z', 'url(#ray)', 'opacity=".55" filter="url(#b)"')}${path('M452 300L748 300L880 600L320 600Z', 'url(#ray)', 'opacity=".75" filter="url(#b)"')}</g>
    ${rect(0, 566, 1200, 44, 'url(#shelf)')}${rect(0, 566, 1200, 7, '#c4925f')}${rect(0, 610, 1200, 40, '#1e3431', 'filter="url(#b2)"')}${line('M80 588C300 582 420 594 640 588S1000 582 1160 590M120 600C360 596 700 604 1080 599', '#74492a', 1.6, 'opacity=".6"')}
    ${oval(600, 569, 330, 9, '#ffe2a6', 'opacity=".85" filter="url(#b2)"')}
    
    ${path('M508 552C508 542 556 536 600 536S692 542 692 552V566H508Z', 'url(#red)')}${oval(600, 550, 92, 12, '#e2694f')}${rect(591, 320, 18, 228, 'url(#stem)')}${oval(600, 547, 20, 5, '#b98f46')}
    ${path('M398 306C402 178 498 112 600 112S798 178 802 306Z', 'url(#red)')}${path('M430 282C440 200 506 144 570 134C512 162 470 216 462 284Z', '#f08d73', 'opacity=".75"')}${path('M398 306C398 298 802 298 802 306L804 316C740 324 460 324 396 316Z', '#6f1f16')}${path('M412 314C470 322 730 322 788 314C730 330 470 330 412 314Z', '#fff0c8')}${rect(584, 92, 32, 24, 'url(#stem)', 'rx="6"')}
    ${line('M690 562C740 568 800 540 850 566', '#1b2c2a', 5)}
    ${path('M842 540H1056V566H842Z', '#d8cbb0')}${path('M842 540H1056V546H842Z', '#efe6d2')}${path('M836 512H1040L1040 540H836Z', '#b9803b')}${path('M836 512H862V540H836Z', '#8e5e27')}${path('M856 490H1030V512H856Z', '#4f7383')}${path('M856 490H876V512H856Z', '#3a5866')}${line('M890 501H996', '#e6dcc4', 2.4)}
    ${path('M210 476C210 540 224 566 250 566H314C340 566 352 540 352 476Z', 'url(#cup)')}${oval(281, 476, 71, 11, '#cfc4b0')}${oval(281, 478, 62, 8, '#4a2f20')}${line('M352 492C392 486 392 540 344 540', '#a89d89', 11)}${path('M300 566H380L400 571H300Z', '#5a3a1e', 'opacity=".45" filter="url(#b2)"')}${line('M262 452C250 432 276 420 264 398M296 454C286 436 310 424 300 402', '#e8dcc2', 4, 'opacity=".35" stroke-linecap="round"')}`);
}

function jacket() {
  return drawing(800, 800, `${fade('y', '#f7c93f', '#e8ac21')}${fade('ys', '#e6a81f', '#cf8c12')}<filter id="sh" x="-20%" y="-20%" width="150%" height="150%"><feGaussianBlur stdDeviation="8"/></filter>`, `${rect(0, 0, 800, 800, '#9fb6bd')}
    <g transform="translate(26 24)" opacity=".5" filter="url(#sh)">${path('M300 150C340 100 460 100 500 150L560 196C610 220 640 270 660 350L708 600L630 622L592 470L600 700H200L208 470L170 622L92 600L140 350C160 270 190 220 240 196Z', '#5f7a84')}</g>
    ${line('M400 118V84C400 60 432 58 432 40C432 22 402 20 398 38', '#8a8f94', 7, 'stroke-linecap="round"')}${path('M250 196C300 160 360 128 400 118C440 128 500 160 550 196L546 206C480 170 440 152 400 146C360 152 320 170 254 206Z', '#b98a58')}
    ${path('M240 196C190 220 160 270 140 350L92 600C112 614 146 624 170 622L214 440L262 300Z', 'url(#y)')}${path('M214 440L170 622C160 623 150 622 140 619L190 420L240 300L262 300Z', '#cf8c12', 'opacity=".55"')}
    ${path('M560 196C610 220 640 270 660 350L708 600C688 614 654 624 630 622L586 440L538 300Z', 'url(#ys)')}${path('M586 440L630 622C640 623 650 622 660 619L612 420L560 300L538 300Z', '#b67508', 'opacity=".55"')}
    ${path('M92 600C112 614 146 624 170 622L177 592C150 594 118 584 98 570Z', '#d99a17')}${path('M708 600C688 614 654 624 630 622L623 592C650 594 682 584 702 570Z', '#bd7d0c')}
    ${path('M240 196C270 178 300 166 320 158H480C500 166 530 178 560 196C572 260 580 340 588 440L604 700C540 716 260 716 196 700L212 440C220 340 228 260 240 196Z', 'url(#y)')}
    ${path('M480 158C500 166 530 178 560 196C572 260 580 340 588 440L604 700C560 710 500 713 440 713C500 600 520 380 480 158Z', '#d99413', 'opacity=".45"')}
    ${line('M250 200C262 300 250 420 238 520M262 300C300 320 330 324 352 318M548 206C538 300 548 420 560 520M538 300C500 320 470 324 448 318', '#c98a10', 3, 'opacity=".75"')}${line('M230 560C250 600 246 650 236 690M310 560C318 610 312 660 306 704M566 560C548 600 552 650 562 690M500 580C492 620 494 670 500 706', '#c98a10', 5, 'opacity=".4" stroke-linecap="round"')}
    ${path('M288 168C300 112 350 92 400 92S500 112 512 168C520 206 490 236 452 244L400 250L348 244C310 236 280 206 288 168Z', '#e9ae24')}${path('M322 176C330 136 364 122 400 122S470 136 478 176C482 206 452 226 400 232C348 226 318 206 322 176Z', '#7d5510')}${path('M334 190C350 214 372 224 400 226C428 224 450 214 466 190C470 210 444 228 400 232C356 228 330 210 334 190Z', '#2f4c47')}
    ${path('M348 244L400 250L452 244C446 270 430 284 414 288H386C370 284 354 270 348 244Z', '#f4c53a')}
    ${path('M384 286H418V706H384Z', '#e5aa22')}${line('M401 288V706', '#8c6212', 4, 'stroke-dasharray="4 4"')}${line('M384 286V706M418 286V706', '#c98a10', 2)}${rect(396, 296, 10, 26, '#3c4a4a', 'rx="3"')}
    ${[330, 420, 510, 600].map((y) => oval(411, y, 5, 5, '#5c6b6c')).join('')}
    ${path('M262 396L356 384V500C330 512 290 512 262 502Z', '#eebb30', 'stroke="#c98a10" stroke-width="2"')}${path('M256 384L360 370V410L256 426Z', '#f8d158')}${line('M256 426L360 410', '#b67508', 3)}${path('M446 384L540 396V502C512 512 472 512 446 500Z', '#d99a17')}${path('M442 370L546 384V426L442 410Z', '#e9b02a')}${line('M442 410L546 426', '#a96c06', 3)}
    ${line('M352 246C346 290 350 320 344 350M448 246C454 290 450 320 456 350', '#2f4c47', 5, 'stroke-linecap="round"')}${oval(344, 356, 6, 10, '#2f4c47')}${oval(456, 356, 6, 10, '#2f4c47')}
    ${rect(478, 330, 48, 22, '#14532d', 'rx="3"')}${line('M486 341H518', '#f3eedd', 3)}${path('M196 700C260 716 540 716 604 700L603 682C540 698 260 698 197 682Z', '#cf8c12', 'opacity=".7"')}`);
}

// --- places ---------------------------------------------------------------------------------------------
function lisbon() {
  const W = 1200, H = 640, rand = rng(29), pick = (l) => l[Math.floor(rand() * l.length)];
  const mix = (a, b, t) => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('')}`;
  const HAZE = '#c4d3dc', walls = ['#f6efe2', '#f3d9b0', '#f0c9b4', '#e9dfd2', '#f7e7bd', '#dfe3df', '#eeb99c', '#f4eee6', '#c9d8dd'];
  const top = (x) => (x < 250 ? 206 - x * 0.22 : x < 420 ? 151 + (x - 250) * 0.1 : 168 + ((x - 420) / 420) ** 1.25 * 215);
  const house = (x, y, w, h, far) => {
    const c = pick(walls), f = (col) => mix(col, HAZE, far), shade = mix(f(c), '#6d6a86', 0.34), roof = f(pick(['#c9683f', '#bf5a36', '#d47a4c', '#b9603f'])), k = w * (0.2 + rand() * 0.08);
    let win = '';
    const cols = Math.max(2, Math.floor((w - k) / 15)), rows = Math.max(1, Math.floor((h - 10) / 21));
    for (let i = 0; i < cols; i += 1) for (let j = 0; j < rows; j += 1) { const wx = x + 5 + i * ((w - k - 8) / cols) + 1, wy = y - h + 9 + j * 20; win += rect(wx, wy, 5.4, 9.5, f(rand() > 0.12 ? '#5a6478' : '#e8c777')) + (rand() > 0.55 ? rect(wx - 1.6, wy + 9.5, 8.6, 1.8, f('#7a7f8c')) : ''); }
    const flat = rand() < 0.16;
    return `${rect(x, y - h, w, h + 40, f(c))}${rect(x + w - k, y - h, k, h + 40, shade)}${win}${flat ? rect(x - 1.5, y - h - 4, w + 3, 5, mix(f(c), '#ffffff', 0.4)) : path(poly([[x - 3, y - h + 1], [x + w + 3, y - h + 1], [x + w - k * 0.7, y - h - 14], [x + 7, y - h - 14]]), roof) + path(poly([[x + w + 3, y - h + 1], [x + w - k * 0.7, y - h - 14], [x + w - k - 2, y - h + 1]]), mix(roof, '#5b3a4a', 0.35))}${rand() > 0.6 ? rect(x + w * 0.3, y - h - 22, 6, 13, f('#e9dfd2')) + rect(x + w * 0.3 - 1, y - h - 24, 8, 3, roof) : ''}`;
  };
  const tree = (x, y, k, c) => `${oval(x, y, 15 * k, 13 * k, c)}${oval(x + 11 * k, y + 4 * k, 12 * k, 10 * k, mix(c, '#24423c', 0.35))}${oval(x - 4 * k, y - 5 * k, 9 * k, 7 * k, mix(c, '#ffffff', 0.16))}`;
  let hill = '';
  for (let d = 0; d < 7; d += 1) {
    const list = [];
    for (let x = -30 + (d % 2) * 22; x < 800 + d * 16;) { const w = 38 + rand() * 34, y = top(x + w / 2) + 34 + d * 47 + rand() * 12; if (rand() < 0.1) list.push(tree(x + 14, y - 26, 1.1 + rand() * 0.6, mix('#5f8462', HAZE, 0.42 - d * 0.06))); else list.push(house(x, y, w, 44 + rand() * 34, Math.max(0, 0.5 - d * 0.085))); x += w - 2; }
    hill += list.join('');
  }
  const battlements = (x1, x2, y) => { let o = rect(x1, y, x2 - x1, 40, '#d6c4ac'); for (let x = x1; x < x2 - 4; x += 12) o += rect(x, y - 7, 7, 8, '#d6c4ac'); return o; };
  const castle = `${tree(96, 176, 1.6, '#8fa796')}${tree(330, 142, 1.5, '#8fa796')}${tree(364, 150, 1.2, '#9ab0a0')}${battlements(120, 306, 142)}${battlements(140, 178, 108)}${rect(166, 101, 12, 80, '#a99c96')}${battlements(238, 282, 96)}${rect(269, 90, 13, 90, '#a99c96')}${line('M260 88V62', '#8b8790', 2)}${path('M260 62L284 68L260 75Z', '#c5523f')}`;
  const church = `${rect(482, 128, 78, 80, '#f4ede2')}${rect(542, 128, 18, 80, '#b9b4bd')}${path('M476 130L521 104L566 130Z', '#cf7c55')}${[474, 548].map((x) => `${rect(x, 92, 22, 118, '#f7f1e6')}${rect(x + 15, 92, 7, 118, '#bcb6bf')}${path(`M${x - 2} 93Q${x + 11} 58 ${x + 24} 93Z`, '#e3dccf')}${line(`M${x + 11} 74V60M${x + 7} 65H${x + 15}`, '#7d7a88', 1.6)}${rect(x + 5, 102, 7, 14, '#6a7186', 'rx="3.500"')}`).join('')}${rect(512, 146, 16, 26, '#6a7186', 'rx="8"')}${oval(520, 130, 5, 5, '#6a7186')}`;
  // the tram, seen from the side with a little of its front
  const tx = 640, ty = 414;
  const person = (x, y, c, hair) => `${path(`M${x - 13} ${y + 34}C${x - 13} ${y + 14} ${x - 8} ${y + 11} ${x} ${y + 11}S${x + 13} ${y + 14} ${x + 13} ${y + 34}Z`, c)}${oval(x, y, 7.5, 9, '#d8a583')}${path(`M${x - 8} ${y}C${x - 9} ${y - 13} ${x + 9} ${y - 13} ${x + 8} ${y}C${x + 5} ${y - 5} ${x - 4} ${y - 5} ${x - 8} ${y}Z`, hair)}`;
  const tram = `${path(`M${tx + 6} ${ty + 172}L${tx + 392} ${ty + 172}L${tx + 470} ${ty + 192}L${tx + 60} ${ty + 192}Z`, '#5b5668', 'opacity=".45"')}
    ${line(`M${tx + 172} ${ty - 8}L${tx + 60} ${ty - 78}`, '#3b3a44', 3)}${line(`M${tx + 160} ${ty - 6}h54`, '#3b3a44', 6)}
    ${path(`M${tx + 14} ${ty + 6}C${tx + 26} ${ty - 10} ${tx + 46} ${ty - 14} ${tx + 70} ${ty - 14}H${tx + 310}C${tx + 344} ${ty - 14} ${tx + 372} ${ty - 8} ${tx + 386} ${ty + 6}Z`, '#e9e4da')}${path(`M${tx + 300} ${ty - 14}C${tx + 344} ${ty - 14} ${tx + 372} ${ty - 8} ${tx + 386} ${ty + 6}H${tx + 322}Z`, '#bdb8b8')}
    ${rect(tx, ty + 4, 330, 12, '#f8f3e8')}${path(`M${tx + 330} ${ty + 4}H${tx + 394}V${ty + 16}H${tx + 330}Z`, '#c9c3bd')}
    ${rect(tx + 6, ty + 16, 324, 72, '#7b5638')}${path(`M${tx + 330} ${ty + 16}H${tx + 388}V${ty + 88}H${tx + 330}Z`, '#5b3e2a')}
    <clipPath id="tw"><rect x="${tx + 16}" y="${ty + 22}" width="304" height="58"/></clipPath><g clip-path="url(#tw)">${rect(tx, ty + 16, 330, 72, '#a9c6cf')}${rect(tx, ty + 66, 330, 20, '#8a6a4a')}${person(tx + 62, ty + 44, '#a9483a', '#3c2c26')}${person(tx + 126, ty + 48, '#4c6f86', '#8a6a4a')}${person(tx + 236, ty + 44, '#d8b25c', '#2c2527')}${path(`M${tx + 20} ${ty + 16}l34 0l-44 72h-34zM${tx + 190} ${ty + 16}l22 0l-44 72h-22z`, '#ffffff', 'opacity=".32"')}</g>
    ${[16, 76, 136, 196, 256, 316].map((x) => rect(tx + x - 3, ty + 16, 7, 72, '#e9b521')).join('')}${rect(tx + 6, ty + 78, 324, 10, '#e9b521')}
    ${path(`M${tx + 338} ${ty + 24}H${tx + 382}V${ty + 72}H${tx + 338}Z`, '#7f9ba6')}${path(`M${tx + 350} ${ty + 24}h16l-14 48h-14v-10z`, '#ffffff', 'opacity=".25"')}${person(tx + 362, ty + 48, '#2f3f55', '#33353d').replaceAll('/>', ' opacity=".8"/>')}
    ${rect(tx, ty + 88, 330, 66, 'url(#tram)')}${path(`M${tx + 330} ${ty + 88}H${tx + 394}V${ty + 146}C${tx + 394} ${ty + 151} ${tx + 390} ${ty + 154} ${tx + 384} ${ty + 154}H${tx + 330}Z`, '#cc8f12')}
    ${rect(tx, ty + 98, 330, 5, '#fbf3df')}${rect(tx + 330, ty + 98, 64, 5, '#dcd0b4')}${words(tx + 160, ty + 135, '28', 26, '#5a3b0c', 'font-weight="700" text-anchor="middle"')}${oval(tx + 362, ty + 122, 12, 12, '#6e5312')}${oval(tx + 362, ty + 122, 8.5, 8.5, '#fff1c4')}${rect(tx + 336, ty + 4, 52, 13, '#20242c')}${words(tx + 362, ty + 14, 'Graça', 11, '#ffd98a', 'text-anchor="middle"')}
    ${rect(tx + 20, ty + 154, 350, 9, '#3c3a42')}${[84, 128, 246, 290].map((x) => `${oval(tx + x, ty + 163, 14, 14, '#2c2b32')}${oval(tx + x, ty + 163, 6, 6, '#7d7b84')}`).join('')}${rect(tx + 386, ty + 146, 16, 7, '#3c3a42')}`;
  let tiles = '';
  for (let y = 210; y < 560; y += 30) for (let x = 0; x < 180; x += 30) tiles += `M${x + 15} ${y + 3}L${x + 27} ${y + 15}L${x + 15} ${y + 27}L${x + 3} ${y + 15}ZM${x} ${y}h5l-5 5zM${x + 30} ${y + 30}h-5l5 -5z`;
  const balcony = (x, y) => `${rect(x, y, 54, 92, '#f3ece0')}${rect(x + 6, y + 6, 42, 86, '#4c5d6e')}${rect(x + 26, y + 6, 2.4, 86, '#f3ece0')}${path(`M${x + 8} ${y + 8}h18v40z`, '#ffffff', 'opacity=".25"')}${rect(x - 10, y + 90, 76, 6, '#8f8a8c')}${Array.from({ length: 12 }, (_, i) => rect(x - 8 + i * 6.4, y + 58, 1.8, 33, '#2d3138')).join('')}${rect(x - 10, y + 55, 76, 4, '#2d3138')}`;
  const corner = `${path('M0 60H196V640H0Z', '#d9e2e4')}${rect(0, 208, 180, 360, '#dfe8ec')}${path(tiles, '#4a7fa5', 'opacity=".75"')}${path('M180 60H222V600H180Z', '#8c93a5')}${rect(0, 190, 184, 18, '#f3ece0')}${rect(0, 40, 206, 22, '#f3ece0')}${path('M206 40L232 52V66L206 62Z', '#a7a3ab')}${balcony(24, 232)}${balcony(106, 232)}${balcony(24, 400)}${rect(104, 402, 62, 200, '#f3ece0')}${rect(112, 410, 46, 192, '#2f6350')}${rect(118, 420, 15, 70, '#3b7862')}${rect(137, 420, 15, 70, '#3b7862')}${oval(152, 512, 2.5, 2.5, '#e4c16a')}
    ${[[30, 288, '#c5523f'], [48, 290, '#cf7c90']].map(([x, y, c]) => `${oval(x, y, 9, 6, '#5d8a5a')}${oval(x - 3, y - 4, 3, 3, c)}${oval(x + 4, y - 3, 3, 3, c)}`).join('')}${line('M222 262H262Q276 262 276 276', '#2d3138', 4)}${path('M266 276H286L282 304H270Z', '#f8eec9')}${path('M262 276L276 264L290 276Z', '#2d3138')}`;
  let cobbles = '';
  for (let y = 548; y < 640; y += 9 + (y - 540) * 0.05) for (let x = -20 + rand() * 20; x < 1200; x += 20 + rand() * 10) cobbles += `M${r(x)} ${r(y)}h${r(9 + rand() * 6)}`;
  return drawing(W, H, `${fade('sky', '#79b0d6', '#d6e6ea')}${fade('river', '#9cc3d3', '#5f97b3')}${fade('road', '#c4b7ac', '#a5988f')}${fade('tram', '#f7c833', '#eaae14')}${glow('sun', '#fff3cf', 0.95)}<filter id="c" x="-10%" y="-40%" width="120%" height="180%"><feGaussianBlur stdDeviation="7 3"/></filter>`, `
    ${rect(0, 0, W, 330, 'url(#sky)')}${oval(330, 60, 520, 230, 'url(#sun)')}<g filter="url(#c)">${[[640, 78, 260, 16], [760, 92, 260, 12], [960, 50, 220, 13]].map(([x, y, w, h]) => path(curve([[x, y], [x + w * 0.25, y - h], [x + w * 0.6, y - h * 0.7], [x + w, y], [x + w * 0.5, y + h * 0.4]], true), '#ffffff', 'opacity=".8"')).join('')}</g>
    ${path(poly([...rough([[560, 286], [700, 262], [830, 270], [960, 250], [1100, 266], [1220, 256]], 0.08, 61), [1220, 304], [560, 304]]), '#a9bccb')}${rect(560, 298, 660, 200, 'url(#river)')}
    ${[850, 1056].map((x) => rect(x, 196, 7, 110, '#c98474') + rect(x + 13, 196, 7, 110, '#c98474') + rect(x, 214, 20, 4, '#c98474') + rect(x, 244, 20, 4, '#c98474')).join('')}${rect(560, 276, 660, 5, '#c98474')}${line('M640 276Q780 268 860 198Q960 340 1066 198Q1140 268 1230 276', '#c98474', 2)}${Array.from({ length: 34 }, (_, i) => { const x = 880 + i * 5.4, t = (x - 860) / 206, y = 198 + 4 * t * (1 - t) * 71; return line(`M${r(x)} ${r(y)}V276`, '#c98474', 0.7); }).join('')}
    ${Array.from({ length: 40 }, () => { const t = rand(); return rect(620 + rand() * 600, 306 + t * 110, 16 + t * 60, 1.4 + t, rand() > 0.35 ? '#eaf5f6' : '#4a87a6', 'opacity=".5"'); }).join('')}${path('M930 356L936 312L960 352Z', '#fdfaf2')}${path('M928 356L918 350L928 322Z', '#e6e1d8')}${path('M910 358H966L956 368H920Z', '#7a4a38')}
    ${castle}${church}${rect(200, 400, 640, 130, '#b9a79b')}${hill}
    ${Array.from({ length: 13 }, (_, i) => tree(236 + i * 34 + rand() * 12, 514 - i * 1.3 - rand() * 8, 1.25 + rand() * 0.5, ['#5f8a5c', '#4f7a58', '#74975f'][i % 3])).join('')}
    ${path('M-10 566L1210 520V650H-10Z', 'url(#road)')}${path('M210 508L1210 470V526L210 566Z', '#d3c7b8')}${path('M210 508L1210 470V480L210 519Z', '#f3ebdd')}${Array.from({ length: 21 }, (_, i) => line(`M${250 + i * 48} ${r(517.5 - i * 1.82)}V${r(564 - i * 1.92)}`, '#b9ab9b', 1.4)).join('')}${path('M210 566L1210 526V534L210 576Z', '#a29386')}${path('M180 600L222 566L620 556L470 640H180Z', '#6f667a', 'opacity=".35"')}${line(cobbles, '#8f8279', 1.6, 'opacity=".6"')}
    ${line('M200 600L1210 590M200 632L1210 612', '#6b6870', 4)}${line('M200 598L1210 588M200 630L1210 610', '#d9d7d8', 1.4)}
    ${line('M210 330Q520 352 760 334T1210 300M210 338Q520 366 720 336', '#4b4c57', 1.6, 'opacity=".7"')}${tram}${corner}`);
}

function train() {
  const W = 1200, H = 560, DECK = 296, rand = rng(43), base = (m, y) => poly([...m, [m.at(-1)[0], y], [m[0][0], y]]);
  const far = rough([[-20, 250], [90, 190], [180, 226], [290, 140], [380, 196], [470, 172], [590, 236], [720, 160], [820, 204], [930, 130], [1040, 206], [1220, 170]], 0.2, 151), mid = rough([[-20, 300], [120, 276], [260, 320], [430, 292], [600, 336], [780, 300], [960, 330], [1220, 270]], 0.16, 157);
  const stars = Array.from({ length: 90 }, () => oval(rand() * W, rand() * 190, 0.6 + rand() * 1.1, 0.6 + rand() * 1.1, '#fdf3da', `opacity="${r(0.35 + rand() * 0.6)}"`)).join('');
  const RW = 120, gapW = 98;
  let arches = '', stones = '';
  for (let x = -60; x < W + 60; x += RW) {
    const a = x + (RW - gapW) / 2, b = a + gapW, sy = DECK + 82;
    arches += `M${a} 480V${sy}A${gapW / 2} ${gapW / 2} 0 0 1 ${b} ${sy}V480Z`;
  }
  for (let y = DECK + 26; y < 474; y += 11) stones += `M0 ${y}H${W}`;
  const bridge = `<mask id="arch"><rect width="1200" height="560" fill="#fff"/><path d="${arches}" fill="#000"/></mask><g mask="url(#arch)">${rect(0, DECK + 14, W, 168, 'url(#stone)')}${line(stones, '#20294a', 1, 'opacity=".45"')}</g>${Array.from({ length: 12 }, (_, i) => { const a = -60 + i * RW + 11, sy = DECK + 82; return path(`M${a + gapW} 476V${sy}A${gapW / 2} ${gapW / 2} 0 0 0 ${a + gapW / 2} ${sy - gapW / 2}A${gapW / 2 - 6} ${gapW / 2 + 4} 0 0 1 ${a + gapW - 13} ${sy + 4}V476Z`, '#7384b4', 'opacity=".35"') + line(`M${a} ${sy}A${gapW / 2} ${gapW / 2} 0 0 1 ${a + gapW} ${sy}`, '#8291be', 3, 'opacity=".5"'); }).join('')}${rect(0, DECK + 6, W, 13, '#56648f')}${rect(0, DECK + 6, W, 3, '#93a2cb')}${rect(0, DECK + 19, W, 5, '#1b2444', 'opacity=".6"')}`;
  // coaches run to the right behind the engine
  const y0 = DECK - 54, CW = 196;
  const coach = (x, kind) => {
    let win = '';
    for (let i = 0; i < 9; i += 1) {
      const wx = x + 13 + i * 19.6, lit = kind === 'dining' || rand() > 0.28;
      win += rect(wx, y0 + 13, 13.5, 17, lit ? 'url(#win)' : '#26335c', 'rx="2"');
      if (lit && kind !== 'dining' && rand() > 0.45) win += rect(wx, y0 + 13, 13.5, 4 + rand() * 8, '#c98b52', 'rx="1.500"');
      if (kind === 'dining' && i % 3 !== 2) win += oval(wx + 5 + (i % 2) * 3, y0 + 21, 2.8, 3.4, '#5a3216') + path(`M${wx + 1 + (i % 2) * 3} ${y0 + 30}q4 -8 8 0z`, '#5a3216');
      if (kind === 'dining' && i % 3 === 2) win += path(`M${wx + 3} ${y0 + 19}h7.500l-1.600 -4h-4.300z`, '#a24a2c');
    }
    return `${rect(x + 6, y0 + 42, CW - 12, 6, '#0d1428')}${[24, 42, 150, 168].map((d) => oval(x + d, y0 + 50, 6.5, 6.5, '#0d1428') + oval(x + d, y0 + 50, 2.4, 2.4, '#5b6892')).join('')}${path(`M${x} ${y0 + 6}Q${x + 4} ${y0 - 3} ${x + 14} ${y0 - 3}H${x + CW - 14}Q${x + CW - 4} ${y0 - 3} ${x + CW} ${y0 + 6}Z`, '#7c8cba')}${rect(x, y0 + 5, CW, 38, 'url(#coach)', 'rx="3"')}${rect(x, y0 + 34, CW, 3, '#e0b45e')}${win}${rect(x - 3, y0 + 9, 4, 32, '#0d1428')}`;
  };
  let cars = '';
  [-160, 40, 240, 440, 640].forEach((x, i) => { cars += coach(x, i === 3 ? 'dining' : 'sleep'); });
  const ex = 840;
  const engine = `${rect(ex + 6, y0 + 42, 196, 7, '#0d1428')}${[26, 50, 150, 174].map((d) => oval(ex + d, y0 + 50, 7.5, 7.5, '#0d1428') + oval(ex + d, y0 + 50, 2.8, 2.8, '#5b6892')).join('')}${path(`M${ex} ${y0 - 2}H${ex + 168}C${ex + 196} ${y0 + 2} ${ex + 214} ${y0 + 22} ${ex + 220} ${y0 + 43}H${ex}Z`, 'url(#eng)')}${path(`M${ex} ${y0 - 2}H${ex + 168}C${ex + 178} ${y0} ${ex + 186} ${y0 + 4} ${ex + 192} ${y0 + 8}H${ex}Z`, '#e0705a', 'opacity=".55"')}${path(`M${ex + 168} ${y0 + 6}C${ex + 184} ${y0 + 8} ${ex + 196} ${y0 + 16} ${ex + 202} ${y0 + 24}H${ex + 172}Z`, '#ffd894')}${rect(ex + 148, y0 + 8, 13, 16, '#ffd894', 'rx="2"')}${rect(ex, y0 + 32, 217, 3, '#f0d8b0')}${[20, 44, 68, 92, 116].map((d) => rect(ex + d, y0 + 10, 16, 12, '#6d1f1c', 'rx="1.500"')).join('')}${line(`M${ex + 40} ${y0 - 2}l14 -13h30M${ex + 54} ${y0 - 15}l-10 -8h44`, '#8b9ac6', 2)}${oval(ex + 213, y0 + 36, 4, 4, '#fff6d8')}`;
  const wire = `${line(`M0 ${y0 - 23}H${W}`, '#8b9ac6', 1.2, 'opacity=".7"')}${[70, 370, 670, 970, 1180].map((x) => line(`M${x} ${DECK + 6}V${y0 - 40}M${x} ${y0 - 34}h26M${x} ${y0 - 28}l22 5`, '#4a5882', 3)).join('')}`;
  const scene = `${path(base(far, 420), 'url(#mA)')}${shaded(far, 420, 'url(#mD)', 33)}${path(base(mid, 480), 'url(#mB)')}`;
  let glints = '';
  for (let i = 0; i < 46; i += 1) { const t = rand(); glints += rect(150 + rand() * 90 - t * 30, 474 + t * 80, 14 + t * 70, 1.6 + t, '#f2e4c0', `opacity="${r(0.55 - t * 0.2)}"`); }
  for (let i = 0; i < 60; i += 1) { const t = rand(); glints += rect(rand() * W, 474 + t * 80, 14 + t * 60, 1.4 + t, rand() > 0.5 ? '#7f93c8' : '#0f1a38', 'opacity=".4"'); }
  let pines = '';
  [[18, 566, 190], [66, 576, 150], [104, 580, 112], [1180, 570, 230], [1130, 580, 176], [1084, 584, 130], [1046, 586, 96]].forEach(([x, y, h], i) => { pines += pine(x, y, h, i % 2 ? '#0c142b' : '#101a36', 500 + i); });
  return drawing(W, H, `${fade('n', '#101d43', '#4d649f')}${fade('mA', '#5f75ad', '#7489bb')}${fade('mB', '#33467c', '#445a92')}<linearGradient id="mD" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c3f78" stop-opacity=".65"/><stop offset="1" stop-color="#2c3f78" stop-opacity="0"/></linearGradient>${fade('stone', '#4a5784', '#2a3560')}${fade('coach', '#2f4384', '#1f2e62')}${fade('eng', '#c04a3a', '#7d2826')}${fade('win', '#ffe0a0', '#f3ad58')}${fade('lake', '#3f558f', '#16234a')}${glow('halo', '#f6e7c2', 0.55)}${glow('head', '#fff0c0', 0.9)}<linearGradient id="ray" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ffefbe" stop-opacity=".75"/><stop offset="1" stop-color="#ffefbe" stop-opacity="0"/></linearGradient><filter id="mist" x="-10%" y="-80%" width="120%" height="260%"><feGaussianBlur stdDeviation="16"/></filter><filter id="rip" x="0" y="0" width="100%" height="100%" filterUnits="userSpaceOnUse"><feTurbulence type="fractalNoise" baseFrequency=".008 .12" numOctaves="2" seed="7"/><feDisplacementMap in="SourceGraphic" scale="18" xChannelSelector="R" yChannelSelector="G"/></filter><clipPath id="low"><rect y="468" width="1200" height="92"/></clipPath>`, `
    ${rect(0, 0, W, 440, 'url(#n)')}${stars}${oval(196, 92, 150, 150, 'url(#halo)')}${oval(196, 92, 34, 34, '#fbf0d2')}${oval(186, 84, 7, 6, '#e6d6b0', 'opacity=".7"')}${oval(206, 100, 9, 7, '#e6d6b0', 'opacity=".6"')}${oval(204, 80, 4, 4, '#e6d6b0', 'opacity=".6"')}
    ${scene}${rect(-20, 398, 1240, 50, '#8fa3d6', 'opacity=".55" filter="url(#mist)"')}${path(`${curve([[-20, 462], [180, 440], [420, 452], [700, 438], [960, 454], [1220, 436]])}L1220 500L-20 500Z`, '#1c2849')}
    ${rect(0, 468, W, 100, 'url(#lake)')}<g clip-path="url(#low)"><g filter="url(#rip)" opacity=".7"><g transform="matrix(1 0 0 -.62 0 758)">${bridge}</g><g transform="matrix(1 0 0 -.62 0 700)">${cars}${engine}</g></g></g>${glints}
    ${bridge}${wire}${cars}${path(`M${ex + 214} ${y0 + 33}L1240 ${y0 + 2}V${DECK + 10}L${ex + 214} ${y0 + 40}Z`, 'url(#ray)')}${engine}${oval(ex + 214, y0 + 36, 22, 22, 'url(#head)')}
    ${path(`${curve([[-20, 520], [80, 530], [180, 566]])}L-20 570Z`, '#0c142b')}${path(`${curve([[980, 570], [1080, 540], [1220, 522]])}L1220 570Z`, '#0c142b')}${pines}`);
}

// --- family ---------------------------------------------------------------------------------------------
function lunch() {
  const W = 1200, H = 800, rand = rng(61), SX = 9, SY = 13;
  const drop = (d, more = '') => path(d, '#3d2413', `opacity=".32" transform="translate(${SX} ${SY})" ${more}`);
  const disc = (x, y, a, fill) => oval(x + SX, y + SY, a, a, '#3d2413', 'opacity=".32"') + oval(x, y, a, a, fill);
  const leaf = (x, y, l, turn, c, w = 0.3) => `<path d="M0 0C${r(l * 0.3)} ${r(-l * w)} ${r(l * 0.8)} ${r(-l * w)} ${l} 0C${r(l * 0.8)} ${r(l * w)} ${r(l * 0.3)} ${r(l * w)} 0 0Z" fill="${c}" transform="translate(${r(x)} ${r(y)}) rotate(${r(turn)})"/>`;
  const fish = (x, y, t) => `<g transform="translate(${x} ${y}) rotate(${t})">${path('M-46 0C-34 -22 14 -26 44 -8C52 -3 52 4 44 9C14 24 -34 20 -46 0Z', '#e58a5f')}${path('M-46 0C-34 -22 14 -26 44 -8C20 -14 -20 -12 -46 0Z', '#f2ab83')}${line('M-26 -12Q-18 0 -26 11M-8 -16Q2 0 -8 15M12 -16Q22 -1 12 15', '#c96d45', 2.4)}</g>`;
  const potato = (x, y, k = 1) => oval(x + 2, y + 3, 15 * k, 12 * k, '#a87a2c', 'opacity=".5"') + oval(x, y, 15 * k, 12 * k, '#eec868') + oval(x - 4 * k, y - 4 * k, 7 * k, 4 * k, '#f8e19a');
  const greens = (x, y, a, n) => Array.from({ length: n }, () => { const t = rand() * 360, d = Math.sqrt(rand()) * a; return leaf(x + Math.cos(t) * d, y + Math.sin(t) * d, 20 + rand() * 14, rand() * 360, ['#5f8a4a', '#7da45a', '#3f6e42', '#a3bf6d'][Math.floor(rand() * 4)]); }).join('');
  const lemon = (x, y, a) => oval(x, y, a, a, '#f1cf4a') + oval(x, y, a * 0.82, a * 0.82, '#fbeea6') + Array.from({ length: 6 }, (_, i) => line(`M${x} ${y}L${r(x + Math.cos(i * 1.05) * a * 0.76)} ${r(y + Math.sin(i * 1.05) * a * 0.76)}`, '#f1cf4a', 1.8)).join('');
  const plate = (x, y, turn, food, rim) => `${disc(x, y, 96, '#f8f4ea')}${line(`M${x - 90} ${y}a90 90 0 1 0 180 0a90 90 0 1 0 -180 0`, rim, 4)}${oval(x, y, 66, 66, '#ece5d6')}${oval(x + 2, y + 3, 63, 63, '#f6f1e6')}<g transform="rotate(${turn} ${x} ${y})">${food}
    ${drop(`M${x - 132} ${y - 70}h7v52c0 8 3 12 3 20l2 66c0 8 -14 8 -14 0l2 -66c0 -8 -8 -10 -8 -22v-50h4v44h4z`)}${path(`M${x - 138} ${y - 72}h3v40h4v-40h4v40h4v-40h3v46c0 12 -6 14 -6 24l2 70c0 7 -12 7 -12 0l2 -70c0 -10 -6 -12 -6 -24z`, '#c9ccd2')}${drop(`M${x + 124} ${y - 74}c12 8 14 40 12 66h-6l2 78c0 7 -11 7 -11 0z`)}${path(`M${x + 122} ${y - 76}c13 8 15 42 12 68h-6l2 78c0 7 -11 7 -11 0z`, '#c9ccd2')}${path(`M${x + 122} ${y - 76}c5 8 7 42 5 68h-4z`, '#eef0f3')}</g>`;
  const glass = (x, y, c) => `${oval(x + SX + 6, y + SY + 6, 30, 30, '#3d2413', 'opacity=".22"')}${oval(x, y, 31, 31, '#dfe9ea', 'opacity=".75"')}${oval(x, y, 25, 25, c)}${path(`M${x - 20} ${y - 6}A21 21 0 0 1 ${x + 2} ${y - 20}A26 26 0 0 0 ${x - 20} ${y - 6}Z`, '#ffffff', 'opacity=".8"')}`;
  let boards = '';
  [0, 134, 268, 402, 536, 670, 804].forEach((y, i) => { boards += rect(0, y, W, 133, ['#b8855a', '#b27f54', '#bd8a5f', '#b07c50', '#ba875c', '#b48155'][i % 6]) + rect(0, y + 131, W, 4, '#7f5535'); for (let k = 0; k < 6; k += 1) { const gy = y + 14 + rand() * 106, gx = rand() * 800; boards += line(`M${r(gx)} ${r(gy)}q${r(80 + rand() * 80)} ${r(rand() * 12 - 6)} ${r(200 + rand() * 260)} ${r(rand() * 8 - 4)}`, '#956540', 1.6, 'opacity=".55"'); } });
  const flowers = [[0, -34, '#f4efe4'], [30, -14, '#e58a9b'], [22, 26, '#f4efe4'], [-14, 34, '#e9b53c'], [-36, 6, '#e58a9b'], [-26, -26, '#e9b53c'], [2, 2, '#f4efe4'], [46, 14, '#8fa6d0'], [-6, -58, '#8fa6d0'], [-52, -14, '#f4efe4']];
  const bunch = `${disc(604, 176, 50, '#4f7383')}${oval(604, 176, 40, 40, '#3a5866')}${Array.from({ length: 16 }, (_, i) => leaf(604, 176, 64 + rand() * 26, i * 22.5 + rand() * 12, i % 2 ? '#5f8a4a' : '#44713f', 0.2)).join('')}${flowers.map(([x, y, c]) => { const cx = 604 + x, cy = 176 + y; return Array.from({ length: 7 }, (_, i) => leaf(cx, cy, 19, i * 51.4 + x, c, 0.42)).join('') + oval(cx, cy, 5, 5, c === '#e9b53c' ? '#8a5a1c' : '#e9b53c'); }).join('')}`;
  const bread = `${drop('M440 330H716Q730 330 730 344V470Q730 484 716 484H440Q426 484 426 470V344Q426 330 440 330Z')}${path('M440 330H716Q730 330 730 344V470Q730 484 716 484H440Q426 484 426 470V344Q426 330 440 330Z', '#dcb27c')}${line('M440 362H716M440 398H716M440 440H716', '#c4965f', 2)}${oval(706, 354, 7, 7, '#b27f54')}
    ${drop('M452 408C450 366 482 350 548 352S640 372 640 410S604 462 548 462S454 450 452 408Z')}${path('M452 408C450 366 482 350 548 352S640 372 640 410S604 462 548 462S454 450 452 408Z', '#7a4524')}${path('M462 398C470 370 500 360 548 361S622 376 630 398C600 382 500 380 462 398Z', '#9c6034')}${line('M484 384L500 440M520 374L538 448M560 374L578 446M598 384L608 430', '#e4c294', 6, 'stroke-linecap="round" opacity=".85"')}
    ${[[668, 408, 8], [690, 424, 14]].map(([x, y, t]) => `<g transform="rotate(${t} ${x} ${y})">${drop(`M${x - 24} ${y - 48}h40q12 0 12 14v66q0 14 -12 14h-40q-12 0 -12 -14v-66q0 -14 12 -14z`)}${path(`M${x - 24} ${y - 48}h40q12 0 12 14v66q0 14 -12 14h-40q-12 0 -12 -14v-66q0 -14 12 -14z`, '#7a4524')}${path(`M${x - 22} ${y - 42}h36q9 0 9 10v60q0 10 -9 10h-36q-9 0 -9 -10v-60q0 -10 9 -10z`, '#b98352')}</g>`).join('')}`;
  const salad = `${disc(604, 646, 104, '#b7673f')}${oval(604, 646, 92, 92, '#8f4a2b')}${greens(604, 646, 74, 70)}${[[570, 610], [640, 632], [600, 680], [650, 676], [556, 660], [612, 634]].map(([x, y]) => oval(x + 2, y + 3, 15, 15, '#274a2c', 'opacity=".5"') + oval(x, y, 15, 15, '#cf4433') + oval(x - 4, y - 5, 4, 3, '#f0a08f')).join('')}${[[588, 646], [628, 602], [574, 690]].map(([x, y]) => oval(x, y, 17, 17, '#a9c27a') + oval(x, y, 13, 13, '#dbe6b4') + oval(x, y, 5, 5, '#c4d68e')).join('')}${line('M676 574L742 506', '#d8a56a', 13, 'stroke-linecap="round"')}`;
  const pot = `${disc(250, 420, 92, '#33434f')}${oval(250, 420, 80, 80, '#4b5f6d')}${oval(250, 420, 74, 74, '#7b5a24')}${rect(142, 404, 20, 34, '#33434f', 'rx="8"')}${rect(338, 404, 20, 34, '#33434f', 'rx="8"')}${[[218, 378], [256, 366], [292, 388], [206, 416], [244, 408], [282, 424], [222, 452], [260, 456], [298, 456], [236, 432]].map(([x, y], i) => potato(x, y, 1.1 + (i % 3) * 0.1)).join('')}${Array.from({ length: 26 }, () => leaf(196 + rand() * 110, 366 + rand() * 106, 8 + rand() * 6, rand() * 360, '#4d7a3e', 0.24)).join('')}`;
  const sauce = `${disc(938, 420, 50, '#f3eee2')}${oval(938, 420, 41, 41, '#efe3b4')}${Array.from({ length: 16 }, () => leaf(912 + rand() * 48, 396 + rand() * 48, 7, rand() * 360, '#5f8a4a', 0.26)).join('')}${path('M938 420C960 400 1000 372 1024 356L1032 364C1012 386 976 416 952 434Z', '#c9ccd2')}`;
  const meal = (x, y, k) => k === 0 ? fish(x - 6, y - 20, -14) + potato(x - 26, y + 26) + potato(x + 4, y + 34, 0.9) + greens(x + 38, y + 20, 14, 9) + lemon(x + 44, y - 22, 13) : k === 1 ? fish(x + 4, y + 18, 12) + potato(x - 30, y - 18) + potato(x - 2, y - 32, 0.9) + greens(x + 34, y - 20, 15, 10) : k === 2 ? greens(x - 16, y - 12, 26, 20) + potato(x + 32, y + 14) + potato(x + 14, y + 34, 0.95) + lemon(x - 22, y + 34, 13) : potato(x - 22, y + 4) + fish(x + 8, y - 14, -30) + greens(x + 24, y + 32, 14, 9);
  const napkin = (x, y, t, c) => `<g transform="rotate(${t} ${x} ${y})">${drop(`M${x} ${y}h78v94h-78z`)}${rect(x, y, 78, 94, c)}${path(`M${x + 52} ${y}h26v94h-26z`, '#1f2a33', 'opacity=".12"')}${line(`M${x + 7} ${y}v94`, '#ffffff', 2, 'opacity=".5"')}</g>`;
  return drawing(W, H, '<linearGradient id="light" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff2cf" stop-opacity=".26"/><stop offset="1" stop-color="#3d2413" stop-opacity=".07"/></linearGradient>', `
    ${boards}${drop('M404 0H800V800H404Z')}${rect(404, 0, 396, 800, '#e9e1cf')}${line('M420 0V800M428 0V800M784 0V800M776 0V800', '#6f8f9b', 3)}${line('M500 0V800M604 0V800M700 0V800', '#dcd2bc', 2)}
    ${napkin(66, 30, -8, '#6f8f9b')}${napkin(1046, 640, 6, '#6f8f9b')}
    ${plate(236, 144, -3, meal(236, 144, 0), '#6f8f9b')}${plate(236, 690, 183, meal(236, 690, 1), '#c9814f')}${plate(962, 150, 2, meal(962, 150, 2), '#c9814f')}${plate(962, 676, 178, meal(962, 676, 3), '#6f8f9b')}
    ${pot}${bunch}${bread}${salad}${sauce}${glass(380, 250, '#c7dce0')}${glass(392, 594, '#c7dce0')}${glass(816, 262, '#e6c66a')}${glass(812, 574, '#c7dce0')}${glass(1094, 420, '#e6c66a')}${lemon(1040, 470, 20)}${lemon(1060, 496, 16)}
    ${rect(0, 0, W, H, 'url(#light)')}`);
}

function dog() {
  const W = 1200, H = 800, rand = rng(67);
  const print = (x, y, k, t) => `<g transform="translate(${x} ${y}) rotate(${t}) scale(${k} ${k * 0.6})" opacity=".55">${oval(0, 6, 11, 9, '#b08a5e')}${oval(-12, -6, 4.5, 6, '#b08a5e')}${oval(-4, -13, 4.5, 6.5, '#b08a5e')}${oval(5, -13, 4.5, 6.5, '#b08a5e')}${oval(13, -6, 4.5, 6, '#b08a5e')}</g>`;
  const BR = '#a4633a', DK = '#7c4526', WH = '#fbf5ea', GR = '#dccfc0';
  const body = `
    ${path('M470 706C560 690 760 688 930 716C990 728 970 748 900 750C760 756 560 752 480 738C452 730 448 712 470 706Z', '#8c6a4a', 'opacity=".5" filter="url(#sd)"')}
    ${path('M716 664C770 660 812 624 820 566C824 540 846 536 852 556C866 612 832 690 748 706C724 708 706 676 716 664Z', BR)}${path('M820 566C824 540 846 536 852 556C858 582 854 612 840 640C836 612 832 588 820 566Z', WH)}
    ${path('M476 700C452 640 470 560 506 510C520 440 560 400 620 398C690 400 726 446 736 516C770 566 778 640 752 704C700 716 530 716 476 700Z', BR)}
    ${path('M650 402C704 412 728 452 736 516C770 566 778 640 752 704C726 710 690 712 650 713C690 640 700 500 650 402Z', DK, 'opacity=".6"')}
    ${path('M544 440C560 412 660 412 676 440C694 490 690 560 672 620H548C528 560 526 490 544 440Z', WH)}${path('M640 428C668 430 682 470 684 510C684 560 680 596 672 620H640C660 560 664 490 640 428Z', GR)}
    ${path('M470 706C452 660 470 600 512 596C548 596 560 640 552 706Z', BR)}${path('M760 706C776 660 760 600 716 596C682 596 670 640 676 706Z', DK)}
    ${path('M552 560C548 610 552 660 548 690C532 694 520 706 522 718H604C606 700 604 640 608 590Z', WH)}${path('M668 560C672 610 668 660 672 690C688 694 700 706 698 718H616C614 700 616 640 612 590Z', '#f0e7d9')}${path('M584 580C592 630 588 680 590 718H604C606 700 604 640 608 590Z', GR)}${line('M538 706V716M554 704V716M570 706V717M650 706V717M666 704V716M682 706V716', '#b9a894', 3, 'stroke-linecap="round"')}
    ${path('M470 700C484 690 520 690 534 704C540 716 530 720 516 720H480C464 720 460 708 470 700Z', WH)}${path('M752 700C738 690 702 690 690 704C684 716 694 720 708 720H744C760 720 764 708 752 700Z', '#e6dac8')}`;
  const head = `
    ${path('M540 404C560 440 660 442 682 404L690 430C660 466 562 466 534 430Z', '#c8392f')}${path('M640 430C660 426 676 414 682 404L690 430C680 444 666 452 648 456Z', '#97241d')}${oval(612, 462, 13, 13, '#e4bd5c')}${oval(609, 459, 6, 5, '#f8e4a6')}
    ${path('M500 262C470 220 462 160 480 120C488 104 502 106 512 118C540 150 562 186 566 224Z', BR)}${path('M502 244C486 206 482 166 490 140C512 162 532 192 540 222Z', '#e2a78c')}
    ${path('M700 232C716 196 756 184 782 206C808 230 812 290 796 330C788 346 772 342 764 326C750 296 730 280 704 280Z', DK)}${path('M716 226C740 204 768 206 784 228C770 220 740 224 718 244Z', '#955634')}
    ${path('M494 300C490 226 540 184 612 184S732 226 728 300C726 352 700 388 666 404C640 420 584 420 558 404C522 388 496 352 494 300Z', BR)}
    ${path('M640 188C698 198 730 240 728 300C726 352 700 388 666 404C690 350 700 250 640 188Z', DK, 'opacity=".55"')}
    ${path('M598 185C590 230 592 262 580 292C548 306 536 340 548 372C560 408 590 420 612 420S664 408 676 372C688 340 676 306 644 292C632 262 634 230 626 185C616 184 606 184 598 185Z', WH)}${path('M660 306C686 322 684 352 676 372C664 408 634 420 612 420C650 404 672 360 660 306Z', GR)}
    ${path('M582 390C590 432 598 446 612 446S636 430 640 390Z', '#e27c7c')}${line('M612 396V430', '#c05c62', 3)}${path('M566 372C584 396 604 396 612 380C620 396 640 396 658 372C652 402 632 408 612 404C592 408 572 402 566 372Z', '#4a2d22')}${path('M560 362C576 388 604 390 612 372C620 390 648 388 664 362C660 340 640 328 612 328S564 340 560 362Z', WH)}${line('M612 350V374', '#4a2d22', 4)}
    ${path('M582 318C586 304 638 304 642 318C644 334 624 350 612 350S580 334 582 318Z', '#2b2224')}${path('M592 316C598 310 616 310 622 314C612 316 602 318 596 322Z', '#8d8286')}
    ${[[550, 280], [674, 280]].map(([x, y]) => `${oval(x, y, 17, 19, '#3a2118')}${oval(x, y + 1, 13, 15, '#5c3318')}${oval(x, y + 2, 8, 10, '#171013')}${oval(x - 5, y - 6, 4.5, 5.5, '#ffffff')}`).join('')}${line('M530 250Q546 238 562 246M662 246Q678 238 694 250', '#5d341c', 6, 'stroke-linecap="round"')}
    ${[[574, 352], [566, 362], [582, 364], [650, 352], [658, 362], [642, 364]].map(([x, y]) => oval(x, y, 1.8, 1.8, '#a58f80')).join('')}`;
  let shells = '';
  for (let i = 0; i < 90; i += 1) { const y = 560 + rand() * 230; shells += oval(rand() * W, y, 1.4 + rand() * 2.4, 1 + rand(), rand() > 0.5 ? '#c39d6e' : '#f7e6c6', 'opacity=".7"'); }
  const land = rough([[820, 330], [900, 292], [990, 270], [1090, 240], [1220, 214]], 0.14, 171);
  return drawing(W, H, `${fade('sk', '#8cc0de', '#dcebec')}${fade('se', '#5fa3bd', '#9ccbd2')}${fade('sa', '#ead2a8', '#d9b783')}${fade('we', '#b9a98e', '#dcc299')}<filter id="sd" x="-10%" y="-60%" width="120%" height="240%"><feGaussianBlur stdDeviation="6"/></filter><filter id="cl" x="-10%" y="-40%" width="120%" height="180%"><feGaussianBlur stdDeviation="9 4"/></filter>`, `
    ${rect(0, 0, W, 340, 'url(#sk)')}<g filter="url(#cl)">${[[60, 110, 330, 34], [210, 134, 280, 22], [760, 86, 300, 30], [900, 108, 260, 20]].map(([x, y, w, h]) => path(curve([[x, y], [x + w * 0.2, y - h * 0.8], [x + w * 0.45, y - h], [x + w * 0.72, y - h * 0.6], [x + w, y], [x + w * 0.5, y + h * 0.35]], true), '#ffffff', 'opacity=".85"')).join('')}</g>
    ${path(poly([...land, [1220, 336], [820, 336]]), '#8fb0b4')}${path(poly([...land.map(([x, y]) => [x + 70, y + 40]), [1290, 338], [890, 338]]), '#6f979b')}${rect(1084, 236, 12, 40, '#f6f0e4')}${rect(1084, 248, 12, 9, '#c5523f')}${path('M1081 236L1090 226L1099 236Z', '#c5523f')}
    ${rect(0, 332, W, 190, 'url(#se)')}${Array.from({ length: 54 }, () => { const t = rand(); return rect(rand() * W, 338 + t * 120, 20 + t * 90, 1.4 + t * 1.6, rand() > 0.35 ? '#e6f4f4' : '#4a8aa5', 'opacity=".55"'); }).join('')}
    ${path(`${curve([[-20, 470], [160, 456], [340, 478], [560, 458], [800, 480], [1000, 460], [1220, 474]])}L1220 560L-20 560Z`, '#f4fbf9')}${path(`${curve([[-20, 482], [160, 468], [340, 490], [560, 470], [800, 492], [1000, 472], [1220, 486]])}L1220 560L-20 560Z`, '#a9d2d6')}
    ${path(`${curve([[-20, 520], [200, 502], [420, 524], [640, 504], [860, 526], [1060, 508], [1220, 520]])}L1220 620L-20 620Z`, '#fbfefc')}${path(`${curve([[-20, 530], [200, 514], [420, 537], [640, 516], [860, 539], [1060, 520], [1220, 532]])}L1220 640L-20 640Z`, 'url(#we)')}
    ${path(`${curve([[-20, 590], [240, 574], [520, 596], [820, 578], [1220, 600]])}L1220 810L-20 810Z`, 'url(#sa)')}${shells}
    ${print(1130, 640, 1.1, -70)}${print(1050, 668, 1.2, -78)}${print(1000, 640, 1.1, -74)}${print(930, 672, 1.2, -80)}${print(884, 646, 1.1, -78)}
    ${path('M160 706C230 700 350 704 400 716C370 726 240 728 180 722Z', '#8c6a4a', 'opacity=".45" filter="url(#sd)"')}${line('M150 706L300 684L372 696', '#7a5a40', 15, 'stroke-linecap="round" stroke-linejoin="round"')}${line('M236 692L268 656', '#7a5a40', 9, 'stroke-linecap="round"')}${line('M152 702L300 680', '#a88463', 4, 'stroke-linecap="round"')}
    ${body}${head}`);
}

/** Bars for the bank's spending mail: one measure, one colour, every bar labelled. */
function chart() {
  const rows = [['Home', 412], ['Groceries', 386], ['Travel', 187], ['Eating out', 148], ['Transport', 96], ['Other', 74]], X0 = 236, FULL = 900, INK = '#1c1f26';
  return drawing(1280, 560, '', `${rect(0, 0, 1280, 560, '#ffffff')}${words(40, 56, 'Your spending, last four weeks', 30, INK, 'font-weight="600"')}${words(40, 92, '€1,303 in total', 24, '#5c6270')}${line(`M${X0} 124V524`, '#c9ced4', 2)}
    ${rows.map(([name, v], i) => { const y = 136 + i * 66, w = (v / 412) * FULL; return `${words(X0 - 22, y + 27, name, 25, INK, 'text-anchor="end"')}${path(`M${X0} ${y}H${r(X0 + w - 8)}a8 8 0 0 1 8 8V${y + 28}a8 8 0 0 1 -8 8H${X0}Z`, '#0b7a75')}${words(X0 + w + 16, y + 27, `€${v}`, 25, INK, 'font-weight="600"')}`; }).join('')}`);
}

const DRAW = {
  'cabin-hero': cabinHero, 'cabin-elevations': cabinElevations, plan: floorPlan, 'cabin-interior': cabinInterior, 'site-photo': sitePhoto, boots, lamp, jacket, lisbon, train, lunch, dog, chart,
};
const cache = new Map();
export function pictureUrl(key) {
  if (!Object.hasOwn(DRAW, key)) return null;
  if (!cache.has(key)) cache.set(key, `data:image/svg+xml,${encodeURIComponent(DRAW[key]().replace(/\s*\n\s*/g, ''))}`);
  return cache.get(key);
}
