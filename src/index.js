import appHtml from './app.html';
import * as db from './db.js';
import { findArtists, getSongs, QuotaError, YouTubeError } from './youtube.js';
import { isAllowed, tg, verifyInitData, webhookSecret } from './telegram.js';

const QUOTA_MSG = 'سالا الحد اليومي ديال البحث فـ YouTube. المغنيين اللي محفوظين باقيين خدامين، وعاود البحث غدا.';
const ERROR_MSG = 'وقع مشكل، عاود جرب من بعد شوية.';
const HELP = 'سلام 🎵\nصيفط ليا سمية شي مغني (راب، راي، شعبي، أي ستايل) ونجيب ليك الأغاني ديالو ونحفظهم ليك.\n\n/library المغنيين المحفوظين';

const json = (data, status = 200) => Response.json(data, { status });
const appButton = (text, origin, id) => ({ text, web_app: { url: `${origin}/app${id ? `?a=${id}` : ''}` } });

const YOUTUBE_FIXES = {
  API_KEY_INVALID: 'مفتاح YouTube غالط. عاود نقلو كامل وحطو فـ YOUTUBE_API_KEY.',
  SERVICE_DISABLED: 'YouTube Data API v3 ما مفعّلاش فالمشروع ديال المفتاح.',
  accessNotConfigured: 'YouTube Data API v3 ما مفعّلاش فالمشروع ديال المفتاح.',
  API_KEY_SERVICE_BLOCKED: 'المفتاح ما مسموحش ليه بـ YouTube. زيد YouTube Data API v3 فـ API restrictions.',
  API_KEY_HTTP_REFERRER_BLOCKED: 'بدل Application restrictions ديال المفتاح لـ None.',
  API_KEY_IP_ADDRESS_BLOCKED: 'بدل Application restrictions ديال المفتاح لـ None.',
};
function errorText(e) {
  if (e instanceof QuotaError) return QUOTA_MSG;
  if (e instanceof YouTubeError) return `${YOUTUBE_FIXES[e.reason] ?? ERROR_MSG}\n(YouTube ${e.status}: ${e.reason})`;
  return `${ERROR_MSG}\n(${/D1_|SQL/.test(e.message) ? 'database' : 'internal'})`;
}

async function onMessage(env, origin, msg) {
  const chat_id = msg.chat.id;
  const say = (text, inline_keyboard) => tg(env, 'sendMessage', { chat_id, text, ...(inline_keyboard && { reply_markup: { inline_keyboard } }) });
  const text = msg.text?.trim();
  if (!text || text.startsWith('/start') || text === '/help') return say(HELP, [[appButton('🎧 حل المشغّل', origin)]]);
  if (text === '/library') {
    const artists = await db.listArtists(env.DB, String(msg.from.id));
    if (!artists.length) return say('مازال ما حفظتي حتى مغني. صيفط ليا سميتو.');
    return say('المغنيين ديالك:', artists.slice(0, 50).map((a) => [appButton(`🎤 ${a.name}`, origin, a.id)]));
  }
  if (text.startsWith('/')) return say(HELP);

  await tg(env, 'sendChatAction', { chat_id, action: 'typing' });
  const found = await findArtists(env, text);
  if (!found.length) return say(HELP);
  return say('شكون فيهم؟', found.map((a) => [{
    text: a.query ? `🔎 كاع أغاني «${a.name}» فـ YouTube` : `🎤 ${a.name}`, callback_data: a.id,
  }]));
}

async function onCallback(env, origin, cb) {
  await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'كنجيب الأغاني…' });
  if (!cb.message) return;
  const edit = (text, inline_keyboard = []) => tg(env, 'editMessageText', {
    chat_id: cb.message.chat.id, message_id: cb.message.message_id, text, reply_markup: { inline_keyboard },
  });
  const source = await db.getSource(env.DB, cb.data);
  if (!source) return edit('عاود صيفط سمية المغني.');
  const songs = await getSongs(env, source);
  if (!songs.length) return tg(env, 'sendMessage', { chat_id: cb.message.chat.id, text: `ما لقيتش أغاني عند «${source.name}». جرب اختيار آخر من اللائحة.` });
  await db.addArtist(env.DB, String(cb.from.id), source.id);
  return edit(`✅ ${source.name}\n${songs.length} أغنية، وتحفظ عندك.`, [[appButton('▶️ سمع', origin, source.id)]]);
}

