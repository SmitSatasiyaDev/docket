import { describe, expect, it } from "vitest";
import {
  decodeIdentityHeader,
  encodeIdentityHeader,
} from "@/lib/identity-headers";

// proxy.ts forwards the signed-in user's name and email to route handlers as
// request headers. Headers.set() throws a ByteString error for any character
// above U+00FF and for embedded newlines, so the values travel percent-encoded.

describe("identity header encoding", () => {
  it.each([
    ["ASCII", "Jane Doe"],
    ["CJK", "张伟"],
    ["Cyrillic", "Иван"],
    ["Latin-1 plus beyond", "Łukasz"],
    ["emoji", "Sam 🚀"],
    ["embedded newline", "line one\nline two"],
    ["a literal percent sign", "100% Jane"],
    ["empty string", ""],
  ])("round-trips %s", (_label, value) => {
    expect(decodeIdentityHeader(encodeIdentityHeader(value))).toBe(value);
  });

  it("produces a value Headers.set() accepts for names outside Latin-1", () => {
    for (const value of ["张伟", "Иван", "🚀", "a\nb", "a\r\nb"]) {
      const headers = new Headers();
      expect(() =>
        headers.set("x-user-name", encodeIdentityHeader(value))
      ).not.toThrow();
    }
  });

  it("proves the raw value is what crashed: Headers.set throws on it", () => {
    expect(() => new Headers().set("x-user-name", "张伟")).toThrow();
    expect(() => new Headers().set("x-user-name", "a\nb")).toThrow();
  });

  it("falls back to the raw value when decoding fails", () => {
    expect(decodeIdentityHeader("%E0%A4%A")).toBe("%E0%A4%A");
    expect(decodeIdentityHeader("100%")).toBe("100%");
  });

  it("does not throw on a lone percent sign", () => {
    expect(() => decodeIdentityHeader("%")).not.toThrow();
  });

  it("leaves plain ASCII untouched", () => {
    expect(decodeIdentityHeader("admin@example.com")).toBe("admin@example.com");
  });
});
