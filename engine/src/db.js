// The database: tables, upgrades, and the few primitives the rest of the engine uses.
// Everything goes through host.db.run(statements), where one call is one transaction.

/** Each entry upgrades the database by one version. Never change an entry that has shipped; add a new one. */
const UPGRADES = [[
  'CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
  // Accounts: `json` is what the interface sees, `private` holds servers, user names and sync choices. No secrets in either.
  'CREATE TABLE accounts (id TEXT PRIMARY KEY, pos INTEGER, json TEXT NOT NULL, private TEXT NOT NULL)',
  // Everything that is not mail: categories contacts calendars events taskLists tasks rules templates blocked.
  // `remote` is the server's copy ({ account, href, etag, … }), `dirty` marks a change the server does not have yet.
  'CREATE TABLE docs (c TEXT NOT NULL, id TEXT NOT NULL, pos INTEGER, json TEXT NOT NULL, remote TEXT, dirty INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (c, id))',
  'CREATE INDEX docs_dirty ON docs (dirty) WHERE dirty > 0',
  // Server folders. `ui` is the folder id the interface uses (inbox, sent, f-…).
  'CREATE TABLE folders (id INTEGER PRIMARY KEY, account TEXT NOT NULL, path TEXT NOT NULL, ui TEXT NOT NULL, role TEXT, name TEXT, parent TEXT, uidvalidity TEXT, uidnext INTEGER, modseq TEXT, lowest INTEGER, complete INTEGER NOT NULL DEFAULT 0, total INTEGER, unseen INTEGER, json TEXT, UNIQUE (account, path))',
  // Messages. `json` is the list entry the interface sees (without its text). The columns repeat what queries need.
  // `srv` is what the server has: { folder, unread, flagged, answered }. dirty = 1 while json and srv differ.
  // deleted = 1 hides a message that still has to be removed from the server, not before `wait`.
  'CREATE TABLE messages (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, account TEXT NOT NULL, folder TEXT NOT NULL, thread TEXT, date INTEGER NOT NULL, unread INTEGER NOT NULL DEFAULT 0, flagged INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, snoozed INTEGER, sendat INTEGER, msgid TEXT, json TEXT NOT NULL, srv TEXT, dirty INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, wait INTEGER NOT NULL DEFAULT 0, sending TEXT)',
  'CREATE INDEX messages_list ON messages (account, folder, date DESC)',
  'CREATE INDEX messages_thread ON messages (thread)',
  'CREATE INDEX messages_msgid ON messages (account, msgid)',
  'CREATE INDEX messages_dirty ON messages (dirty) WHERE dirty > 0',
  'CREATE INDEX messages_sendat ON messages (sendat) WHERE sendat IS NOT NULL',
  'CREATE INDEX messages_snoozed ON messages (snoozed) WHERE snoozed IS NOT NULL',
  'CREATE INDEX messages_flagged ON messages (date DESC) WHERE flagged = 1',
  'CREATE INDEX messages_pinned ON messages (date DESC) WHERE pinned = 1',
  'CREATE INDEX messages_sending ON messages (sending) WHERE sending IS NOT NULL',
  // For is:important, has:attachment and label: in search.js, which asks with these very words. In 100,000 messages: 5 to 30 ms instead of 100 to 160.
  `CREATE INDEX messages_important ON messages (account, folder, date DESC) WHERE instr(json, '"importance":"high"') > 0`,
  `CREATE INDEX messages_files ON messages (account, folder, date DESC) WHERE instr(json, '"attachments":[{') > 0`,
  `CREATE INDEX messages_categories ON messages (account, folder, date DESC) WHERE instr(json, '"categories":["') > 0`,
  // Where a message is on the server. Gmail shows one message in several folders.
  'CREATE TABLE places (folder INTEGER NOT NULL, uid INTEGER NOT NULL, message TEXT NOT NULL, PRIMARY KEY (folder, uid)) WITHOUT ROWID',
  'CREATE INDEX places_message ON places (message)',
  // Message text, once it has been fetched or written. `extra` holds headers and part numbers.
  'CREATE TABLE bodies (message TEXT PRIMARY KEY, html TEXT, text TEXT, designed INTEGER NOT NULL DEFAULT 0, extra TEXT)',
  // Files that belong to messages. `file` is a host.files id once the content is on the device.
  'CREATE TABLE files (id TEXT PRIMARY KEY, message TEXT, name TEXT, type TEXT, size INTEGER, cid TEXT, part TEXT, inline INTEGER NOT NULL DEFAULT 0, file TEXT)',
  'CREATE INDEX files_message ON files (message)',
  // What is in host.files and why: 'mail' (a file of a message), 'attach' (chosen by the person), 'picture' (from the web), 'raw' (a complete message that waits).
  'CREATE TABLE cache (file TEXT PRIMARY KEY, att TEXT, kind TEXT NOT NULL, name TEXT, type TEXT, size INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID',
  'CREATE INDEX cache_att ON cache (att)',
  // People seen in mail, for suggestions and for telling Focused from Other.
  'CREATE TABLE people (email TEXT PRIMARY KEY, name TEXT, got INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, last INTEGER) WITHOUT ROWID',
  "CREATE VIRTUAL TABLE words USING fts5 (subject, people, text, files, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')",
  'CREATE VIRTUAL TABLE vocab USING fts5vocab(words, row)', // the words of that index, see search.js
]];

export async function openDb(host) {
  const run = (...statements) => host.db.run(statements.map((s) => (typeof s === 'string' ? { sql: s, params: [] } : Array.isArray(s) ? { sql: s[0], params: s[1] || [] } : s)));
  const [{ rows }] = await run('PRAGMA user_version');
  let version = Number(Object.values(rows[0])[0]);
  if (version > UPGRADES.length) throw new Error('This mailbox was opened by a newer version of the app');
  for (; version < UPGRADES.length; version++) await run(...UPGRADES[version], `PRAGMA user_version = ${version + 1}`);
  const db = {
    /** Several statements in one transaction: strings, or [sql, params]. */
    run,
    all: async (sql, params = []) => (await run([sql, params]))[0].rows,
    get: async (sql, params = []) => (await run([sql, params]))[0].rows[0],
    meta: async (k) => { const r = await db.get('SELECT v FROM meta WHERE k = ?', [k]); return r ? JSON.parse(r.v) : undefined; },
    setMeta: (k, v) => run(['INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, JSON.stringify(v)]]),
  };
  return db;
}
/** `marks(3)` -> "?, ?, ?" */
export const marks = (n) => Array(n).fill('?').join(', ');
export const chunks = (list, size = 400) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
