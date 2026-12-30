const enc = new TextEncoder();

export async function tg(env, method, body) {
  const res = await fetch(`${env.TG_API_BASE || 'https://api.telegram.org'}/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) console.error(`Telegram ${method}: ${data.description}`);
  return data;
}

/** Webhook secret derived from the token, so there is one secret fewer to configure. */
export async function webhookSecret(env) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.BOT_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('webhook')));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function isAllowed(env, userId) {
  const list = (env.ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return !list.length || list.includes(String(userId));
}
