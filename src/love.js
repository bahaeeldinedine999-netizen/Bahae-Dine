// Hearts between two people. Each has a secret link; whoever holds the link is that person.
import { initDb } from './db.js';
import { b64, sendPush, validSubscription, vapidKeys } from './push.js';

const COOLDOWN = 1500; // ms between hearts
const DAILY = 300;
const MAX_TEXT = 120;
// What a heart says until its sender writes something else, by who sends it: a = Bahae, b = Nour
const TEXT = { a: 'Tsabhii 3la khiir a 3amryy ❤️🥹', b: 'Kanbghiiiik 🥹' };
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

/** The pair owned by a Telegram user, created once. Returns both secret links' keys. */
export async function getPair(db, owner) {
  const read = async () => (await db.prepare('SELECT role, token FROM lovers WHERE owner = ? ORDER BY role').bind(owner).all()).results;
  let rows = await read();
  if (!rows.length) {
    const add = (role, name) => db.prepare('INSERT OR IGNORE INTO lovers (owner, role, name, token) VALUES (?, ?, ?, ?)')
      .bind(owner, role, name, b64(crypto.getRandomValues(new Uint8Array(18))));
    await db.batch([add('a', 'Bahae'), add('b', 'Nour')]);
    rows = await read();
  }
  return { mine: rows[0].token, hers: rows[1].token };
}

export async function love(env, req, url) {
  const db = env.DB;
  const key = req.headers.get('x-key') ?? url.searchParams.get('k') ?? '';
  if (url.pathname === '/love/manifest.json') {
    return new Response(JSON.stringify({
      name: 'Bahae', short_name: 'Bahae', id: '/love/', scope: '/love/', display: 'standalone',
      start_url: `/love/?k=${encodeURIComponent(key)}`, background_color: '#520822', theme_color: '#520822',
      icons: [{ src: '/love/icon.png', sizes: '512x512', type: 'image/png' }],
    }), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' } });
  }
  await initDb(db);
  const me = key && await db.prepare('SELECT * FROM lovers WHERE token = ?').bind(key).first();
  if (!me) return json({ error: 'link' }, 401);
  const other = await db.prepare('SELECT * FROM lovers WHERE owner = ? AND role != ?').bind(me.owner, me.role).first();
  const setSub = (role, sub) => db.prepare('UPDATE lovers SET sub = ? WHERE owner = ? AND role = ?').bind(sub, me.owner, role).run();

  const textKey = (role) => `text:${me.owner}:${role}`;
  const textOf = async (role) => (await db.prepare('SELECT value FROM settings WHERE key = ?').bind(textKey(role)).first())?.value ?? TEXT[role];
  const pushOther = async (body) => {
    const result = await sendPush(db, url.origin, JSON.parse(other.sub), { title: me.name, body, url: `/love/?k=${encodeURIComponent(other.token)}` });
    if (result === 'gone') await setSub(other.role, null);
    return result;
  };

  switch (`${req.method} ${url.pathname}`) {
    case 'GET /love/api/state':
      return json({ me: me.name, other: other.name, role: me.role, text: await textOf(me.role), on: !!me.sub, otherOn: !!other.sub, vapid: (await vapidKeys(db)).publicKey });
    case 'POST /love/api/new': { // hearts not yet seen, marking them seen
      const { results } = await db.prepare('UPDATE hearts SET seen = 1 WHERE owner = ? AND role = ? AND seen = 0 RETURNING at').bind(me.owner, other.role).all();
      return json({ count: results.length, text: await textOf(other.role), otherOn: !!other.sub });
    }
    case 'PUT /love/api/sub': {
      const sub = await req.json().catch(() => null);
      if (!validSubscription(env, sub)) return json({ error: 'subscription' }, 400);
      await setSub(me.role, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }));
      if (!me.sub && other.sub) await pushOther(me.role === 'b' ? 'قبلات ✅ دابا القلوب كيوصلوها' : 'قبل ✅ دابا القلوب كيوصلوه').catch(console.error);
      return json({ ok: true });
    }
    case 'DELETE /love/api/sub':
      await setSub(me.role, null);
      return json({ ok: true });
    case 'POST /love/api/heart': {
      const body = await req.json().catch(() => null);
      const written = typeof body?.text === 'string' ? [...body.text.replace(/\s+/g, ' ').trim()].slice(0, MAX_TEXT).join('') : '';
      const now = Date.now();
      const past = await db.prepare('SELECT MAX(at) AS last, COUNT(*) AS n FROM hearts WHERE owner = ? AND role = ? AND at > ?')
        .bind(me.owner, me.role, now - 86400e3).first();
      if (now - (past.last ?? 0) < COOLDOWN || past.n >= DAILY) return json({ error: 'slow' }, 429);
      await db.batch([
        db.prepare('INSERT INTO hearts (owner, role, at, seen) VALUES (?, ?, ?, 0)').bind(me.owner, me.role, now),
        db.prepare('DELETE FROM hearts WHERE owner = ? AND at < ?').bind(me.owner, now - 30 * 86400e3),
      ]);
      if (written) await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(textKey(me.role), written).run();
      if (!other.sub) return json({ result: 'waiting' });
      const result = await pushOther(written || await textOf(me.role));
      return json({ result: result === 'gone' ? 'waiting' : result });
    }
  }
  return json({ error: 'not found' }, 404);
}
