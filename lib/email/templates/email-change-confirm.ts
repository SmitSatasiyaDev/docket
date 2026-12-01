import { createElement } from "react";
import { EmailChangeConfirmEmail } from "@/lib/email/components/email-change-confirm";
import { renderEmailTemplate } from "@/lib/email/renderer";
import { getEmailBranding } from "@/lib/settings";

export async function emailChangeConfirmTemplate({
  newEmail,
  confirmUrl,
}: {
  newEmail: string;
  confirmUrl: string;
}) {
  const { productName, logoUrl, accentColor } = await getEmailBranding();
  const html = await renderEmailTemplate(
    createElement(EmailChangeConfirmEmail, {
      newEmail,
      confirmUrl,
      productName,
      logoUrl,
      accentColor,
    })
  );

  const text = `Confirm your new ${productName} email

Someone asked to use ${newEmail} as the sign-in email for a ${productName} account. Use this link to confirm the change:
${confirmUrl}

This link expires in 24 hours and can only be used once. If you did not request this, you can ignore this email and nothing will change.`;

  return { html, text };
}
