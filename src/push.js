// Web Push (RFC 8291 encryption, RFC 8292 VAPID) on WebCrypto.
const enc = new TextEncoder();
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', namedCurve: 'P-256' };

export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const concat = (...parts) => new Uint8Array(parts.flatMap((p) => [...p]));

/** The server's signing key, made on first use and kept in the database. */
export async function vapidKeys(db) {
  const read = () => db.prepare("SELECT value FROM settings WHERE key = 'vapid'").first();
  let row = await read();
  if (!row) {
    const pair = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);
    const value = JSON.stringify({
      publicKey: b64(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
    });
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('vapid', ?)").bind(value).run();
    row = await read(); // another request may have won
  }
  return JSON.parse(row.value);
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

async function encrypt(text, { p256dh, auth }) {
  const theirs = unb64(p256dh);
  const pair = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const ours = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, EC, false, []) }, pair.privateKey, 256));
  const ikm = await hkdf(unb64(auth), shared, concat(enc.encode('WebPush: info\0'), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const iv = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, concat(enc.encode(text), [2])));
  return concat(salt, [0, 0, 16, 0, ours.length], ours, body);
}

const HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

/** Accepts only real push services, so the server can't be made to call other addresses. */
export function validSubscription(env, sub) {
  try {
    const url = new URL(sub.endpoint);
    const known = url.protocol === 'https:' && HOSTS.test(url.hostname);
    return (known || url.host === env.PUSH_TEST_HOST) && unb64(sub.keys.p256dh).length === 65 && unb64(sub.keys.auth).length === 16;
  } catch {
    return false;
  }
}

/** Returns 'sent', 'gone' (the subscription no longer exists) or 'failed'. */
export async function sendPush(db, origin, sub, data) {
  const { publicKey, jwk } = await vapidKeys(db);
  const part = (o) => b64(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin })}`;
  const key = await crypto.subtle.importKey('jwk', jwk, SIGN, false, ['sign']);
  const sig = b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned)));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: `vapid t=${unsigned}.${sig}, k=${publicKey}`,
      'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high',
    },
    body: await encrypt(JSON.stringify(data), sub.keys),
  });
  if (res.ok) return 'sent';
  console.error(`Push ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 404 || res.status === 410 ? 'gone' : 'failed';
}
