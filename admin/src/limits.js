// Limits and slow-downs. In memory only: nothing about a visitor is written down, and a restart forgets everything.
const MOST = 50000, MIN = 60000;

export function limits(now) {
  const windows = new Map(), wrongs = new Map(), drips = new Map();
  const room = (map) => { if (map.size >= MOST) map.delete(map.keys().next().value); };
  const pause = (w) => (w.n < w.free ? 0 : Math.min(w.cap, 15000 * 2 ** Math.min(20, w.n - w.free)));
  return {
    /** Counts one use. Returns the seconds to wait, 0 when there is room. */
    take(key, most, ms) {
      const t = now();
      let w = windows.get(key);
      if (!w || w.end <= t || w.end > t + ms) { windows.delete(key); room(windows); windows.set(key, w = { n: 0, end: t + ms }); } // further away than it can be: the clock was changed
      return ++w.n > most ? Math.ceil((w.end - t) / 1000) : 0;
    },
    /** Lets `most` through at once and then one every `ms`, so there is always a next one. Returns the seconds to wait. */
    drip(key, most, ms) {
      const t = now(), at = drips.get(key) ?? t, due = at < t || at > t + most * ms ? t : at;
      if (due + ms > t + most * ms) return Math.ceil((due + ms - t - most * ms) / 1000);
      drips.delete(key); room(drips); drips.set(key, due + ms);
      return 0;
    },
    /** Gives back one that was taken with drip(). */
    give(key, ms) { if (drips.has(key)) drips.set(key, drips.get(key) - ms); },

    /** Seconds until this key may try again. */
    wait(key) {
      const w = wrongs.get(key), last = w?.tries.at(-1), left = last ? last.t + pause(w) - now() : 0;
      return left > 0 && left <= w.cap + MIN ? Math.ceil(left / 1000) : 0;
    },
    /** Counts a try as wrong before it is checked, so that many at once do not slip through. `free` tries cost nothing, then the wait doubles up to `cap`. Each `cap` without a try forgives one.
     *  Returns a function that takes this one back and leaves the others as they are. */
    wrong(key, free, cap) {
      const w = wrongs.get(key) || { n: 0, tries: [] }, own = { t: now() }, calm = Math.max(0, own.t - (w.tries.at(-1)?.t ?? own.t));
      wrongs.delete(key); room(wrongs); wrongs.set(key, Object.assign(w, { free, cap, n: Math.max(0, w.n - Math.floor(calm / cap)) + 1, tries: [...w.tries, own].slice(-20) }));
      return () => {
        w.tries = w.tries.filter((x) => x !== own);
        if (--w.n <= 0 && wrongs.get(key) === w) wrongs.delete(key);
      };
    },
    right(key) { wrongs.delete(key); },
    sweep() {
      const t = now();
      for (const [k, w] of windows) if (w.end <= t) windows.delete(k);
      for (const [k, at] of drips) if (at <= t) drips.delete(k);
      for (const [k, w] of wrongs) if (Math.abs(t - (w.tries.at(-1)?.t ?? 0)) > 864e5) wrongs.delete(k);
    },
  };
}

/** Do nearly all devices come from one address? Then it is most likely a proxy the server was not told about. Keeps that one address in memory, no others. */
export function crowd() {
  let all = 0, lead = 0, who = null;
  return {
    add(ip) { all++; if (ip === who) lead++; else if (lead) lead--; else { who = ip; lead = 1; } },
    one: () => all >= 50 && lead > all * 0.8,
  };
}
