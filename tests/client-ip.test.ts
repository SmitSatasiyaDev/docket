import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_IP_HEADER,
  getClientIp,
  PEER_IP_HEADER,
  resolveClientIp,
  UNKNOWN_CLIENT_IP,
  withTrustedClientIp,
} from "@/lib/client-ip";
import { normalizePeerAddress, stampPeerIp } from "../server.mjs";

// Every per-IP rate limit (ticket form, customer comment/close/reopen,
// my-tickets, Better Auth's own limiter) is keyed by this value. If it returns
// the same thing for everyone, one abuser locks out every customer; if it
// trusts a part of X-Forwarded-For the client controls, an abuser rotates it
// freely.
//
// server.mjs records the TCP peer in `x-docket-peer-ip`. Only when that peer is
// a private/loopback address (a reverse proxy on the same machine or Docker
// network) is X-Forwarded-For read at all, and then from the right, skipping
// our own proxies.

function headersWith(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

function viaPeer(peer: string, forwardedFor?: string): Headers {
  return headersWith({
    [PEER_IP_HEADER]: peer,
    ...(forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor }),
  });
}

describe("resolveClientIp with a public peer (direct access)", () => {
  it("returns the peer and ignores a forged X-Forwarded-For", () => {
    expect(resolveClientIp(viaPeer("203.0.113.7", "6.6.6.6"), true)).toBe(
      "203.0.113.7"
    );
    expect(
      resolveClientIp(viaPeer("203.0.113.7", "10.0.0.1, 6.6.6.6"), true)
    ).toBe("203.0.113.7");
  });

  it("returns a public IPv6 peer", () => {
    expect(resolveClientIp(viaPeer("2001:db8::1", "6.6.6.6"), true)).toBe(
      "2001:db8::1"
    );
  });

  it("does not trust an address just outside a private range", () => {
    for (const peer of [
      "172.32.0.1",
      "172.15.255.255",
      "11.0.0.1",
      "192.169.0.1",
      "169.253.0.1",
      "fec0::1",
    ]) {
      expect(resolveClientIp(viaPeer(peer, "6.6.6.6"), true)).toBe(peer);
    }
  });
});

describe("resolveClientIp with a trusted peer (reverse proxy)", () => {
  it("takes the entry the proxy appended, not the forged left-most one", () => {
    expect(
      resolveClientIp(viaPeer("172.18.0.2", "6.6.6.6, 203.0.113.7"), true)
    ).toBe("203.0.113.7");
  });

  it("returns the only entry a proxy that replaces the header sends", () => {
    expect(resolveClientIp(viaPeer("127.0.0.1", "203.0.113.7"), true)).toBe(
      "203.0.113.7"
    );
  });

  it("skips several private proxies from the right", () => {
    expect(
      resolveClientIp(
        viaPeer(
          "172.18.0.2",
          "6.6.6.6, 203.0.113.7, 10.0.0.5, 192.168.1.1, 169.254.1.1"
        ),
        true
      )
    ).toBe("203.0.113.7");
  });

  it("stops at the first untrusted entry from the right", () => {
    // A public address in the middle is where the trusted chain ends. What sits
    // left of it is the client's claim.
    expect(
      resolveClientIp(
        viaPeer("10.0.0.2", "6.6.6.6, 203.0.113.7, 198.51.100.1"),
        true
      )
    ).toBe("198.51.100.1");
  });

  it("returns the left-most entry when every entry is private (LAN client)", () => {
    expect(
      resolveClientIp(viaPeer("10.0.0.2", "192.168.1.50, 10.0.0.1"), true)
    ).toBe("192.168.1.50");
  });

  it("returns the peer when X-Forwarded-For is missing, empty or blank", () => {
    expect(resolveClientIp(viaPeer("10.0.0.2"), true)).toBe("10.0.0.2");
    expect(resolveClientIp(viaPeer("10.0.0.2", ""), true)).toBe("10.0.0.2");
    expect(resolveClientIp(viaPeer("10.0.0.2", " , "), true)).toBe("10.0.0.2");
  });

  it("trims whitespace and skips empty entries", () => {
    expect(
      resolveClientIp(viaPeer("10.0.0.2", "9.9.9.9,,  203.0.113.7  ,"), true)
    ).toBe("203.0.113.7");
  });

  it("returns an invalid entry rather than skipping past it", () => {
    expect(
      resolveClientIp(viaPeer("10.0.0.2", "203.0.113.7, not-an-ip"), true)
    ).toBe("not-an-ip");
  });

  it("caps the length of an invalid entry used as a rate-limit key", () => {
    const junk = "x".repeat(5000);
    expect(resolveClientIp(viaPeer("10.0.0.2", junk), true)).toHaveLength(64);
  });

  it("handles IPv6 clients and proxies", () => {
    expect(
      resolveClientIp(
        viaPeer("::1", "6.6.6.6, 2001:db8::1, fd00::5, fe80::1"),
        true
      )
    ).toBe("2001:db8::1");
    expect(resolveClientIp(viaPeer("fd12:3456::2", "2001:db8::9"), true)).toBe(
      "2001:db8::9"
    );
  });

  it("treats IPv4-mapped IPv6 like the IPv4 address", () => {
    expect(
      resolveClientIp(viaPeer("::ffff:172.18.0.2", "203.0.113.7"), true)
    ).toBe("203.0.113.7");
    expect(
      resolveClientIp(viaPeer("10.0.0.2", "203.0.113.7, ::ffff:10.0.0.9"), true)
    ).toBe("203.0.113.7");
    expect(
      resolveClientIp(viaPeer("10.0.0.2", "::ffff:203.0.113.7"), true)
    ).toBe("203.0.113.7");
    // A mapped public peer is a public peer, so a forged header is ignored.
    expect(
      resolveClientIp(viaPeer("::ffff:203.0.113.7", "6.6.6.6"), true)
    ).toBe("203.0.113.7");
  });

  it("ignores x-real-ip, which a client can set behind a proxy that leaves it alone", () => {
    const headers = viaPeer("10.0.0.2", "203.0.113.7");
    headers.set("x-real-ip", "6.6.6.6");
    expect(resolveClientIp(headers, true)).toBe("203.0.113.7");
    expect(
      resolveClientIp(
        headersWith({
          [PEER_IP_HEADER]: "203.0.113.7",
          "x-real-ip": "6.6.6.6",
        }),
        true
      )
    ).toBe("203.0.113.7");
  });
});

