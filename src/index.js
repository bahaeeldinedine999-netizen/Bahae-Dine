import * as db from './db.js';
import { findArtists, getTopSongs, normalize, QuotaError, YouTubeError } from './youtube.js';
import { getPair, love } from './love.js';
import { isAllowed, tg, webhookSecret } from './telegram.js';

const QUOTA_MSG = 'سالا الحد اليومي ديال البحث فـ YouTube. المغنيين المحفوظين باقيين، وعاود البحث غدا.';
const ERROR_MSG = 'وقع مشكل، عاود جرب من بعد شوية.';
const HELP = `سلام 🎵
🎤 صيفط ليا سمية مغني ونجيب ليك أحسن 40 أغنية ديالو.
📥 صيفط ليا ملفات الأغاني اللي عندك ونحفظهم ليك، وتسمعهم حتى بلا أنترنيت.

/library المغنيين المحفوظين
/files الملفات ديالي`;

const PAGE = 10; // songs per list page
const FILES = 40; // files sent at once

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

const button = (text, callback_data) => ({ text, callback_data });
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// Callback data: s:source  l:source:page  p:source:video  c:source (other artists)  x:source (forget)  f:offset (files)

function songList(source, songs, page) {
  const pages = Math.ceil(songs.length / PAGE);
  const p = Math.min(Math.max(page, 0), pages - 1);
  const rows = songs.slice(p * PAGE, (p + 1) * PAGE)
    .map((s, i) => [button(`▶️ ${p * PAGE + i + 1}. ${clip(s.title, 60)}`, `p:${source.id}:${s.id}`)]);
  if (pages > 1) {
    rows.push([
      button('⬅️', `l:${source.id}:${(p + pages - 1) % pages}`),
      button(`${p + 1} / ${pages}`, `l:${source.id}:${p}`),
      button('➡️', `l:${source.id}:${(p + 1) % pages}`),
    ]);
  }
  rows.push([button('🔁 ماشي هو؟', `c:${source.id}`), button('🗑 حيدو', `x:${source.id}`)]);
  return { text: `🎤 ${source.name}\nأحسن ${songs.length} أغنية`, reply_markup: { inline_keyboard: rows } };
}

function player(source, songs, videoId) {
  const i = Math.max(songs.findIndex((s) => s.id === videoId), 0);
  const at = (n) => songs[(n + songs.length) % songs.length].id;
  return {
    text: `🎵 ${songs[i].title}\n${source.name} · ${i + 1} / ${songs.length}`,
    // Telegram plays YouTube previews itself, without leaving the chat.
    link_preview_options: { url: `https://www.youtube.com/watch?v=${songs[i].id}`, prefer_large_media: true, show_above_text: true },
    reply_markup: { inline_keyboard: [[
      button('⏮', `p:${source.id}:${at(i - 1)}`),
      button('🔀', `p:${source.id}:${at(i + 1 + Math.floor(Math.random() * (songs.length - 1)))}`),
      button('⏭', `p:${source.id}:${at(i + 1)}`),
    ]] },
  };
}

/** Sends audio files as Telegram playlists: consecutive files play one after the other. */
async function sendFiles(env, chat_id, ids) {
  for (let i = 0; i < ids.length; i += 10) {
    const group = ids.slice(i, i + 10);
    if (group.length === 1) await tg(env, 'sendAudio', { chat_id, audio: group[0] });
    else await tg(env, 'sendMediaGroup', { chat_id, media: group.map((media) => ({ type: 'audio', media })) });
  }
}

async function sendFilesPage(env, chat_id, user, offset) {
  const ids = await db.listFiles(env.DB, user, { limit: FILES + 1, offset });
  if (!ids.length) return tg(env, 'sendMessage', { chat_id, text: 'مازال ما كاين حتى ملف. صيفط ليا الأغاني اللي عندك (MP3) ونحفظهم ليك.' });
  await sendFiles(env, chat_id, ids.slice(0, FILES));
  if (ids.length > FILES) {
    await tg(env, 'sendMessage', { chat_id, text: 'كاين مزال:', reply_markup: { inline_keyboard: [[button('⬇️ زيد', `f:${offset + FILES}`)]] } });
  }
}

/** The first match that has songs. A nearly empty channel loses to the YouTube-wide search, which comes last. */
async function pickArtist(env, found) {
  let best;
  for (const source of [found[0], found.at(-1)]) {
    const songs = await getTopSongs(env, source);
    if (songs.length >= 5) return { source, songs };
    if (songs.length > (best?.songs.length ?? 0)) best = { source, songs };
  }
  return best;
}

