import { type NextRequest, NextResponse } from "next/server";
import { storage } from "@/lib/storage";
import {
  getFileResponseHeaders,
  storageKeyFromSegments,
} from "@/lib/storage-keys";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ key: string[] }> }
) {
  const { key } = await params;
  const storageKey = storageKeyFromSegments(key);

  if (!storageKey) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  try {
    const buffer = await storage.download(storageKey);

    return new NextResponse(new Uint8Array(buffer), {
      headers: getFileResponseHeaders(storageKey),
    });
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
}
