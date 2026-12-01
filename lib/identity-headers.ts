// proxy.ts forwards the signed-in user's name and email to route handlers as
// request headers. HTTP header values must be ByteStrings: Headers.set() throws
// for any character above U+00FF (names like "张伟" or "Иван", emoji) and for
// embedded newlines. The values therefore travel percent-encoded.

export function encodeIdentityHeader(value: string): string {
  return encodeURIComponent(value);
}

/** Inverse of `encodeIdentityHeader`. A value that isn't valid percent-encoding
 * is returned as-is rather than thrown on. */
export function decodeIdentityHeader(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