describe("resolveClientIp without the server wrapper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("in production returns one shared bucket and ignores X-Forwarded-For", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(
      resolveClientIp(headersWith({ "x-forwarded-for": "6.6.6.6" }), true)
    ).toBe(UNKNOWN_CLIENT_IP);
    expect(resolveClientIp(headersWith({}), true)).toBe(UNKNOWN_CLIENT_IP);
  });

  it("in production warns once that the app must be started through server.mjs", async () => {
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fresh = await import("@/lib/client-ip");
    fresh.resolveClientIp(headersWith({}), true);
    fresh.resolveClientIp(headersWith({}), true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("server.mjs");
  });

  it("outside production falls back to the right-most X-Forwarded-For entry", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }),
        false
      )
    ).toBe("203.0.113.7");
    expect(resolveClientIp(headersWith({}), false)).toBe(UNKNOWN_CLIENT_IP);
  });
});

describe("getClientIp", () => {
  it("uses the peer header (tests run outside production)", () => {
    expect(getClientIp({ headers: viaPeer("203.0.113.7", "6.6.6.6") })).toBe(
      "203.0.113.7"
    );
  });
});

describe("normalizePeerAddress", () => {
  it("unwraps IPv4-mapped IPv6 and leaves everything else alone", () => {
    expect(normalizePeerAddress("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizePeerAddress("::FFFF:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizePeerAddress("1.2.3.4")).toBe("1.2.3.4");
    expect(normalizePeerAddress("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizePeerAddress(undefined)).toBeUndefined();
  });
});

describe("stampPeerIp (server.mjs)", () => {
  it("replaces a client-sent peer header with the socket address", () => {
    const req = {
      headers: { [PEER_IP_HEADER]: "10.0.0.1", host: "x" } as Record<
        string,
        string | string[] | undefined
      >,
      socket: { remoteAddress: "::ffff:203.0.113.7" },
    };
    stampPeerIp(req);
    expect(req.headers[PEER_IP_HEADER]).toBe("203.0.113.7");
    expect(req.headers.host).toBe("x");
  });

  it("removes the header when the socket has no address", () => {
    const req = {
      headers: { [PEER_IP_HEADER]: "10.0.0.1" } as Record<
        string,
        string | string[] | undefined
      >,
      socket: { remoteAddress: undefined },
    };
    stampPeerIp(req);
    expect(PEER_IP_HEADER in req.headers).toBe(false);
  });

  it("over a real socket: a forged peer header cannot make a direct client look private", async () => {
    const server = createServer((req, res) => {
      stampPeerIp(req);
      res.end(String(req.headers[PEER_IP_HEADER]));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          headers: {
            [PEER_IP_HEADER]: "6.6.6.6",
            "x-forwarded-for": "7.7.7.7",
          },
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => resolve(data));
        }
      );
      req.on("error", reject);
      req.end();
    });
    server.close();
    // The loopback client is what the socket says, never the forged value.
    expect(body).toBe("127.0.0.1");
  });
});

