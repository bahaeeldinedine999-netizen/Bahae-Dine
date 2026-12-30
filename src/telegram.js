const enc = new TextEncoder();

export async function tg(env, method, body) {
  const res = await fetch(`${env.TG_API_BASE || 'https://api.telegram.org'}/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) console.error(`Telegram ${method}: ${data.description}`);
  return data;
}

const hmacKey = (raw, usages) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, usages);

/** Webhook secret derived from the token, so there is one secret fewer to configure. */
export async function webhookSecret(env) {
  const key = await hmacKey(enc.encode(env.BOT_TOKEN), ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('webhook')));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checks a Mini App's initData signature and returns the user id, or null. */
export async function verifyInitData(env, initData) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!/^[0-9a-f]{64}$/.test(hash ?? '')) return null;
  params.delete('hash');
  const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await crypto.subtle.sign('HMAC', await hmacKey(enc.encode('WebAppData'), ['sign']), enc.encode(env.BOT_TOKEN));
  const sig = Uint8Array.from(hash.match(/../g), (h) => parseInt(h, 16));
  if (!await crypto.subtle.verify('HMAC', await hmacKey(secret, ['verify']), sig, enc.encode(check))) return null;
  if (Date.now() / 1000 - Number(params.get('auth_date')) > 7 * 86400) return null;
  try {
    return String(JSON.parse(params.get('user')).id);
  } catch {
    return null;
  }
}

export function isAllowed(env, userId) {
  const list = (env.ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return !list.length || list.includes(String(userId));
}
