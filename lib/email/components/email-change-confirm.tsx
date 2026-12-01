import { Button, Link, Section, Text } from "react-email";
import { PRODUCT_NAME } from "@/config/platform";
import { createEmailStyles, EmailLayout } from "@/lib/email/components/layout";

export function EmailChangeConfirmEmail({
  newEmail,
  confirmUrl,
  productName = PRODUCT_NAME,
  logoUrl,
  accentColor,
}: {
  newEmail: string;
  confirmUrl: string;
  productName?: string;
  logoUrl?: string | null;
  accentColor?: string;
}) {
  const emailStyles = createEmailStyles(accentColor);
  return (
    <EmailLayout
      logoUrl={logoUrl}
      preview={`Confirm your new ${productName} email address`}
      productName={productName}
    >
      <Text style={emailStyles.heading}>Confirm your new email</Text>
      <Text style={emailStyles.paragraph}>
        Someone asked to use{" "}
        <strong style={emailStyles.highlight}>{newEmail}</strong> as the sign-in
        email for a {productName} account. Use the button below to confirm the
        change.
      </Text>
      <Section style={{ margin: "24px 0" }}>
        <Button href={confirmUrl} style={emailStyles.button}>
          Confirm Email Change
        </Button>
      </Section>
      <Text style={emailStyles.muted}>
        This link expires in 24 hours and can only be used once. If you didn't
        request this, you can safely ignore this email and nothing will change.
      </Text>
      <Text style={emailStyles.fallbackLink}>
        If the button does not work, paste this link into your browser:{" "}
        <Link href={confirmUrl} style={emailStyles.link}>
          {confirmUrl}
        </Link>
      </Text>
    </EmailLayout>
  );
}
