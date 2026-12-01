import { enqueueEmail } from "@/lib/email";
import type { EmailChangeNoticeKind } from "@/lib/email/components/email-change-notice";
import { emailChangeConfirmTemplate } from "@/lib/email/templates/email-change-confirm";
import { emailChangeNoticeTemplate } from "@/lib/email/templates/email-change-notice";
import { env } from "@/lib/env";
import { getEmailBranding } from "@/lib/settings";

/** The confirmation link goes to the NEW address, so only the person who can
 * read that inbox can finish the change. */
export async function sendEmailChangeConfirmation(
  newEmail: string,
  token: string
): Promise<void> {
  const confirmUrl = `${env.NEXT_PUBLIC_APP_URL}/confirm-email?token=${encodeURIComponent(token)}`;
  const { html, text } = await emailChangeConfirmTemplate({
    newEmail,
    confirmUrl,
  });
  const { productName } = await getEmailBranding();
  await enqueueEmail({
    to: newEmail,
    subject: `Confirm your new ${productName} email`,
    html,
    text,
  });
}

/** A short heads-up to the OLD address, so a hijacked session cannot move the
 * account without its owner hearing about it. Carries no link. */
export async function sendEmailChangeNotice(
  oldEmail: string,
  newEmail: string,
  kind: EmailChangeNoticeKind
): Promise<void> {
  const { html, text } = await emailChangeNoticeTemplate({ kind, newEmail });
  const { productName } = await getEmailBranding();
  await enqueueEmail({
    to: oldEmail,
    subject:
      kind === "requested"
        ? `An email change was requested on your ${productName} account`
        : `Your ${productName} email address was changed`,
    html,
    text,
  });
}
