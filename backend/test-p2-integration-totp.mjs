// ForgeBase Fase 2 — helper TOTP (RFC 6238, SHA-1, 6 digit, langkah 30 dtk).
// Dipakai test-p2-integration.sh untuk enroll/verify MFA end-user.
// Usage: node test-p2-integration-totp.mjs <base32-secret>
import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32decode(s) {
  s = s.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let val = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

const secret = b32decode(process.argv[2] || "");
const counter = Math.floor(Date.now() / 30000);
const buf = Buffer.alloc(8);
buf.writeBigUInt64BE(BigInt(counter));
const h = createHmac("sha1", secret).update(buf).digest();
const off = h[h.length - 1] & 0x0f;
const code =
  ((h[off] & 0x7f) << 24) |
  ((h[off + 1] & 0xff) << 16) |
  ((h[off + 2] & 0xff) << 8) |
  (h[off + 3] & 0xff);
console.log(String(code % 1e6).padStart(6, "0"));