async function onUpdate(env, origin, update) {
  const event = update.message ?? update.callback_query;
  const chat = update.message?.chat ?? update.callback_query?.message?.chat;
  if (!event || chat?.type !== 'private') return; // Mini App buttons only work in private chats
  if (!isAllowed(env, event.from.id)) {
    await tg(env, 'sendMessage', { chat_id: chat.id, text: `هاد البوت خاص. الرقم ديالك: ${event.from.id}` });
    return;
  }
  try {
    await db.initDb(env.DB);
    await (update.message ? onMessage(env, origin, event) : onCallback(env, origin, event));
  } catch (e) {
    console.error(e);
    await tg(env, 'sendMessage', { chat_id: chat.id, text: errorText(e) });
  }
}

async function api(env, req, url) {
  const user = await verifyInitData(env, req.headers.get('x-init-data') ?? '');
  if (!user) return json({ error: 'حل المشغّل من وسط البوت فتليغرام.' }, 401);
  if (!isAllowed(env, user)) return json({ error: 'هاد البوت خاص.' }, 403);
  try {
    await db.initDb(env.DB);
    const id = url.searchParams.get('id') ?? '';
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /api/library':
        return json({ artists: await db.listArtists(env.DB, user), favs: await db.listFavs(env.DB, user) });
      case 'GET /api/search':
        return json(await findArtists(env, url.searchParams.get('q') ?? ''));
      case 'GET /api/songs': {
        const source = await db.getSource(env.DB, id);
        if (!source) return json({ error: 'ما لقيتش هاد المغني.' }, 404);
        const songs = await getSongs(env, source);
        if (songs.length) await db.addArtist(env.DB, user, id);
        return json({ artist: { id, name: source.name, thumb: source.thumb }, songs });
      }
      case 'DELETE /api/artist':
        await db.removeArtist(env.DB, user, id);
        return json({ ok: true });
      case 'PUT /api/fav': {
        const s = await req.json();
        if (!/^[\w-]{11}$/.test(s?.id ?? '')) return json({ error: ERROR_MSG }, 400);
        await db.addFav(env.DB, user, {
          id: s.id, title: String(s.title).slice(0, 200), artist: String(s.artist).slice(0, 100), duration: Number(s.duration) || 0,
        });
        return json({ ok: true });
      }
      case 'DELETE /api/fav':
        await db.removeFav(env.DB, user, id);
        return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: errorText(e) }, e instanceof QuotaError ? 429 : 500);
  }
}

async function setup(env, origin) {
  const missing = ['BOT_TOKEN', 'YOUTUBE_API_KEY'].filter((k) => !env[k]);
  if (missing.length) return new Response(`ناقص: ${missing.join(', ')}`, { status: 500 });
  const hook = await tg(env, 'setWebhook', {
    url: `${origin}/webhook`, secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query'],
  });
  if (!hook.ok) return new Response(`Telegram: ${hook.description}`, { status: 502 });
  await tg(env, 'setMyCommands', { commands: [{ command: 'library', description: 'المغنيين المحفوظين' }, { command: 'help', description: 'كيفاش كيخدم' }] });
  await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'المشغّل', web_app: { url: `${origin}/app` } } });
  return new Response('✅ البوت خدام. سير لتليغرام وصيفط ليه /start');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/app') {
      return new Response(appHtml, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'strict-origin-when-cross-origin' },
      });
    }
    if (url.pathname === '/setup') return setup(env, url.origin);
    if (!env.BOT_TOKEN) return new Response('Not configured', { status: 503 });
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== await webhookSecret(env)) return new Response(null, { status: 403 });
      await onUpdate(env, url.origin, await req.json());
      return new Response('ok');
    }
    if (url.pathname.startsWith('/api/')) return api(env, req, url);
    return new Response('Not found', { status: 404 });
  },
};
