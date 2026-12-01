import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";
import { withTrustedClientIp } from "@/lib/client-ip";

// Better Auth reads the client IP only from the private header set here (see
// `advanced.ipAddress` in lib/auth.ts), which always replaces anything the
// client sent. Its limiter and the session `ip_address` therefore use the same
// trusted address as every other limit in the app.
export const { GET, POST } = toNextJsHandler((request: Request) =>
  auth.handler(withTrustedClientIp(request))
);
