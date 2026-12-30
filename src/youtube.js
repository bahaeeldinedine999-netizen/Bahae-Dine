import { cached, saveSources } from './db.js';

const DAY = 86400;
const MAX_PAGES = 20; // 50 videos each. Two requests per page must stay under Workers' free limit of 50.
const MIN_SECONDS = 61; // drops Shorts
const MAX_SECONDS = 20 * 60; // drops full albums and mixes
const TOP = 40;

export class QuotaError extends Error {}

/** YouTube refused the request; reason is Google's machine-readable code, safe to show. */
export class YouTubeError extends Error {
  constructor(path, status, reason) {
    super(`YouTube ${path} ${status}: ${reason}`);
    Object.assign(this, { status, reason });
  }
}

function errorReason(body) {
  try {
    const { error } = JSON.parse(body);
    return error.details?.find((d) => d.reason)?.reason ?? error.errors?.[0]?.reason ?? error.status ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

async function yt(env, path, params) {
  const url = new URL(`${env.YT_API_BASE || 'https://www.googleapis.com/youtube/v3'}/${path}`);
  const key = env.YOUTUBE_API_KEY.replace(/[\s"']/g, ''); // tolerate stray characters from copy and paste
  for (const [k, v] of Object.entries({ ...params, key })) if (v) url.searchParams.set(k, v);
  const res = await fetch(url);
  if (res.ok) return res.json();
  const body = await res.text();
  if (/quotaExceeded|rateLimitExceeded/.test(body)) throw new QuotaError('YouTube quota exceeded');
  throw new YouTubeError(path, res.status, errorReason(body));
}

// search.list returns HTML-escaped titles.
const unescape = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);

export const normalize = (q) => q.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 80);

async function queryId(q) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(q));
  return 'q' + [...new Uint8Array(hash).slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Channels matching the name, then a YouTube-wide search for artists without their own channel. */
export async function findArtists(env, text) {
  const q = normalize(text);
  if (!q) return [];
  const channels = await cached(env.DB, `artists:${q}`, 7 * DAY, async () => {
    const data = await yt(env, 'search', {
      part: 'snippet', type: 'channel', maxResults: 6, q,
      fields: 'items(id/channelId,snippet(title,thumbnails/default/url))',
    });
    return (data.items ?? []).map((i) => ({
      id: i.id.channelId, name: unescape(i.snippet.title), thumb: i.snippet.thumbnails?.default?.url,
    }));
  });
  const all = [...channels, { id: await queryId(q), name: text.trim().slice(0, 80), query: q }];
  await saveSources(env.DB, all);
  return all;
}

export function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso ?? '');
  if (!m) return 0;
  const [d, h, min, s] = m.slice(1).map((x) => Number(x ?? 0));
  return d * DAY + h * 3600 + min * 60 + s;
}

async function channelVideoIds(env, channelId) {
  const ids = [];
  let pageToken;
  try {
    for (let i = 0; i < MAX_PAGES; i++) {
      const data = await yt(env, 'playlistItems', {
        part: 'contentDetails', maxResults: 50, pageToken,
        playlistId: 'UU' + channelId.slice(2), // a channel's uploads playlist
        fields: 'nextPageToken,items/contentDetails/videoId',
      });
      ids.push(...(data.items ?? []).map((x) => x.contentDetails.videoId));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
  } catch (e) {
    if (e.status !== 404) throw e; // 404: the channel has no uploads
  }
  return ids;
}

async function searchVideoIds(env, q) {
  const ids = [];
  let pageToken;
  for (let i = 0; i < 2; i++) { // each search page is expensive in quota
    const data = await yt(env, 'search', {
      part: 'id', type: 'video', videoCategoryId: '10', videoEmbeddable: 'true', maxResults: 50, q, pageToken,
      fields: 'nextPageToken,items/id/videoId',
    });
    ids.push(...(data.items ?? []).map((x) => x.id.videoId));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return ids;
}

/** The artist's most-viewed songs, best first. */
export function getTopSongs(env, source) {
  return cached(env.DB, `top:${source.id}`, 3 * DAY, async () => {
    const ids = [...new Set(source.query ? await searchVideoIds(env, source.query) : await channelVideoIds(env, source.id))];
    const chunks = [];
    for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
    const pages = await Promise.all(chunks.map((c) => yt(env, 'videos', {
      part: 'snippet,contentDetails,statistics,status', id: c.join(','), maxResults: 50,
      fields: 'items(id,snippet(title,categoryId,liveBroadcastContent),contentDetails/duration,statistics/viewCount,status/embeddable)',
    })));
    const videos = pages.flatMap((p) => p.items ?? []).filter((v) => {
      const seconds = parseDuration(v.contentDetails?.duration);
      return v.status?.embeddable && v.snippet.liveBroadcastContent === 'none' && seconds >= MIN_SECONDS && seconds <= MAX_SECONDS;
    });
    // Prefer videos filed under Music, unless the channel barely uses that category.
    const music = videos.filter((v) => v.snippet.categoryId === '10');
    return (music.length >= 10 ? music : videos)
      .sort((a, b) => Number(b.statistics?.viewCount ?? 0) - Number(a.statistics?.viewCount ?? 0))
      .slice(0, TOP)
      .map((v) => ({ id: v.id, title: v.snippet.title }));
  });
}
