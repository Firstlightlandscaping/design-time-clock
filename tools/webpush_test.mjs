// Proves the message scrambling in supabase/functions/send-reminders/webpush.ts against the worked
// example printed in RFC 8291 (section 5 and appendix A), and by reading the result back with a
// second, separate implementation (Node's own crypto). Every key below is the RFC's public example.
//   node tools/webpush_test.mjs
import nodeCrypto from "node:crypto";
import { b64u, unb64u, encrypt, newKeys, vapidHeader } from "../supabase/functions/send-reminders/webpush.ts";

const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  ecdh: "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
  ikm: "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
  cek: "oIhVW04MRdy2XN9CiKLxTg",
  nonce: "4h_95klXJ5E_qnoN",
};

let failed = 0;
function check(name, got, expected) {
  const ok = got === expected;
  if (!ok) failed++;
  console.log((ok ? "ok    " : "CHECK ") + name + (ok ? "" : "\n        expected " + expected + "\n        got      " + got));
}

const buf = (t) => Buffer.from(unb64u(t));
const asPub = unb64u(RFC.asPublic);
const jwk = { kty: "EC", crv: "P-256", d: RFC.asPrivate, x: b64u(asPub.slice(1, 33)), y: b64u(asPub.slice(33, 65)) };
const pair = {
  privateKey: await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
  publicKey: await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, true, []),
};

// 1. our code, with the RFC's sender key and salt
const body = await encrypt(RFC.uaPublic, RFC.auth, new TextEncoder().encode(RFC.plaintext), { pair, salt: unb64u(RFC.salt) });
check("the body starts with the salt, record size 4096, key length 65 and the sender's public key",
  b64u(body.slice(0, 86)), b64u(Buffer.concat([buf(RFC.salt), Buffer.from([0, 0, 0x10, 0, 65]), buf(RFC.asPublic)])));
check("the body is 86 + text + 1 + 16 bytes long", String(body.length), String(86 + RFC.plaintext.length + 1 + 16));

// 2. the receiver's side, done separately with Node's crypto, checked against the RFC's own numbers
const ua = nodeCrypto.createECDH("prime256v1");
ua.setPrivateKey(buf(RFC.uaPrivate));
const shared = ua.computeSecret(Buffer.from(body.slice(21, 86)));
check("shared secret matches the RFC", b64u(shared), RFC.ecdh);
const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), buf(RFC.uaPublic), Buffer.from(body.slice(21, 86))]);
const ikm = Buffer.from(nodeCrypto.hkdfSync("sha256", shared, buf(RFC.auth), keyInfo, 32));
check("keying material matches the RFC", b64u(ikm), RFC.ikm);
const salt = Buffer.from(body.slice(0, 16));
const cek = Buffer.from(nodeCrypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
const nonce = Buffer.from(nodeCrypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
check("content key matches the RFC", b64u(cek), RFC.cek);
check("nonce matches the RFC", b64u(nonce), RFC.nonce);

function open(bytes, key, iv) {
  const sealed = Buffer.from(bytes.slice(86));
  const d = nodeCrypto.createDecipheriv("aes-128-gcm", key, iv);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
}
const plain = open(body, cek, nonce);
check("the receiver reads the text back, ending in the last-record mark", plain.toString("latin1"), RFC.plaintext + "\x02");

// 3. the same with a fresh sender key and salt, as it runs for real
const body2 = await encrypt(RFC.uaPublic, RFC.auth, new TextEncoder().encode('{"title":"Test"}'));
const shared2 = ua.computeSecret(Buffer.from(body2.slice(21, 86)));
const ikm2 = Buffer.from(nodeCrypto.hkdfSync("sha256", shared2, buf(RFC.auth),
  Buffer.concat([Buffer.from("WebPush: info\0"), buf(RFC.uaPublic), Buffer.from(body2.slice(21, 86))]), 32));
const salt2 = Buffer.from(body2.slice(0, 16));
const plain2 = open(body2,
  Buffer.from(nodeCrypto.hkdfSync("sha256", ikm2, salt2, Buffer.from("Content-Encoding: aes128gcm\0"), 16)),
  Buffer.from(nodeCrypto.hkdfSync("sha256", ikm2, salt2, Buffer.from("Content-Encoding: nonce\0"), 12)));
check("a fresh message reads back too", plain2.toString("latin1"), '{"title":"Test"}\x02');
check("and is scrambled differently each time", String(b64u(body2.slice(0, 16)) !== RFC.salt), "true");

// 4. the signed note: made with a new key pair, checked with the public half
const keys = await newKeys();
check("a new public key is 65 bytes", String(unb64u(keys.publicKey).length), "65");
const header = await vapidHeader("https://fcm.googleapis.com/fcm/send/abc", keys.publicKey, keys.privateJwk, "https://example.org/");
const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
const [h, c, s] = token.split(".");
const pub = await crypto.subtle.importKey("raw", unb64u(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
check("the signature on the note checks out",
  String(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(s), new TextEncoder().encode(h + "." + c))), "true");
const claims = JSON.parse(Buffer.from(unb64u(c)).toString());
check("the note is addressed to the delivery service", claims.aud, "https://fcm.googleapis.com");
check("the note runs out within a day", String(claims.exp - Date.now() / 1000 > 0 && claims.exp - Date.now() / 1000 <= 24 * 3600), "true");

console.log(failed ? failed + " to CHECK" : "all ok");
process.exit(failed ? 1 : 0);
