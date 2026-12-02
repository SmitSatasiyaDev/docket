import { BlockList, isIP } from "node:net";
import type { BetterAuthOptions } from "better-auth";

/** Header Docket sets on requests it hands to Better Auth, so Better Auth keys
 * its own rate limiter (and the session `ip_address`) on the same trusted
 * address as the rest of the app. Private to the server: `withTrustedClientIp`
 * always overwrites or removes whatever the client sent. */
export const CLIENT_IP_HEADER = "x-docket-client-ip";

/** Header server.mjs sets to the TCP peer of every request, replacing whatever
 * the client sent. Route handlers cannot reach the socket, so this is the only
 * address that cannot be forged. */
export const PEER_IP_HEADER = "x-docket-peer-ip";

/** `advanced` option for `betterAuth()`: read the client IP from
 * `CLIENT_IP_HEADER` only. Better Auth documents that headers listed here must
 * be ones "your proxy or server code sets, replacing any client value" — which
 * `withTrustedClientIp` does for every request to /api/auth. */
export const AUTH_ADVANCED_IP_OPTIONS: BetterAuthOptions["advanced"] = {
  ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
};

/** Returned when no trustworthy address exists: every caller shares one
 * bucket, which over-limits but cannot be bypassed. */
export const UNKNOWN_CLIENT_IP = "unknown";

/** Addresses of proxies that are part of the deployment rather than the
 * internet: loopback, private networks (which include Docker's) and
 * link-local. Fixed, not configurable. A peer in here may speak for the client
 * through `X-Forwarded-For`; any other peer may not. */
const TRUSTED_PROXIES = new BlockList();
for (const [network, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
] as const) {
  TRUSTED_PROXIES.addSubnet(network, prefix, "ipv4");
}
TRUSTED_PROXIES.addAddress("::1", "ipv6");
TRUSTED_PROXIES.addSubnet("fc00::", 7, "ipv6"); // unique local
TRUSTED_PROXIES.addSubnet("fe80::", 10, "ipv6"); // link-local

/** Longest address kept when an entry is not a valid IP: it becomes a rate
 * limit key, so a client must not be able to make it arbitrarily large. */
const MAX_KEY_LENGTH = 64;

/** `::ffff:1.2.3.4` becomes `1.2.3.4`; case is folded so one address is one
 * bucket. */
function normalize(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return (mapped?.[1] ?? address).toLowerCase();
}

function isTrustedProxy(address: string): boolean {
  const family = isIP(address);
  if (family === 0) {
    return false;
  }
  try {
    return TRUSTED_PROXIES.check(address, family === 6 ? "ipv6" : "ipv4");
  } catch {
    return false;
  }
}

function forwardedForEntries(headers: Headers): string[] {
  return (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => normalize(entry.trim()))
    .filter(Boolean);
}

let warnedAboutMissingPeer = false;

function warnOnceAboutMissingPeer() {
  if (warnedAboutMissingPeer) {
    return;
  }
  warnedAboutMissingPeer = true;
  console.warn(
    `[client-ip] No ${PEER_IP_HEADER} header: the app was not started through server.mjs (use \`pnpm start\` or the Docker image, not \`next start\`). Per-IP rate limits now share one bucket.`
  );
}

/** The client IP for rate limiting.
 *
 * Nothing in `X-Forwarded-For` can be trusted by itself: a client can send any
 * value, and Next only fills it from the socket when the client sent none. So
 * the decision starts from the TCP peer that server.mjs records in
 * `PEER_IP_HEADER`:
 *
 * - A peer that is not a private/loopback address is the client itself (direct
 *   access) or an outside proxy we know nothing about. Its address is the
 *   answer and `X-Forwarded-For` is ignored, so it cannot be forged.
 * - A private/loopback peer is a reverse proxy on our own machine or network.
 *   It appends the address it saw to `X-Forwarded-For`, so the header is read
 *   from the right, skipping further proxies of ours, and the first address
 *   that is not one of ours is the client. Entries left of it are the client's
 *   own claim and are never read. If every entry is private (a client on the
 *   same LAN) the left-most is the client; with no header the peer is.
 *
 * `x-real-ip` is deliberately ignored: only some proxies set it, and the ones
 * that don't leave a client-supplied value in place.
 *
 * Without the header the app was not started through server.mjs. In production
 * that means no address is known, so everyone shares one bucket (the safe
 * direction); in development (`next dev`) the right-most `X-Forwarded-For`
 * entry stands in, so a local run still gets a usable address. */
export function resolveClientIp(
  headers: Headers,
  production = process.env.NODE_ENV === "production"
): string {
  const rawPeer = headers.get(PEER_IP_HEADER)?.trim();
  if (!rawPeer) {
    if (production) {
      warnOnceAboutMissingPeer();
      return UNKNOWN_CLIENT_IP;
    }
    return forwardedForEntries(headers).at(-1) ?? UNKNOWN_CLIENT_IP;
  }

  const peer = normalize(rawPeer);
  if (!isTrustedProxy(peer)) {
    return peer;
  }

  const entries = forwardedForEntries(headers);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as string;
    if (!isTrustedProxy(entry)) {
      return entry.slice(0, MAX_KEY_LENGTH);
    }
  }
  return entries[0] ?? peer;
}

/** Client IP for a request. The one place an IP is derived from headers: every
 * per-IP limit goes through it. */
export function getClientIp(request: { headers: Headers }): string {
  return resolveClientIp(request.headers);
}

/** Copy of `request` carrying the trusted client IP in `CLIENT_IP_HEADER`. Any
 * value the client sent for that header is replaced, or dropped when no
 * trustworthy address exists, so it cannot be injected.
 *
 * The copy is built from `request`'s public fields, never `new Request(request,
 * ...)`. In a route handler Next passes a `Proxy` around its `NextRequest`, and
 * Node 24's undici reads the input's `#state` private field in that
 * constructor, which a `Proxy` does not forward: it threw "Cannot read private
 * member #state" and every /api/auth call returned 500. */
export function withTrustedClientIp(request: Request): Request {
  const ip = getClientIp(request);
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  if (ip !== UNKNOWN_CLIENT_IP) {
    headers.set(CLIENT_IP_HEADER, ip);
  }
  const { method } = request;
  // `duplex` is required for a stream body but missing from the DOM typings.
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    // GET and HEAD must not carry a body; `request.body` is already null there.
    body: method === "GET" || method === "HEAD" ? null : request.body,
    duplex: "half",
    signal: request.signal,
  };
  return new Request(request.url, init);
}
