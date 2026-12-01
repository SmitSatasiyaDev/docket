"use client";

import Link from "next/link";
import { useActionState } from "react";
import { confirmEmailChangeAction } from "@/app/actions/confirm-email";
import type { ActionState } from "@/app/actions/profile";
import { BrandMark } from "@/components/common/brand-mark";
import { Button } from "@/components/ui/button";
import { getInitials } from "@/lib/utils";

interface Props {
  brandName: string;
  logoUrl: string | null;
  /** The address the link would switch to; null when the link is invalid, used or expired. */
  newEmail: string | null;
  token: string;
}

const initialState: ActionState = {};

export function ConfirmEmailChangeForm({
  brandName,
  logoUrl,
  newEmail,
  token,
}: Props) {
  const [state, action, pending] = useActionState(
    confirmEmailChangeAction,
    initialState
  );

  return (
    <main className="min-h-screen bg-public flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <BrandMark
            fallbackIcon={
              <div className="inline-flex items-center justify-center size-12 rounded-xl bg-bark text-cream font-bold text-lg mb-4">
                {getInitials(brandName)}
              </div>
            }
            imgClassName="h-10 w-auto max-w-56 object-contain mx-auto mb-4"
            logoUrl={logoUrl}
            name={brandName}
            textClassName="text-2xl font-semibold text-bark block"
          />
          <p className="text-sm text-stone mt-1">Agent &amp; Admin Portal</p>
        </div>

        <div className="bg-white rounded-xl border border-sand shadow-soft shadow-sm p-8">
          {state.success ? (
            <div className="text-center space-y-4">
              <h2 className="text-lg font-semibold text-bark">Email changed</h2>
              <p className="text-sm text-stone">{state.success}</p>
              <Link
                className="inline-block text-sm text-bark underline underline-offset-4 hover:text-bark/80 transition-colors"
                href="/login"
              >
                Continue to sign in
              </Link>
            </div>
          ) : newEmail ? (
            <div className="space-y-5">
              <div>
                <h2 className="text-xl font-semibold text-bark">
                  Confirm email change
                </h2>
                <p className="text-sm text-stone mt-1">
                  Your sign-in email will change to
                </p>
                <p className="text-sm font-medium text-bark mt-1 break-all">
                  {newEmail}
                </p>
              </div>

              <form action={action} className="space-y-4">
                <input name="token" type="hidden" value={token} />
                {state.error && (
                  <p className="text-sm text-red-600 bg-red-50 rounded-md px-3 py-2">
                    {state.error}
                  </p>
                )}
                <Button
                  className="w-full bg-bark hover:bg-bark/90 text-white"
                  disabled={pending}
                  type="submit"
                >
                  {pending ? "Confirming…" : "Confirm email change"}
                </Button>
              </form>
              <p className="text-xs text-stone">
                If you didn&apos;t ask for this, close this page and nothing
                changes.
              </p>
            </div>
          ) : (
            <div className="text-center space-y-4">
              <h2 className="text-lg font-semibold text-bark">Link expired</h2>
              <p className="text-sm text-stone">
                This link has expired or has already been used. Request the
                email change again from your profile.
              </p>
              <Link
                className="inline-block text-sm text-bark underline underline-offset-4 hover:text-bark/80 transition-colors"
                href="/login"
              >
                Go to sign in
              </Link>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
