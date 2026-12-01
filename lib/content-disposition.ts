/** A `Content-Disposition: attachment` value for a stored filename.
 *
 * A header value must be Latin-1 and free of line breaks, so a name such as
 * "日本語.pdf" cannot go in as is (building the response throws). Browsers get
 * an ASCII `filename` fallback plus the real name in the RFC 6266 / RFC 5987
 * `filename*=UTF-8''…` form, which every current browser prefers. A name that
 * is already plain ASCII produces the same value as before: just `filename`. */
export function attachmentContentDisposition(filename: string): string {
  const fallback =
    filename
      .replace(/"/g, "")
      // Control characters (CR and LF would split the header), backslash
      // (escapes inside a quoted string) and anything outside printable ASCII.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
      .replace(/[\u0000-\u001f\u007f\\]|[^ -~]/g, "_")
      .trim() || "download";

  if (fallback === filename || !filename) {
    return `attachment; filename="${fallback}"`;
  }

  // encodeURIComponent leaves ! ' ( ) * bare; RFC 5987 does not allow ' ( ) *.
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
