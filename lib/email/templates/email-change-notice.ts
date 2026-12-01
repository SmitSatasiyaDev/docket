import { createElement } from "react";
import {
  EmailChangeNoticeEmail,
  type EmailChangeNoticeKind,
} from "@/lib/email/components/email-change-notice";
import { renderEmailTemplate } from "@/lib/email/renderer";
import { getEmailBranding } from "@/lib/settings";

export async function emailChangeNoticeTemplate({
  kind,
  newEmail,
}: {
  kind: EmailChangeNoticeKind;
  newEmail: string;
}) {
  const { productName, logoUrl, accentColor } = await getEmailBranding();
  const html = await renderEmailTemplate(
    createElement(EmailChangeNoticeEmail, {
      kind,
      newEmail,
      productName,
      logoUrl,
      accentColor,
    })
  );

  const text =
    kind === "requested"
      ? `Email change requested

A change of the sign-in email for your ${productName} account to ${newEmail} was requested. Nothing changes until that address is confirmed.

If this was not you, contact a ${productName} administrator right away.`
      : `Email address changed

The sign-in email for your ${productName} account was changed to ${newEmail}. This address no longer signs in to that account.

If this was not you, contact a ${productName} administrator right away.`;

  return { html, text };
}
