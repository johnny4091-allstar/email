// One list of wake-up times for all parts of the engine, because a phone offers one alarm.
//   host.wakeAt('outbox', time)    ask to be woken at this time (ms); replaces the key's earlier time; null takes it back
//   host.on('wake', async ({ keys }) => { … })    one or more are due; a background run waits for what the listener returns
// Listen while the part is made, not in start(): a background run does not call start().
// The times are kept in the database, so a background run knows those of parts that have not looked yet.
// A due time stays on the list until its part sets a new one: after a crash the part is woken again.
const LONGEST = 2 ** 31 - 1, MINUTE = 60000;

/** alarm(at | null): wake the app at this time should it not be running. */
export function wakeTimes({ db, fire, alarm = () => {}, now = Date.now }) {
  const told = new Map(); // key -> the time its part has been woken for
  let times = null, loading = null, timer = null, last, saving = Promise.resolve(), working = Promise.resolve(), closed = false;
  const load = () => (loading ??= db.run([{ sql: "SELECT v FROM meta WHERE k = 'wake'", params: [] }]).then(([r]) => { times = new Map(Object.entries(JSON.parse(r.rows[0]?.v || '{}'))); }).catch((e) => { loading = null; throw e; }));
  const save = () => (saving = saving.catch(() => {}).then(() => db.run([{ sql: "INSERT INTO meta (k, v) VALUES ('wake', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", params: [JSON.stringify(Object.fromEntries(times))] }])));
  const waiting = () => [...times].filter(([key, at]) => told.get(key) !== at);
  function arm() {
    clearTimeout(timer);
    if (closed) return;
    const next = waiting().reduce((min, [, at]) => Math.min(min, at), Infinity);
    // A time that is here already is handled below; the alarm is only there in case the app is stopped before that.
    if (next !== last) { last = next; alarm(next === Infinity ? null : Math.max(next, now() + MINUTE)); }
    if (next === Infinity) return;
    timer = setTimeout(() => due().catch(() => {}), Math.min(Math.max(next - now(), 0), LONGEST));
    timer.unref?.();
  }
  async function wake() {
    await load();
    const ready = waiting().filter(([, at]) => at <= now());
    ready.forEach(([key, at]) => told.set(key, at));
    try { if (ready.length && !closed) await fire('wake', { keys: ready.map(([key]) => key) }); } finally { arm(); }
  }
  /** Wake the parts whose time has come. Resolves when they are done, also those woken a moment before. */
  const due = () => (working = working.catch(() => {}).then(wake));
  return {
    async wakeAt(key, at) {
      await load();
      const time = at == null ? null : Math.floor(Number(at));
      if ((times.get(key) ?? null) === time) return;
      if (time === null) times.delete(key); else times.set(key, time);
      told.delete(key);
      arm();
      await save();
    },
    due, close() { closed = true; clearTimeout(timer); },
  };
}
