// app/api/promo/tick/route.ts
// Background job for promo videos: checks Higgsfield clips and renders
// finished promos. Called every minute by Supabase pg_cron
// (supabase/promo-tick-cron.sql) with the PROMO_TICK_SECRET bearer token.
import { NextRequest, NextResponse } from "next/server";
import { tickPromos } from "@/lib/promo-video";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

async function handle(req: NextRequest) {
  // PROMO_TICK_SECRET (set for the Supabase cron) or the usual CRON_SECRET.
  const auth = req.headers.get("authorization");
  const ok = [process.env.PROMO_TICK_SECRET, process.env.CRON_SECRET].some(s => s && auth === `Bearer ${s}`);
  if (!ok) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const report = await tickPromos({ render: true });
    return NextResponse.json({ ok: true, report });
  } catch (e: any) {
    console.error("[promo/tick]", e);
    return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
