import { describe, expect, it } from "vitest";
import { attachmentContentDisposition } from "@/lib/content-disposition";

// A response header value must be Latin-1 and free of line breaks, so a stored
// filename such as "日本語.pdf" has to be encoded, not interpolated: building the
// Headers with it throws, which the public attachment route turned into a 500.

describe("attachmentContentDisposition", () => {
  it("leaves a plain ASCII filename exactly as before", () => {
    expect(attachmentContentDisposition("report 2024.pdf")).toBe(
      'attachment; filename="report 2024.pdf"'
    );
  });

  it("gives a non-ASCII filename an ASCII fallback plus the UTF-8 form", () => {
    expect(attachmentContentDisposition("résumé 日本.pdf")).toBe(
      "attachment; filename=\"r_sum_ __.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC.pdf"
    );
  });

  it("produces a value a Headers object accepts, whatever the name holds", () => {
    for (const name of [
      "日本語.pdf",
      "emoji 😀.png",
      "line\r\nbreak.txt",
      'quote"s.txt',
      "back\\slash.txt",
      "tab\there.txt",
      "it's (1)*.txt",
    ]) {
      const value = attachmentContentDisposition(name);
      expect(() => new Headers({ "Content-Disposition": value })).not.toThrow();
      expect(value).not.toMatch(/[\r\n]/);
    }
  });

  it("cannot be used to end the quoted filename early or add parameters", () => {
    const value = attachmentContentDisposition('a"; filename="evil.exe');
    // The quote is dropped from the fallback and %-encoded in the UTF-8 form,
    // so the only quotes left are the pair around the whole name.
    expect(value).toBe(
      "attachment; filename=\"a; filename=evil.exe\"; filename*=UTF-8''a%22%3B%20filename%3D%22evil.exe"
    );
    expect(value.match(/"/g)).toHaveLength(2);
  });

  it("percent-encodes the characters encodeURIComponent leaves bare but RFC 5987 does not allow", () => {
    expect(attachmentContentDisposition("é'()*.txt")).toContain(
      "filename*=UTF-8''%C3%A9%27%28%29%2A.txt"
    );
  });

  it("falls back to a fixed name when nothing printable is left", () => {
    expect(attachmentContentDisposition("")).toBe(
      'attachment; filename="download"'
    );
  });
});
