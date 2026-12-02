// Production entry point: `pnpm start` and the Docker image run this instead of
// `next start`.
//
// Why it exists: a route handler cannot see the TCP peer. Next fills
// `X-Forwarded-For` from the socket only when the client sent none, so with the
// port reachable directly a client could send its own and pick the address it
// is rate-limited under. This wrapper records the real socket address in the
// private `x-docket-peer-ip` header on every request (replacing whatever the
// client sent), and lib/client-ip.ts decides from there whether
// `X-Forwarded-For` may be read at all.
//
// Everything else is stock Next.js, started through its documented custom
// server API (https://nextjs.org/docs/app/guides/custom-server).
//
// Plain JS on purpose: no compile step, runs with `node server.mjs`.

import http from "node:http";
import { pathToFileURL } from "node:url";

/** Must match PEER_IP_HEADER in lib/client-ip.ts. */
const PEER_IP_HEADER = "x-docket-peer-ip";

/** `::ffff:1.2.3.4` (how Node reports an IPv4 peer on a dual-stack socket)
 * becomes `1.2.3.4`. Anything else is returned unchanged.
 * @param {string | undefined} address
 * @returns {string | undefined}
 */
export function normalizePeerAddress(address) {
  if (typeof address !== "string") {
    return;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped ? mapped[1] : address;
}

/** Overwrite the peer header with the socket's remote address, dropping any
 * value the client sent. Runs before Next sees the request.
 * @param {{
 *   headers: Record<string, string | string[] | undefined>,
 *   socket: { remoteAddress?: string | undefined }
 * }} req
 */
export function stampPeerIp(req) {
  const peer = normalizePeerAddress(req.socket.remoteAddress);
  if (peer) {
    req.headers[PEER_IP_HEADER] = peer;
  } else {
    delete req.headers[PEER_IP_HEADER];
  }
}

async function main() {
  // `next start` sets this itself. Without it Next would start in a mixed mode.
  process.env.NODE_ENV ??= "production";

  const port = Number(process.env.PORT) || 3000;
  // Not HOSTNAME: Docker sets it to the container id in every container, and
  // binding to that would make 127.0.0.1 (the image HEALTHCHECK) unreachable.
  // `next start` does not read it either; its default is all interfaces.
  const hostname = process.env.DOCKET_BIND_HOST || "0.0.0.0";

  const { default: next } = await import("next");
  const app = next({ dev: false, hostname, port });
  await app.prepare();
  const handle = app.getRequestHandler();
  const upgrade = app.getUpgradeHandler();

  const server = http.createServer((req, res) => {
    stampPeerIp(req);
    handle(req, res).catch((error) => {
      console.error(`Failed to handle request for ${req.url}`, error);
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      res.end("Internal Server Error");
    });
  });
  server.on("upgrade", (req, socket, head) => {
    stampPeerIp(req);
    upgrade(req, socket, head).catch((error) => {
      console.error(`Failed to handle upgrade for ${req.url}`, error);
      socket.destroy();
    });
  });

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`[server] received ${signal}, shutting down`);
    // Give in-flight requests a few seconds, then leave regardless.
    setTimeout(() => process.exit(0), 10_000).unref();
    server.close(() => {
      app.close().finally(() => process.exit(0));
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.on("error", (error) => {
    console.error("[server] failed to start", error);
    process.exit(1);
  });
  server.listen(port, hostname, () => {
    console.log(`[server] listening on http://${hostname}:${port}`);
  });
}

// Only start when run as `node server.mjs`, not when a test imports the helpers.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error("[server] failed to start", error);
    process.exit(1);
  });
}
