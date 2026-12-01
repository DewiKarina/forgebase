import * as dns from "dns";
import * as net from "net";

/**
 * SSRF protection for edge-function external fetch.
 *
 * Edge functions may call any PUBLIC http(s) URL, but the hostname is
 * resolved first and every resolved address must be a public IP. This
 * stops a function from reaching the host itself, the internal network,
 * or cloud metadata endpoints (169.254.169.254) — the classic SSRF hole
 * in "fetch any URL" features.
 *
 * Known limits (documented, not hidden): DNS is resolved once per fetch
 * and per redirect hop, so a hostile DNS record that flips between a
 * public and a private address (DNS rebinding / TOCTOU) is not fully
 * ruled out. Hosts behind a NAT64 well-known prefix are not checked.
 * Blocked fetches fail closed with a clear message, never a bare 500.
 */

/** Error for a fetch refused for security reasons (answered as HTTP 400). */
export class BlockedFetchError extends Error {
  constructor(message: string) {
    super(`fetch blocked: ${message}`);
  }
}

/** True when the IP is private, loopback, link-local, or reserved. */
export function isPrivateIp(ipRaw: string): boolean {
  let ip = ipRaw.split("%")[0].toLowerCase(); // strip IPv6 zone id (%eth0)
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1) — judge the embedded IPv4.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];

  if (net.isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0) return true; // 0.0.0.0/8 — "this network"
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. cloud metadata 169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    return false;
  }

  if (net.isIP(ip) === 6) {
    const bytes = ipv6Bytes(ip);
    if (!bytes) return true; // unparseable — fail closed
    const allZero = bytes.every((x) => x === 0);
    if (allZero) return true; // ::
    if (bytes.slice(0, 15).every((x) => x === 0) && bytes[15] === 1) return true; // ::1 loopback
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
    if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique-local
    return false;
  }

  return true; // not an IP at all — fail closed
}

/** Expand an IPv6 address into its 16 bytes, or null if invalid. */
function ipv6Bytes(ip: string): number[] | null {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];
  if (parts.length === 1 && head.length !== 8) return null;
  if (parts.length === 2 && head.length + tail.length > 7) return null;
  const missing = 8 - head.length - tail.length;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  const nums = groups.map((g) => parseInt(g, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  const bytes: number[] = [];
  for (const n of nums) bytes.push(n >> 8, n & 0xff);
  return bytes;
}

/**
 * Validate that a URL is a public http(s) URL: scheme must be http/https,
 * and every address the hostname resolves to must be a public IP.
 * Returns the parsed URL. Throws BlockedFetchError (400-style) or a
 * plain Error starting with "fetch failed:" for DNS failures.
 */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedFetchError(`invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedFetchError(
      `only http(s) URLs are allowed, got "${url.protocol}"`,
    );
  }
  if (!url.hostname) throw new BlockedFetchError("URL has no hostname");
  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(url.hostname, {
      all: true,
      verbatim: true,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code || "DNS error";
    throw new Error(`fetch failed: could not resolve ${url.hostname} (${code})`);
  }
  for (const a of addresses) {
    if (isPrivateIp(a.address)) {
      throw new BlockedFetchError(
        `${url.hostname} resolves to a private/reserved IP (${a.address})`,
      );
    }
  }
  return url;
}
