import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_IP_HEADER,
  getClientIp,
  resolveClientIp,
  withTrustedClientIp,
} from "@/lib/client-ip";

// Every per-IP rate limit (ticket form, customer comment/close/reopen,
// my-tickets, Better Auth's own limiter) is keyed by this value. If it returns
// the same thing for everyone, one abuser locks out every customer; if it
// trusts a part of X-Forwarded-For the client controls, an abuser rotates it
// freely. A reverse proxy APPENDS the address it saw, so the entry to trust is
// counted from the right, by the number of proxies in front of Docket.

function headersWith(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

describe("resolveClientIp with one proxy (the default)", () => {
  it("returns the single entry a proxy that replaces the header sends", () => {
    expect(
      resolveClientIp(headersWith({ "x-forwarded-for": "203.0.113.7" }), 1)
    ).toBe("203.0.113.7");
  });

  it("takes the right-most entry, which the proxy appended", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "198.51.100.99, 203.0.113.7" }),
        1
      )
    ).toBe("203.0.113.7");
  });

  it("ignores any number of client-supplied left-most entries", () => {
    expect(
      resolveClientIp(
        headersWith({
          "x-forwarded-for": "1.1.1.1, 2.2.2.2, 3.3.3.3, 203.0.113.7",
        }),
        1
      )
    ).toBe("203.0.113.7");
  });

  it("trims whitespace around entries", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "  9.9.9.9 ,   203.0.113.7  " }),
        1
      )
    ).toBe("203.0.113.7");
  });

  it("skips empty entries so a stray comma cannot shift the index", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "9.9.9.9,, 203.0.113.7" }),
        1
      )
    ).toBe("203.0.113.7");
  });

  it("handles IPv6 addresses", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "9.9.9.9, 2001:db8::1" }),
        1
      )
    ).toBe("2001:db8::1");
  });

  it("ignores x-real-ip, which a client can set behind a proxy that leaves it alone", () => {
    expect(
      resolveClientIp(
        headersWith({
          "x-forwarded-for": "203.0.113.7",
          "x-real-ip": "6.6.6.6",
        }),
        1
      )
    ).toBe("203.0.113.7");
    expect(resolveClientIp(headersWith({ "x-real-ip": "6.6.6.6" }), 1)).toBe(
      "unknown"
    );
  });

  it("returns unknown when the header is missing, empty or blank", () => {
    expect(resolveClientIp(headersWith({}), 1)).toBe("unknown");
    expect(resolveClientIp(headersWith({ "x-forwarded-for": "" }), 1)).toBe(
      "unknown"
    );
    expect(resolveClientIp(headersWith({ "x-forwarded-for": " , " }), 1)).toBe(
      "unknown"
    );
  });
});

describe("resolveClientIp with two proxies (CDN plus proxy)", () => {
  it("returns the address the outer proxy saw", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "203.0.113.7, 172.16.0.5" }),
        2
      )
    ).toBe("203.0.113.7");
  });

  it("ignores a spoofed left-most entry", () => {
    expect(
      resolveClientIp(
        headersWith({ "x-forwarded-for": "6.6.6.6, 203.0.113.7, 172.16.0.5" }),
        2
      )
    ).toBe("203.0.113.7");
  });

  it("falls back to the first entry when the list is shorter than the hop count", () => {
    expect(
      resolveClientIp(headersWith({ "x-forwarded-for": "203.0.113.7" }), 2)
    ).toBe("203.0.113.7");
    expect(
      resolveClientIp(headersWith({ "x-forwarded-for": "203.0.113.7" }), 5)
    ).toBe("203.0.113.7");
  });
});

describe("resolveClientIp with no proxy (TRUSTED_PROXY_HOPS=0)", () => {
  it("trusts neither header and returns one fixed bucket", () => {
    // Next fills x-forwarded-for from the socket only when the client sent
    // none, so a client that sends its own wins. There is no trustworthy
    // address to read, so everyone shares one (over-limiting) bucket.
    expect(
      resolveClientIp(
        headersWith({
          "x-forwarded-for": "203.0.113.7",
          "x-real-ip": "198.51.100.4",
        }),
        0
      )
    ).toBe("untrusted");
    expect(resolveClientIp(headersWith({}), 0)).toBe("untrusted");
  });
});

describe("getClientIp", () => {
  it("applies TRUSTED_PROXY_HOPS, which defaults to 1", () => {
    // vitest.config.ts does not set TRUSTED_PROXY_HOPS, so the default applies.
    expect(
      getClientIp({
        headers: headersWith({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }),
      })
    ).toBe("203.0.113.7");
  });
});

describe("TRUSTED_PROXY_HOPS", () => {
  const spoofed = headersWith({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" });

  async function loadWith(value: string) {
    vi.resetModules();
    vi.stubEnv("TRUSTED_PROXY_HOPS", value);
    return import("@/lib/client-ip");
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is read by getClientIp", async () => {
    expect((await loadWith("0")).getClientIp({ headers: spoofed })).toBe(
      "untrusted"
    );
    expect((await loadWith("2")).getClientIp({ headers: spoofed })).toBe(
      "6.6.6.6"
    );
  });

  it("falls back to 1 when blank", async () => {
    expect((await loadWith("")).getClientIp({ headers: spoofed })).toBe(
      "203.0.113.7"
    );
  });

  it("refuses to boot with a negative, fractional or non-numeric value", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const bad of ["-1", "1.5", "abc"]) {
      await expect(loadWith(bad)).rejects.toThrow(
        "Invalid environment variables"
      );
    }
  });
});

describe("withTrustedClientIp", () => {
  function post(headers: Record<string, string>) {
    return new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ email: "a@example.com" }),
    });
  }

  it("sets the private header to the trusted address", () => {
    const request = withTrustedClientIp(
      post({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" })
    );
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
  });

  it("replaces a client-supplied value of the private header", () => {
    const request = withTrustedClientIp(
      post({
        [CLIENT_IP_HEADER]: "6.6.6.6",
        "x-forwarded-for": "203.0.113.7",
      })
    );
    expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
  });

  it("removes a client-supplied value when no address can be trusted", () => {
    const request = withTrustedClientIp(
      post({ [CLIENT_IP_HEADER]: "6.6.6.6" })
    );
    expect(request.headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  it("keeps method, url, other headers and the body", async () => {
    const request = withTrustedClientIp(
      post({ cookie: "a=b", "x-forwarded-for": "203.0.113.7" })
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
          "x-forwarded-for": "203.0.113.7",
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
          headers: { "x-forwarded-for": "203.0.113.7" },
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
          post({ cookie: "a=b", "x-forwarded-for": "6.6.6.6, 203.0.113.7" })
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
            "x-forwarded-for": "203.0.113.7",
          })
        )
      );
      expect(request.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
    });

    it("still drops a client-supplied private header with no trusted address", () => {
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
        "x-forwarded-for": "203.0.113.7",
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
