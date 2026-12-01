import type { BetterAuthOptions } from "better-auth";
import { env } from "@/lib/env";

/** Header Docket sets on requests it hands to Better Auth, so Better Auth keys
 * its own rate limiter (and the session `ip_address`) on the same trusted
 * address as the rest of the app. Private to the server: `withTrustedClientIp`
 * always overwrites or removes whatever the client sent. */
export const CLIENT_IP_HEADER = "x-docket-client-ip";

/** `advanced` option for `betterAuth()`: read the client IP from
 * `CLIENT_IP_HEADER` only. Better Auth documents that headers listed here must
 * be ones "your proxy or server code sets, replacing any client value" — which
 * `withTrustedClientIp` does for every request to /api/auth. */
export const AUTH_ADVANCED_IP_OPTIONS: BetterAuthOptions["advanced"] = {
  ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
};

/** Returned when `TRUSTED_PROXY_HOPS=0`: nothing readable is trustworthy, so
 * every caller shares one bucket. */
export const UNTRUSTED_CLIENT_IP = "untrusted";

/** Returned when a proxy is expected but sent no usable `X-Forwarded-For`. */
export const UNKNOWN_CLIENT_IP = "unknown";

/** The client IP for rate limiting.
 *
 * A reverse proxy appends the address it saw to `X-Forwarded-For`, so the
 * left-most entry is whatever the client chose to send and only the entries the
 * proxies added can be trusted. With `hops` proxies in front, the address the
 * outermost one saw is `hops` entries from the right. A shorter list falls back
 * to its first entry.
 *
 * `x-real-ip` is deliberately ignored: only some proxies set it, and the ones
 * that don't leave a client-supplied value in place. Nothing is lost by this:
 * Next fills `X-Forwarded-For` from the socket whenever the header is absent,
 * so behind a proxy that sends none the result is the proxy's own address (one
 * shared bucket, the safe direction).
 *
 * `hops === 0` means Docket faces the internet. Next only fills
 * `X-Forwarded-For` from the socket when the client sent none, so a client that
 * sends its own wins, and route handlers cannot reach the socket address
 * otherwise. No address is trustworthy, so everyone shares one bucket. */
export function resolveClientIp(headers: Headers, hops: number): string {
  if (hops <= 0) {
    return UNTRUSTED_CLIENT_IP;
  }
  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const entry = entries[Math.max(0, entries.length - hops)];
  return entry ?? UNKNOWN_CLIENT_IP;
}

/** Client IP for a request, using the configured `TRUSTED_PROXY_HOPS`. The one
 * place an IP is derived from headers: every per-IP limit goes through it. */
export function getClientIp(request: { headers: Headers }): string {
  return resolveClientIp(request.headers, env.TRUSTED_PROXY_HOPS);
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
  if (ip !== UNTRUSTED_CLIENT_IP && ip !== UNKNOWN_CLIENT_IP) {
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
