import "server-only";
import { NextResponse } from "next/server";
import { readTurnstileSiteKey } from "@/features/inquiries/server/turnstile-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export function GET() {
  const siteKey = readTurnstileSiteKey();
  return NextResponse.json(
    { siteKey },
    {
      status: siteKey ? 200 : 503,
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    },
  );
}
