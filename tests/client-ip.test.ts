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
});
