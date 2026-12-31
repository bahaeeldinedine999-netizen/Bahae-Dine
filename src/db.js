const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)`,
  // An artist source is a YouTube channel, or a saved YouTube-wide search (query set).
  `CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, thumb TEXT, query TEXT)`,
  `CREATE TABLE IF NOT EXISTS library (user_id TEXT, source_id TEXT, added INTEGER, PRIMARY KEY (user_id, source_id))`,
  // Audio files the user sent to the bot. Telegram stores the file; we keep its id.
  `CREATE TABLE IF NOT EXISTS files (user_id TEXT, unique_id TEXT, file_id TEXT NOT NULL, label TEXT NOT NULL, added INTEGER, PRIMARY KEY (user_id, unique_id))`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lovers (token TEXT PRIMARY KEY, owner TEXT, role TEXT, name TEXT, sub TEXT, UNIQUE (owner, role))`,
  `CREATE TABLE IF NOT EXISTS hearts (id INTEGER PRIMARY KEY, owner TEXT, role TEXT, at INTEGER, seen INTEGER)`,
  `CREATE INDEX IF NOT EXISTS hearts_by_sender ON hearts (owner, role, at)`,
];

let ready;
export function initDb(db) {
  ready ??= db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => {
    ready = undefined;
    throw e;
  });
  return ready;
}

export async function cached(db, key, ttlSeconds, load) {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare('SELECT value FROM cache WHERE key = ? AND expires > ?').bind(key, now).first();
  if (row) return JSON.parse(row.value);
  const value = await load();
  // Empty results are not cached, so a new channel or a passing glitch can be retried.
  if (value.length) {
    await db.prepare('INSERT OR REPLACE INTO cache (key, value, expires) VALUES (?, ?, ?)')
      .bind(key, JSON.stringify(value), now + ttlSeconds).run();
  }
  return value;
}

export const saveSources = (db, sources) =>
  db.batch(sources.map((s) =>
    db.prepare('INSERT OR REPLACE INTO sources (id, name, thumb, query) VALUES (?, ?, ?, ?)')
      .bind(s.id, s.name, s.thumb ?? null, s.query ?? null)));

export const getSource = (db, id) => db.prepare('SELECT * FROM sources WHERE id = ?').bind(id).first();

export const addArtist = (db, user, id) =>
  db.prepare('INSERT OR IGNORE INTO library (user_id, source_id, added) VALUES (?, ?, ?)').bind(user, id, Date.now()).run();

export const removeArtist = (db, user, id) =>
  db.prepare('DELETE FROM library WHERE user_id = ? AND source_id = ?').bind(user, id).run();

export const listArtists = async (db, user) =>
  (await db.prepare(`SELECT s.id, s.name FROM library l JOIN sources s ON s.id = l.source_id
    WHERE l.user_id = ? ORDER BY l.added DESC`).bind(user).all()).results;

export const addFile = (db, user, audio, label) =>
  db.prepare('INSERT OR REPLACE INTO files (user_id, unique_id, file_id, label, added) VALUES (?, ?, ?, ?, ?)')
    .bind(user, audio.file_unique_id, audio.file_id, label.toLowerCase(), Date.now()).run();

export const removeFile = async (db, user, uniqueId) =>
  (await db.prepare('DELETE FROM files WHERE user_id = ? AND unique_id = ?').bind(user, uniqueId).run()).meta.changes > 0;

/** The user's files, optionally only those whose artist or title contains the text. */
export const listFiles = async (db, user, { text = '', limit, offset = 0 }) =>
  (await db.prepare(`SELECT file_id FROM files WHERE user_id = ? AND (? = '' OR instr(label, ?) > 0)
    ORDER BY added, rowid LIMIT ? OFFSET ?`).bind(user, text, text, limit, offset).all()).results.map((r) => r.file_id);
