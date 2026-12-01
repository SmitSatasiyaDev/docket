import { Text } from "react-email";
import { PRODUCT_NAME } from "@/config/platform";
import { createEmailStyles, EmailLayout } from "@/lib/email/components/layout";

export type EmailChangeNoticeKind = "requested" | "completed";

export function EmailChangeNoticeEmail({
  kind,
  newEmail,
  productName = PRODUCT_NAME,
  logoUrl,
  accentColor,
}: {
  kind: EmailChangeNoticeKind;
  newEmail: string;
  productName?: string;
  logoUrl?: string | null;
  accentColor?: string;
}) {
  const emailStyles = createEmailStyles(accentColor);
  const requested = kind === "requested";
  return (
    <EmailLayout
      logoUrl={logoUrl}
      preview={
        requested
          ? `An email change was requested on your ${productName} account`
          : `Your ${productName} email address was changed`
      }
      productName={productName}
    >
      <Text style={emailStyles.heading}>
        {requested ? "Email change requested" : "Email address changed"}
      </Text>
      <Text style={emailStyles.paragraph}>
        {requested ? (
          <>
            A change of the sign-in email for your {productName} account to{" "}
            <strong style={emailStyles.highlight}>{newEmail}</strong> was
            requested. Nothing changes until that address is confirmed.
          </>
        ) : (
          <>
            The sign-in email for your {productName} account was changed to{" "}
            <strong style={emailStyles.highlight}>{newEmail}</strong>. This
            address no longer signs in to that account.
          </>
        )}
      </Text>
      <Text style={emailStyles.muted}>
        If this was not you, contact a {productName} administrator right away.
      </Text>
    </EmailLayout>
  );
}
