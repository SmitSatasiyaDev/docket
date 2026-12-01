import { ConfirmEmailChangeForm } from "@/app/(auth)/_components/confirm-email-change-form";
import { getEmailChangeRequest } from "@/lib/email-change";
import {
  getPlatformSettings,
  resolveBrandName,
  resolveLogoUrl,
} from "@/lib/settings";

export const metadata = {
  title: "Confirm email change",
};

// Token state and brand settings come from the database — read per request.
export const dynamic = "force-dynamic";

// Lives in (auth), outside the proxy matcher, because the link is opened from
// an inbox that may be in a browser with no Docket session. This page only
// READS the token (mail scanners prefetch links); it is spent by the button's
// POST in confirmEmailChangeAction.
export default async function ConfirmEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  const rawToken = typeof token === "string" ? token : "";
  const [settings, pending] = await Promise.all([
    getPlatformSettings(),
    rawToken ? getEmailChangeRequest(rawToken) : null,
  ]);

  return (
    <ConfirmEmailChangeForm
      brandName={resolveBrandName(settings.brandName)}
      logoUrl={resolveLogoUrl(settings.logoKey)}
      newEmail={pending?.newEmail ?? null}
      token={rawToken}
    />
  );
}
