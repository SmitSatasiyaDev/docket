import { describe, expect, it } from "vitest";
import { loginErrorMessage, SIGN_IN_DISABLED_ERRORS } from "@/lib/login-errors";

// /login?error=<code> is where lib/auth-policy.ts sends someone who followed a
// magic link or Google's redirect for a method the admin has since turned off.

describe("loginErrorMessage", () => {
  it("explains a disabled magic link", () => {
    expect(loginErrorMessage(SIGN_IN_DISABLED_ERRORS.magicLink)).toMatch(
      /magic link/i
    );
  });

  it("explains a disabled Google sign-in", () => {
    expect(loginErrorMessage(SIGN_IN_DISABLED_ERRORS.google)).toMatch(
      /google/i
    );
  });

  it("shows nothing for a missing or unknown code, so a crafted URL cannot put its own text on the page", () => {
    expect(loginErrorMessage(null)).toBeNull();
    expect(loginErrorMessage("")).toBeNull();
    expect(loginErrorMessage("<b>send money</b>")).toBeNull();
    expect(loginErrorMessage("INVALID_TOKEN")).toBeNull();
  });
});
