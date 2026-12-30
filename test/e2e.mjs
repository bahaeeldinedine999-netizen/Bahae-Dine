// Runs the real worker (local D1) against fake Telegram and YouTube servers, then drives the Mini App in a browser.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = '123:TEST', BASE = 'http://127.0.0.1:8799';
const CH = 'UC' + 'a'.repeat(22), vid = (i) => 'video' + String(i).padStart(6, '0');
const calls = [];
let ytHits = 0, quota = false, badKey = false;

const fake = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const url = new URL(req.url, 'http://x'), p = url.searchParams;
  const send = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (url.pathname.startsWith('/bot')) { calls.push([url.pathname.split('/').pop(), JSON.parse(body)]); return send({ ok: true }); }
  ytHits++;
  if (badKey) return send({ error: { code: 400, errors: [{ reason: 'badRequest' }], details: [{ reason: 'API_KEY_INVALID' }] } }, 400);
  assert.equal(p.get('key'), 'k');
  if (quota) return send({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403);
  if (url.pathname === '/search' && p.get('type') === 'channel') return send({ items: [{ id: { channelId: CH }, snippet: { title: 'Rap &amp; Co', thumbnails: {} } }] });
  if (url.pathname === '/search') return send({ items: [{ id: { videoId: vid(500) } }] });
  if (url.pathname === '/playlistItems') {
    assert.equal(p.get('playlistId'), 'UU' + 'a'.repeat(22));
    const start = Number(p.get('pageToken') ?? 0);
    return send({ nextPageToken: start === 0 ? '50' : undefined, items: Array.from({ length: start ? 10 : 50 }, (_, i) => ({ contentDetails: { videoId: vid(start + i) } })) });
  }
  if (url.pathname === '/videos') return send({ items: p.get('id').split(',').map((id) => ({
    id, snippet: { title: `أغنية ${Number(id.slice(5))} <b>`, liveBroadcastContent: 'none' },
    contentDetails: { duration: id === vid(1) ? 'PT30S' : 'PT3M20S' }, status: { embeddable: id !== vid(2) } })) });
  send({}, 404);
}).listen(8798);

const wr = spawn('npx', ['wrangler', 'dev', '--port', '8799', '--ip', '127.0.0.1', '--persist-to', mkdtempSync(join(tmpdir(), 'bot-')),
  ...['BOT_TOKEN:' + TOKEN, 'YOUTUBE_API_KEY: k ', 'TG_API_BASE:http://127.0.0.1:8798', 'YT_API_BASE:http://127.0.0.1:8798'].flatMap((v) => ['--var', v])],
{ detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; wr.stdout.on('data', (d) => log += d); wr.stderr.on('data', (d) => log += d);

function initData(id) {
  const f = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) };
  const check = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
  const hash = createHmac('sha256', createHmac('sha256', 'WebAppData').update(TOKEN).digest()).update(check).digest('hex');
  return new URLSearchParams({ ...f, hash }).toString();
}
const api = (path, init = initData(7)) => fetch(`${BASE}/api/${path}`, { headers: { 'x-init-data': init } });

let browser;
try {
  for (let i = 0; ; i++) { try { await fetch(BASE + '/app'); break; } catch { if (i > 120) throw new Error('worker did not start'); await new Promise((r) => setTimeout(r, 500)); } }

  assert.equal((await fetch(BASE + '/setup')).status, 200);
  const secret = calls.find((c) => c[0] === 'setWebhook')[1].secret_token;
  const hook = (u, s = secret) => fetch(BASE + '/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': s }, body: JSON.stringify(u) });
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  assert.equal((await hook({}, 'wrong')).status, 403);

  await hook({ message: { chat, from, text: 'rap co' } });
  const kb = calls.at(-1)[1].reply_markup.inline_keyboard.flat();
  assert.equal(kb[0].text, '🎤 Rap & Co');
  assert.equal(kb.length, 2);
  await hook({ callback_query: { id: '1', from, data: CH, message: { chat, message_id: 1 } } });
  assert.match(calls.at(-1)[1].text, /58 أغنية/); // 60 minus one Short and one not embeddable
  await hook({ callback_query: { id: '2', from, data: kb[1].callback_data, message: { chat, message_id: 1 } } });
  assert.match(calls.at(-1)[1].text, /1 أغنية/);
  await hook({ message: { chat, from, text: '/library' } });
  assert.equal(calls.at(-1)[1].reply_markup.inline_keyboard.length, 2);

  assert.equal((await api('library', '')).status, 401);
  assert.equal((await api('library', initData(7).replace('7', '8'))).status, 401);
  assert.equal((await (await api('library', initData(8))).json()).artists.length, 0);
  const before = ytHits;
  assert.equal((await (await api('songs?id=' + CH)).json()).songs.length, 58);
  assert.equal(ytHits, before, 'saved songs come from the cache');
  quota = true;
  assert.equal((await api('search?q=other')).status, 429);
  await hook({ message: { chat, from, text: 'someone new' } });
  assert.match(calls.at(-1)[1].text, /الحد اليومي/);
  quota = false; badKey = true;
  await hook({ message: { chat, from, text: 'bad key' } });
  assert.match(calls.at(-1)[1].text, /YOUTUBE_API_KEY[^]*API_KEY_INVALID/);
  badKey = false;

  const { chromium } = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.route(/telegram\.org/, (r) => r.fulfill({ contentType: 'text/javascript', body: `window.Telegram={WebApp:{initData:${JSON.stringify(initData(7))},ready(){},expand(){},showAlert(){}}}` }));
  await page.route(/ytimg/, (r) => r.abort());
  await page.route(/youtube\.com\/iframe_api/, (r) => r.fulfill({ contentType: 'text/javascript', body: `
    window.played=[];window.YT={Player:class{constructor(_,o){this.o=o;window.p=this;played.push(o.videoId);setTimeout(()=>o.events.onReady())}
    set(s){this.s=s;this.o.events.onStateChange({data:s})}playVideo(){this.set(1)}pauseVideo(){this.set(2)}loadVideoById(i){played.push(i);this.set(1)}
    getPlayerState(){return this.s}getCurrentTime(){return 0}seekTo(){}}};onYouTubeIframeAPIReady()` }));
  await page.goto(`${BASE}/app?a=${CH}`);
  await page.waitForSelector('.row');
  assert.equal(await page.locator('.row').count(), 58);
  await page.locator('.row .main').first().click();
  await page.waitForFunction(() => window.p?.s === 1);
  await page.click('#next');
  await page.evaluate(() => p.set(0));                  // song ended: plays the next
  await page.evaluate(() => p.o.events.onError({}));    // blocked video: skipped
  await page.click('#prev');
  assert.deepEqual(await page.evaluate(() => played), [0, 3, 4, 5, 4].map(vid));
  await page.click('#repeat'); await page.evaluate(() => p.set(0));
  assert.equal(await page.evaluate(() => played.length), 5);
  await page.locator('.row .side').first().click();
  await page.waitForSelector('.side.fav');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await page.reload();
  await page.waitForSelector('.row');
  assert.equal(await page.locator('.side.fav').count(), 1);
  await page.click('#back');
  assert.equal(await page.locator('.row').count(), 3); // favourites + 2 artists
  await page.fill('#q', 'rap co'); await page.press('#q', 'Enter');
  await page.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  assert.deepEqual(errors, []);
  console.log('all passed');
} catch (e) {
  console.error(e, '\n', log.slice(-2000)); process.exitCode = 1;
} finally {
  await browser?.close(); process.kill(-wr.pid); fake.close(); fake.closeAllConnections();
}
