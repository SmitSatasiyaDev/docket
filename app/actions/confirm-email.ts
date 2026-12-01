"use server";

import type { ActionState } from "@/app/actions/profile";
import { audit } from "@/lib/audit";
import { confirmEmailChange } from "@/lib/email-change";
import { sendEmailChangeNotice } from "@/lib/email-change-mail";

const INVALID_LINK =
  "This link has expired or has already been used. Request the change again from your profile.";

/** Completes an email change from the emailed link. The token IS the
 * credential (the link may be opened in a browser that is not signed in), and
 * it is only spent here, on POST — never on the page's GET, because mail
 * scanners prefetch links. Sessions are left alone: the user's identity did not
 * change, only the address. */
export async function confirmEmailChangeAction(
  _state: ActionState,
  formData: FormData
): Promise<ActionState> {
  const token = String(formData.get("token") ?? "");
  if (!token) {
    return { error: INVALID_LINK };
  }

  const result = await confirmEmailChange(token);
  if (!result.ok) {
    return {
      error:
        result.reason === "taken"
          ? "That email is already in use by another account."
          : INVALID_LINK,
    };
  }

  await audit({
    action: "profile.email_changed",
    actorEmail: result.newEmail,
    actorId: result.userId,
    description: "Changed account email after confirming the new address",
    entityId: result.userId,
    entityType: "user",
    metadata: {
      newEmail: result.newEmail,
      oldEmail: result.oldEmail,
      via: "email_confirmation",
    },
  });

  try {
    await sendEmailChangeNotice(result.oldEmail, result.newEmail, "completed");
  } catch (error) {
    // The change is done; a failed heads-up must not turn it into an error.
    console.error(
      "[email-change] could not queue the completion notice",
      error
    );
  }

  // No revalidatePath: the profile page is dynamic, and revalidating here could
  // re-render this page after the token is spent and replace the success
  // message with the expired-link message.
  return {
    success: `Your email is now ${result.newEmail}. Use it the next time you sign in.`,
  };
}
