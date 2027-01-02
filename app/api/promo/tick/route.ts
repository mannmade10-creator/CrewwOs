// app/api/promo/tick/route.ts
// Background job for promo videos: checks Higgsfield clips and renders
// finished promos. Called every minute by Supabase pg_cron
// (supabase/promo-tick-cron.sql) with the PROMO_TICK_SECRET bearer token.
import { NextRequest, NextResponse, after } from "next/server";
import { tickPromos } from "@/lib/promo-video";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

async function handle(req: NextRequest) {
  // PROMO_TICK_SECRET (set for the Supabase cron) or the usual CRON_SECRET.
  // Values pasted into dashboards often pick up spaces, quotes or a newline,
  // so both sides are cleaned before comparing.
  const clean = (v?: string | null) => (v ?? "").trim().replace(/^["']|["']$/g, "").trim();
  // The Authorization header is dropped when crewwos.com redirects to another
  // host (e.g. www), so the cron also sends the secret as ?key=.
  const sent = clean((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""))
    || clean(req.headers.get("x-promo-key"))
    || clean(req.nextUrl.searchParams.get("key"));
  const expected = [process.env.PROMO_TICK_SECRET, process.env.CRON_SECRET].map(clean).filter(Boolean);
  if (!sent || !expected.includes(sent)) {
    console.warn("[promo/tick] unauthorized", {
      sentLength: sent.length,
      promoSecretSet: !!clean(process.env.PROMO_TICK_SECRET),
      promoSecretLength: clean(process.env.PROMO_TICK_SECRET).length,
    });
    return NextResponse.json({
      error: "Unauthorized",
      hint: clean(process.env.PROMO_TICK_SECRET)
        ? `Secret mismatch: received ${sent.length} characters, PROMO_TICK_SECRET has ${clean(process.env.PROMO_TICK_SECRET).length}.`
        : "PROMO_TICK_SECRET isn't set for this deployment (Vercel → Settings → Environment Variables → Production, then redeploy).",
    }, { status: 401 });
  }
  // Answer right away and do the work afterwards: the cron only waits a few
  // seconds, and a render must not depend on the caller staying connected.
  after(async () => {
    try {
      const report = await tickPromos({ render: true });
      if (report.length) console.log("[promo/tick]", JSON.stringify(report));
    } catch (e: any) {
      console.error("[promo/tick]", e);
    }
  });
  return NextResponse.json({ ok: true, started: true });
}

export const GET = handle;
export const POST = handle;
