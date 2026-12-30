const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)`,
  // An artist source is a YouTube channel, or a saved YouTube-wide search (query set).
  `CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, thumb TEXT, query TEXT)`,
  `CREATE TABLE IF NOT EXISTS library (user_id TEXT, source_id TEXT, added INTEGER, PRIMARY KEY (user_id, source_id))`,
  `CREATE TABLE IF NOT EXISTS favs (user_id TEXT, video_id TEXT, title TEXT, artist TEXT, duration INTEGER, added INTEGER, PRIMARY KEY (user_id, video_id))`,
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
  (await db.prepare(`SELECT s.id, s.name, s.thumb FROM library l JOIN sources s ON s.id = l.source_id
    WHERE l.user_id = ? ORDER BY l.added DESC`).bind(user).all()).results;

export const listFavs = async (db, user) =>
  (await db.prepare(`SELECT video_id AS id, title, artist, duration FROM favs
    WHERE user_id = ? ORDER BY added DESC`).bind(user).all()).results;

export const addFav = (db, user, s) =>
  db.prepare('INSERT OR IGNORE INTO favs (user_id, video_id, title, artist, duration, added) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user, s.id, s.title, s.artist, s.duration, Date.now()).run();

export const removeFav = (db, user, id) =>
  db.prepare('DELETE FROM favs WHERE user_id = ? AND video_id = ?').bind(user, id).run();
