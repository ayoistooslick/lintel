/**
 * Who is allowed to speak for the client.
 *
 * Hosting platforms put Lintel behind a proxy: the socket address is the
 * proxy's private address and the real client is in X-Forwarded-For. Believing
 * that header from anyone would let a caller forge their own address and get a
 * fresh rate-limit budget per request, so it is only read when the socket
 * address matches LINTEL_TRUSTED_PROXIES.
 *
 * Each entry is an IPv4 address, an IPv4 CIDR block (for example
 * `10.0.0.0/8`, which is what Render's private network needs) or an exact IPv6
 * address such as `::1`.
 */

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

/** Normalise `::ffff:10.0.0.1` to `10.0.0.1` so IPv4 rules still apply. */
export function normaliseAddress(address: string): string {
  const trimmed = address.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:") && trimmed.includes(".")) return trimmed.slice(7);
  return trimmed;
}

export function isTrustedProxy(address: string, trusted: string[]): boolean {
  if (!address || trusted.length === 0) return false;
  const candidate = normaliseAddress(address);
  for (const raw of trusted) {
    const entry = normaliseAddress(raw);
    if (entry === "") continue;
    if (entry === candidate) return true;
    const slash = entry.indexOf("/");
    if (slash === -1) continue;
    const network = entry.slice(0, slash);
    const bitsRaw = entry.slice(slash + 1);
    // A bare "10.0.0.0/" parses as 0, and a /0 mask would trust every address.
    if (!/^\d{1,2}$/.test(bitsRaw)) continue;
    const bits = Number(bitsRaw);
    if (bits < 0 || bits > 32) continue;
    const networkInt = ipv4ToInt(network);
    const candidateInt = ipv4ToInt(candidate);
    if (networkInt === null || candidateInt === null) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((networkInt & mask) === (candidateInt & mask)) return true;
  }
  return false;
}