describe("withTrustedClientIp", () => {
  // Production, but started with plain `next start`: no peer header, so no
  // address is trustworthy and the private header must stay absent.
  function inProductionWithoutWrapper() {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function post(headers: Record<string, string>) {
    return new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ email: "a@example.com" }),
    });
  }

  it("sets the private header to the trusted address", () => {
    const request = withTrustedClientIp(
      post({
        [PEER_IP_HEADER]: "172.18.0.2",
        "x-forwarded-for": "6.6.6.6, 203.0.113.7",
      })
    );
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
  });

  it("replaces a client-supplied value of the private header", () => {
    const request = withTrustedClientIp(
      post({
        [CLIENT_IP_HEADER]: "6.6.6.6",
        [PEER_IP_HEADER]: "203.0.113.7",
      })
    );
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
  });

  it("ignores a forged X-Forwarded-For from a direct public client", () => {
    const request = withTrustedClientIp(
      post({ [PEER_IP_HEADER]: "203.0.113.7", "x-forwarded-for": "6.6.6.6" })
    );
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
  });

  it("removes a client-supplied value when no address can be trusted", () => {
    inProductionWithoutWrapper();
    const request = withTrustedClientIp(
      post({ [CLIENT_IP_HEADER]: "6.6.6.6", "x-forwarded-for": "5.5.5.5" })
    );
    expect(request.headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  it("keeps method, url, other headers and the body", async () => {
    const request = withTrustedClientIp(
      post({ cookie: "a=b", [PEER_IP_HEADER]: "203.0.113.7" })
    );
    expect(request.method).toBe("POST");
    expect(request.url).toBe("http://localhost:3000/api/auth/sign-in/email");
    expect(request.headers.get("cookie")).toBe("a=b");
    expect(await request.json()).toEqual({ email: "a@example.com" });
  });

  it("round-trips a form-encoded POST body (OAuth callbacks)", async () => {
    const request = withTrustedClientIp(
      new Request("http://localhost:3000/api/auth/callback/apple", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          [PEER_IP_HEADER]: "203.0.113.7",
        },
        body: "code=abc&state=xyz",
      })
    );
    expect(request.method).toBe("POST");
    expect(request.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded"
    );
    expect(await request.text()).toBe("code=abc&state=xyz");
  });

  it("gives GET and HEAD requests no body", () => {
    for (const method of ["GET", "HEAD"]) {
      const request = withTrustedClientIp(
        new Request("http://localhost:3000/api/auth/get-session?x=1", {
          method,
          headers: { [PEER_IP_HEADER]: "203.0.113.7" },
        })
      );
      expect(request.method).toBe(method);
      expect(request.url).toBe(
        "http://localhost:3000/api/auth/get-session?x=1"
      );
      expect(request.body).toBeNull();
      expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
    }
  });

  it("carries the abort signal", () => {
    const controller = new AbortController();
    const request = withTrustedClientIp(
      new Request("http://localhost:3000/api/auth/get-session", {
        signal: controller.signal,
      })
    );
    expect(request.signal.aborted).toBe(false);
    controller.abort();
    expect(request.signal.aborted).toBe(true);
  });

  // In a route handler Next hands over a Proxy around its NextRequest
  // (`proxyNextRequest` in next/dist/server/route-modules/app-route/module.js).
  // `new Request(proxy)` makes Node 24's undici read `proxy.#state`, which a
  // Proxy does not forward, so it throws "Cannot read private member #state"
  // and every /api/auth call returned 500.
  describe("with the Proxy Next passes to route handlers", () => {
    function nextRouteHandlerProxy(request: Request): Request {
      return new Proxy(request, {
        get(target, prop) {
          // Same receiver trick as Next: methods run against the real target.
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }

    it("keeps method, url, headers and the streamed body", async () => {
      const request = withTrustedClientIp(
        nextRouteHandlerProxy(
          post({
            cookie: "a=b",
            [PEER_IP_HEADER]: "172.18.0.2",
            "x-forwarded-for": "6.6.6.6, 203.0.113.7",
          })
        )
      );
      expect(request.method).toBe("POST");
      expect(request.url).toBe("http://localhost:3000/api/auth/sign-in/email");
      expect(request.headers.get("cookie")).toBe("a=b");
      expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
      expect(await request.json()).toEqual({ email: "a@example.com" });
    });

    it("still replaces a client-supplied private header", () => {
      const request = withTrustedClientIp(
        nextRouteHandlerProxy(
          post({
            [CLIENT_IP_HEADER]: "6.6.6.6",
            [PEER_IP_HEADER]: "203.0.113.7",
          })
        )
      );
      expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
    });

    it("still drops a client-supplied private header with no trusted address", () => {
      inProductionWithoutWrapper();
      const request = withTrustedClientIp(
        nextRouteHandlerProxy(post({ [CLIENT_IP_HEADER]: "6.6.6.6" }))
      );
      expect(request.headers.has(CLIENT_IP_HEADER)).toBe(false);
    });
  });

  // Whatever produced the input (another realm, another fetch implementation),
  // only its public Request surface may be relied on, never its internal slots.
  it("accepts a Request-like object that is not a Request instance", async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const foreign = {
      url: "http://localhost:3000/api/auth/sign-in/email",
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        [CLIENT_IP_HEADER]: "6.6.6.6",
        [PEER_IP_HEADER]: "203.0.113.7",
      }),
      body: new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(encoder.encode('{"email":"a@example.com"}'));
          stream.close();
        },
      }),
      signal: controller.signal,
    } as unknown as Request;
    const request = withTrustedClientIp(foreign);
    expect(request.method).toBe("POST");
    expect(request.url).toBe("http://localhost:3000/api/auth/sign-in/email");
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
    expect(await request.json()).toEqual({ email: "a@example.com" });
    controller.abort();
    expect(request.signal.aborted).toBe(true);
  });
});
