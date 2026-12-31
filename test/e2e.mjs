// Runs the real worker (local D1) against fake Telegram and YouTube servers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createECDH, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as ece from 'http_ece';

const TOKEN = '123:TEST', BASE = 'http://127.0.0.1:8799';
const CH = 'UC' + 'a'.repeat(22), vid = (i) => 'video' + String(i).padStart(6, '0');
const calls = [];
const pushes = [];
let pushStatus = 201;
let ytHits = 0, quota = false, badKey = false;

const fake = createServer(async (req, res) => {
  const raw = []; for await (const c of req) raw.push(c);
  const body = Buffer.concat(raw).toString();
  if (req.url === '/push') { pushes.push({ headers: req.headers, body: Buffer.concat(raw) }); return res.writeHead(pushStatus).end(); }
  const url = new URL(req.url, 'http://x'), p = url.searchParams;
  const send = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (url.pathname.startsWith('/bot')) { calls.push([url.pathname.split('/').pop(), JSON.parse(body)]); return send({ ok: true }); }
  ytHits++;
  if (badKey) return send({ error: { code: 400, errors: [{ reason: 'badRequest' }], details: [{ reason: 'API_KEY_INVALID' }] } }, 400);
  assert.equal(p.get('key'), 'k');
  if (quota) return send({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403);
  if (url.pathname === '/search' && p.get('type') === 'channel') return send({ items: [{ id: { channelId: CH }, snippet: { title: 'Rap &amp; Co', thumbnails: {} } }, { id: { channelId: 'UC' + 'b'.repeat(22) }, snippet: { title: 'Other', thumbnails: {} } }] });
  if (url.pathname === '/search') return send({ items: [{ id: { videoId: vid(500) } }] });
  if (url.pathname === '/playlistItems') {
    assert.equal(p.get('playlistId'), 'UU' + 'a'.repeat(22));
    const start = Number(p.get('pageToken') ?? 0);
    return send({ nextPageToken: start === 0 ? '50' : undefined, items: Array.from({ length: start ? 10 : 50 }, (_, i) => ({ contentDetails: { videoId: vid(start + i) } })) });
  }
  if (url.pathname === '/videos') return send({ items: p.get('id').split(',').map((id) => ({
    id, snippet: { title: `أغنية ${Number(id.slice(5))} <b>`, liveBroadcastContent: 'none', categoryId: id === vid(3) ? '22' : '10' },
    statistics: { viewCount: String(Number(id.slice(5)) * 1000) },
    contentDetails: { duration: id === vid(1) ? 'PT30S' : 'PT3M20S' }, status: { embeddable: id !== vid(2) } })) });
  send({}, 404);
}).listen(8798);

const wr = spawn('npx', ['wrangler', 'dev', '--port', '8799', '--ip', '127.0.0.1', '--persist-to', mkdtempSync(join(tmpdir(), 'bot-')),
  ...['BOT_TOKEN:' + TOKEN, 'YOUTUBE_API_KEY: k ', 'TG_API_BASE:http://127.0.0.1:8798', 'PUSH_TEST_HOST:127.0.0.1:8798', 'YT_API_BASE:http://127.0.0.1:8798'].flatMap((v) => ['--var', v])],
{ detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; wr.stdout.on('data', (d) => log += d); wr.stderr.on('data', (d) => log += d);

try {
  for (let i = 0; ; i++) { try { await fetch(BASE + '/'); break; } catch { if (i > 120) throw new Error('worker did not start'); await new Promise((r) => setTimeout(r, 500)); } }

  assert.match(await (await fetch(BASE + '/nour')).text(), /id="press"/);
  assert.equal((await fetch(BASE + '/nour/three.min.js')).status, 200);
  assert.equal((await fetch(BASE + '/setup')).status, 200);
  const secret = calls.find((c) => c[0] === 'setWebhook')[1].secret_token;
  const hook = (u, s = secret) => fetch(BASE + '/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': s }, body: JSON.stringify(u) });
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  assert.equal((await hook({}, 'wrong')).status, 403);

  const last = () => calls.at(-1)[1];
  const keys = () => last().reply_markup.inline_keyboard;
  const say = (text, extra) => hook({ message: { chat, from, message_id: 5, text, ...extra } });
  const press = (data, text = 'list') => hook({ callback_query: { id: '1', from, data, message: { chat, message_id: 9, text } } });

  await say('rap co');
  assert.match(last().text, /Rap & Co\nأحسن 40 أغنية/);
  assert.equal(keys().length, 12); // 10 songs, page arrows, actions
  assert.equal(keys()[0][0].text, '▶️ 1. أغنية 59 <b>'); // most viewed first
  assert.ok(keys().flat().every((b) => Buffer.byteLength(b.callback_data) <= 64));
  const first = keys()[0][0].callback_data, nextPage = keys()[10][2].callback_data, change = keys()[11][0].callback_data;

  await press(nextPage);
  assert.equal(calls.at(-1)[0], 'editMessageText');
  assert.match(keys()[0][0].text, /^▶️ 11\. أغنية 49/);

  await press(first);
  assert.equal(calls.at(-1)[0], 'sendMessage');
  assert.match(last().link_preview_options.url, new RegExp(vid(59)));
  const [prev, random, next] = keys()[0].map((b) => b.callback_data);
  assert.match(prev, new RegExp(vid(20))); // wraps to song 40
  assert.ok(!random.endsWith(vid(59)));
  await press(next, '🎵 x');
  assert.equal(calls.at(-1)[0], 'editMessageText');
  assert.match(last().text, /أغنية 58[^]*2 \/ 40/);

  const before = ytHits;
  await say('/library'); assert.equal(keys().length, 1);
  await press(keys()[0][0].callback_data); assert.match(last().text, /40 أغنية/);
  assert.equal(ytHits, before, 'saved artists come from the cache');
  await press(change); assert.equal(keys().length, 3);
  await press(keys()[2][0].callback_data); assert.match(last().text, /أحسن 1 أغنية/);
  await say('/library'); assert.equal(keys().length, 1);
  await press('old-button'); assert.match(last().text, /قديم/);

  const audio = (i) => ({ file_id: 'F' + i, file_unique_id: 'U' + i, performer: i ? 'Rap Co' : 'Someone', title: 'T' + i });
  await say('/files'); assert.match(last().text, /مازال/);
  for (let i = 0; i < 42; i++) await say(undefined, { audio: audio(i) });
  assert.equal(calls.at(-1)[0], 'setMessageReaction');
  await say('/files');
  assert.equal(calls.at(-2)[0], 'sendMediaGroup');
  await press(keys()[0][0].callback_data);
  assert.deepEqual(last().media.map((m) => m.media), ['F40', 'F41']);
  await say('/delete', { reply_to_message: { audio: audio(41) } });
  await press('f:40'); assert.equal(calls.at(-1)[0], 'sendAudio');
  await say('someone'); // saved files by that artist come first
  assert.ok(calls.some(([m, b]) => m === 'sendAudio' && b.audio === 'F0'));
  await hook({ message: { chat: { id: 8, type: 'private' }, from: { id: 8 }, text: '/files' } });
  assert.match(last().text, /مازال/, "users don't see each other's files");

  // Hearts
  await say('/love');
  const keyOf = (c) => new URL(c[1].text.match(/https?:\S+/)[0]).searchParams.get('k');
  const [mine, hers] = calls.slice(-2).map(keyOf);
  await say('/love'); assert.equal(keyOf(calls.at(-1)), hers, 'links stay the same');
  const love = async (k, method, path, body) => { const r = await fetch(`${BASE}/love/api/${path}`, { method, headers: { 'x-key': k }, body: body && JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  assert.match(await (await fetch(`${BASE}/love/?k=${hers}`)).text(), /id="tap"/);
  assert.equal((await (await fetch(`${BASE}/love/manifest.json?k=${hers}`)).json()).start_url, `/love/?k=${hers}`);
  assert.equal((await love('nope', 'GET', 'state')).status, 401);
  const st = await love(hers, 'GET', 'state');
  assert.deepEqual([st.me, st.other, st.on, st.otherOn], ['Nour', 'Bahae', false, false]);
  assert.equal((await love(mine, 'POST', 'heart')).result, 'waiting');
  assert.equal((await love(mine, 'POST', 'heart')).status, 429);
  const phone = createECDH('prime256v1'); phone.generateKeys(); const auth = randomBytes(16);
  const sub = { endpoint: 'http://127.0.0.1:8798/push', keys: { p256dh: phone.getPublicKey('base64url'), auth: auth.toString('base64url') } };
  assert.equal((await love(hers, 'PUT', 'sub', { ...sub, endpoint: 'https://evil.example/push' })).status, 400);
  assert.equal((await love(hers, 'PUT', 'sub', sub)).ok, true);
  const nap = () => new Promise((r) => setTimeout(r, 1550));
  await nap(); assert.equal((await love(mine, 'POST', 'heart')).result, 'sent');
  const text = ece.decrypt(pushes[0].body, { version: 'aes128gcm', privateKey: phone, authSecret: auth }).toString();
  assert.deepEqual([JSON.parse(text).title, JSON.parse(text).body, JSON.parse(text).url], ['Bahae', 'Tsabhii 3la khiir a 3amryy ❤️🥹', `/love/?k=${hers}`]);
  const [, h, c, sig, k] = pushes[0].headers.authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/), pt = Buffer.from(k, 'base64url');
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pt.subarray(1, 33).toString('base64url'), y: pt.subarray(33).toString('base64url') } });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.equal(k, st.vapid);
  const got = await love(hers, 'POST', 'new');
  assert.deepEqual([got.count, got.text], [2, 'Tsabhii 3la khiir a 3amryy ❤️🥹']);
  assert.equal((await love(hers, 'POST', 'new')).count, 0);
  assert.equal((await love(mine, 'POST', 'new')).count, 0);
  await nap(); await love(mine, 'POST', 'heart', { text: `  Sba7\n lkhiir ${'x'.repeat(200)}` });
  const custom = JSON.parse(ece.decrypt(pushes.at(-1).body, { version: 'aes128gcm', privateKey: phone, authSecret: auth }).toString()).body;
  assert.ok(custom.startsWith('Sba7 lkhiir xx') && custom.length === 120);
  assert.equal((await love(hers, 'POST', 'new')).text, custom);
  assert.equal((await love(mine, 'GET', 'state')).text, custom, 'kept for next time');
  assert.equal((await love(hers, 'GET', 'state')).text, 'Kanbghiiiik 🥹');
  await nap(); await love(mine, 'POST', 'heart', { text: ' ' });
  assert.equal((await love(hers, 'POST', 'new')).text, custom, 'an empty box keeps the last text');
  pushStatus = 410; await nap(); assert.equal((await love(mine, 'POST', 'heart')).result, 'waiting');
  assert.equal((await love(mine, 'GET', 'state')).otherOn, false, 'dead subscriptions are dropped');

  pushStatus = 201; pushes.length = 0;
  await love(mine, 'PUT', 'sub', sub); assert.equal(pushes.length, 0);
  await love(hers, 'PUT', 'sub', sub); assert.equal(pushes.length, 1, 'the other hears about the consent');
  assert.match(ece.decrypt(pushes[0].body, { version: 'aes128gcm', privateKey: phone, authSecret: auth }).toString(), /Nour.*قبلات/);
  await love(hers, 'PUT', 'sub', sub); assert.equal(pushes.length, 1, 'but only once');

  quota = true;
  await hook({ message: { chat, from, text: 'someone new' } });
  assert.match(calls.at(-1)[1].text, /الحد اليومي/);
  quota = false; badKey = true;
  await hook({ message: { chat, from, text: 'bad key' } });
  assert.match(calls.at(-1)[1].text, /YOUTUBE_API_KEY[^]*API_KEY_INVALID/);
  badKey = false;

  console.log('all passed');
} catch (e) {
  console.error(e, '\n', log.slice(-2000)); process.exitCode = 1;
} finally {
  process.kill(-wr.pid); fake.close(); fake.closeAllConnections();
}
