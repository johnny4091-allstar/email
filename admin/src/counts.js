// How many devices use which version. A device is counted by its first question of a day; only the sums are kept, nothing about the device.
import { codeOf } from '../public/js/words.js';

const DAY = 864e5, KEEP = 400, FEW = 8;
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createCounts({ db, now }) {
  const from = (ago) => dayOf(now() - ago * DAY);
  /** Counted by name: versions this server had, and a few that are older than its first one. Everything else, which anybody could invent, is one number. */
  function nameOf(platform, version) {
    const code = codeOf(version);
    if (db.get('SELECT 1 AS yes FROM releases WHERE platform = ? AND code = ?', platform, code)) return version;
    const first = db.get('SELECT min(code) AS code FROM releases WHERE platform = ?', platform).code ?? Infinity;
    if (code > first) return 'other';
    const old = db.all("SELECT DISTINCT version FROM counts WHERE platform = ? AND day >= ? AND version <> 'other'", platform, from(30)).filter((r) => codeOf(r.version) < first);
    return old.length < FEW || old.some((r) => r.version === version) ? version : 'other';
  }
  return {
    add(platform, channel, version) {
      if (!(codeOf(version) > 0)) return;
      db.maybe('INSERT INTO counts (day, platform, channel, version, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1', dayOf(now()), platform, channel, nameOf(platform, version));
    },
    /** The last 30 days, oldest first: [{ day, all, versions: { '0.2.0': 812 } }] */
    month(platform) {
      const days = Array.from({ length: 30 }, (_, i) => ({ day: from(29 - i), all: 0, versions: {} })), at = new Map(days.map((d) => [d.day, d]));
      for (const r of db.all('SELECT day, version, sum(n) AS n FROM counts WHERE platform = ? AND day >= ? GROUP BY day, version', platform, days[0].day)) {
        const d = at.get(r.day);
        if (d) { d.versions[r.version] = r.n; d.all += r.n; }
      }
      return days;
    },
    /** Keeps the last days on which anything was counted, whatever the clock says: one that was wrong for a moment must not erase them. */
    sweep: () => db.run('DELETE FROM counts WHERE day < (SELECT day FROM (SELECT DISTINCT day FROM counts ORDER BY day DESC) LIMIT 1 OFFSET ?)', KEEP - 1),
  };
}