async function onMessage(env, origin, msg) {
  const chat_id = msg.chat.id;
  const user = String(msg.from.id);
  const say = (text, extra) => tg(env, 'sendMessage', { chat_id, text, ...extra });

  if (msg.audio) {
    const { performer = '', title = '', file_name = '' } = msg.audio;
    await db.addFile(env.DB, user, msg.audio, `${performer} ${title} ${file_name} ${msg.caption ?? ''}`);
    return tg(env, 'setMessageReaction', { chat_id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👌' }] });
  }
  const text = msg.text?.trim();
  if (!text || text.startsWith('/start')) {
    await tg(env, 'setChatMenuButton', { chat_id, menu_button: { type: 'commands' } });
    return say(HELP);
  }
  if (text === '/library') {
    const artists = await db.listArtists(env.DB, user);
    if (!artists.length) return say('مازال ما حفظتي حتى مغني. صيفط ليا سميتو.');
    return say('المغنيين ديالك:', { reply_markup: { inline_keyboard: artists.slice(0, 50).map((a) => [button(`🎤 ${a.name}`, `s:${a.id}`)]) } });
  }
  if (text === '/love') {
    const { mine, hers } = await getPair(env.DB, user);
    const link = (k) => `${origin}/love/?k=${k}`;
    const plain = { link_preview_options: { is_disabled: true } };
    await say(`❤️ الرابط ديالك نتا (حلو فـ Safari ولا Chrome، وما تعطيه لحتى واحد):\n\n${link(mine)}`, plain);
    return say(`💌 الرابط ديال نور، صيفطو ليها هي بوحدها:\n\n${link(hers)}`, plain);
  }
  if (text === '/files') return sendFilesPage(env, chat_id, user, 0);
  if (text === '/delete') {
    const audio = msg.reply_to_message?.audio;
    if (!audio) return say('جاوب على الأغنية اللي بغيتي تحيد بـ /delete');
    return say(await db.removeFile(env.DB, user, audio.file_unique_id) ? '🗑 تحيدات.' : 'هاد الأغنية ما محفوظاش.');
  }
  if (text.startsWith('/')) return say(HELP);

  await tg(env, 'sendChatAction', { chat_id, action: 'typing' });
  await sendFiles(env, chat_id, await db.listFiles(env.DB, user, { text: normalize(text), limit: FILES }));
  const picked = await pickArtist(env, await findArtists(env, text));
  if (!picked) return say('ما لقيتش أغاني بهاد السمية. جرب تكتبها بطريقة أخرى.');
  await db.addArtist(env.DB, user, picked.source.id);
  return tg(env, 'sendMessage', { chat_id, ...songList(picked.source, picked.songs, 0) });
}

async function onCallback(env, cb) {
  await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  const chat_id = cb.message.chat.id;
  const user = String(cb.from.id);
  const [action, id, arg] = cb.data.split(':');
  const send = (body) => tg(env, 'sendMessage', { chat_id, ...body });
  const edit = (body) => tg(env, 'editMessageText', { chat_id, message_id: cb.message.message_id, ...body });

  if (action === 'f') return sendFilesPage(env, chat_id, user, Number(id) || 0);
  const source = id && await db.getSource(env.DB, id);
  if (!source) return send({ text: 'هاد الزر قديم. عاود صيفط سمية المغني.' });
  if (action === 'x') {
    await db.removeArtist(env.DB, user, id);
    return edit({ text: `🗑 تحيد ${source.name}.` });
  }
  if (action === 'c') {
    const found = await findArtists(env, source.query ?? source.name);
    await db.removeArtist(env.DB, user, id);
    return edit({ text: 'شكون فيهم؟', reply_markup: { inline_keyboard: found.map((a) => [
      button(a.query ? `🔎 قلب على «${a.name}» فـ YouTube كامل` : `🎤 ${a.name}`, `s:${a.id}`)]) } });
  }

  const songs = await getTopSongs(env, source);
  if (!songs.length) return send({ text: `ما لقيتش أغاني عند «${source.name}». جرب اختيار آخر.` });
  if (action === 'p') {
    // Buttons under the player change it in place; a song picked from the list opens a new one.
    const body = player(source, songs, arg);
    return cb.message.text?.startsWith('🎵') ? edit(body) : send(body);
  }
  if (action === 's') await db.addArtist(env.DB, user, id);
  return edit(songList(source, songs, Number(arg) || 0));
}

async function onUpdate(env, origin, update) {
  const event = update.message ?? update.callback_query;
  const chat = update.message?.chat ?? update.callback_query?.message?.chat;
  if (!event || chat?.type !== 'private') return;
  if (!isAllowed(env, event.from.id)) {
    await tg(env, 'sendMessage', { chat_id: chat.id, text: `هاد البوت خاص. الرقم ديالك: ${event.from.id}` });
    return;
  }
  try {
    await db.initDb(env.DB);
    await (update.message ? onMessage(env, origin, event) : onCallback(env, event));
  } catch (e) {
    console.error(e);
    await tg(env, 'sendMessage', { chat_id: chat.id, text: errorText(e) });
  }
}

async function setup(env, origin) {
  const missing = ['BOT_TOKEN', 'YOUTUBE_API_KEY'].filter((k) => !env[k]);
  if (missing.length) return new Response(`ناقص: ${missing.join(', ')}`, { status: 500 });
  const hook = await tg(env, 'setWebhook', {
    url: `${origin}/webhook`, secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query'],
  });
  if (!hook.ok) return new Response(`Telegram: ${hook.description}`, { status: 502 });
  await tg(env, 'setMyCommands', { commands: [
    { command: 'library', description: 'المغنيين المحفوظين' },
    { command: 'files', description: 'الملفات ديالي (بلا أنترنيت)' },
    { command: 'love', description: 'القلوب بيني وبين نور' },
    { command: 'delete', description: 'حيد ملف (جاوب عليه)' },
  ] });
  await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } });
  return new Response('✅ البوت خدام. سير لتليغرام وصيفط ليه /start');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/love/')) return love(env, req, url);
    if (url.pathname === '/setup') return setup(env, url.origin);
    if (url.pathname === '/webhook' && req.method === 'POST' && env.BOT_TOKEN) {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== await webhookSecret(env)) return new Response(null, { status: 403 });
      await onUpdate(env, url.origin, await req.json());
      return new Response('ok');
    }
    return new Response('Not found', { status: 404 });
  },
};
