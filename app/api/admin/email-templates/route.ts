import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireAdminFromRequest } from "@/lib/authz";
import {
  EMAIL_TEMPLATE_TYPES,
  getAllEmailTemplates,
} from "@/lib/email-templates";

// GET — admin only (proxy.ts restricts /api/admin/*; checked here too). Returns
// all 4 customizable types with their metadata (label, merge tags, default
// subject) plus whatever custom subject/body an admin has already saved.
export async function GET(request: NextRequest) {
  try {
    requireAdminFromRequest(request);
  } catch (e) {
    return e as Response;
  }

  const rows = await getAllEmailTemplates();

  return NextResponse.json(
    EMAIL_TEMPLATE_TYPES.map((meta) => ({
      type: meta.type,
      label: meta.label,
      description: meta.description,
      defaultSubject: meta.defaultSubject,
      mergeTags: meta.mergeTags,
      subject: rows[meta.type]?.subject ?? null,
      body: rows[meta.type]?.body ?? null,
    }))
  );
}
