// Web Push, done with the browser-standard crypto only (no library): RFC 8291 for scrambling the
// message so that only the one browser can read it, RFC 8292 (VAPID) for proving who sent it.
// Proved against the worked example printed in RFC 8291: see tools/webpush_test.mjs.

const enc = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

// The body of a push message (content coding "aes128gcm"). p256dh and auth come from the
// browser's subscription. `fixed` is only ever passed by the test, to reproduce the RFC's example.
export async function encrypt(
  p256dh: string, auth: string, plaintext: Uint8Array,
  fixed?: { pair: CryptoKeyPair; salt: Uint8Array },
): Promise<Uint8Array> {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const pair = fixed ? fixed.pair
    : await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, pair.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = fixed ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // one record: the text, then the byte 2 that marks the last record
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key,
    concat(plaintext, new Uint8Array([2]))));

  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);   // record size
  head[20] = asPublic.length;                      // 65
  return concat(head, asPublic, sealed);
}

// A new key pair for this clock: the public half as browsers want it, the private half as JSON.
export async function newKeys(): Promise<{ publicKey: string; privateJwk: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: b64u(raw), privateJwk: JSON.stringify(jwk) };
}

// The signed note that goes with every push: who it is for (the delivery service), until when,
// and where to complain. Signed with the clock's private key.
export async function vapidHeader(endpoint: string, publicKey: string, privateJwk: string, contact: string): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", JSON.parse(privateJwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: contact,
  })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + claims)));
  return "vapid t=" + head + "." + claims + "." + b64u(sig) + ", k=" + publicKey;
}

// Hand one message to the browser's delivery service. Returns the service's status:
// 201 taken; 404 or 410 that browser is gone for good; anything else, try again later.
export async function send(
  sub: { endpoint: string; p256dh: string; auth: string },
  message: Record<string, unknown>, ttlSeconds: number, topic: string,
  keys: { publicKey: string; privateJwk: string }, contact: string,
): Promise<number> {
  const body = await encrypt(sub.p256dh, sub.auth, enc.encode(JSON.stringify(message)));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Authorization": await vapidHeader(sub.endpoint, keys.publicKey, keys.privateJwk, contact),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": String(ttlSeconds),
      "Urgency": "high",
      "Topic": topic,
    },
    body,
  });
  await res.body?.cancel();
  return res.status;
}
