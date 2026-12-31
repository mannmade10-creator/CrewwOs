// app/api/nia/intake/upload-url/route.ts
//
// Step 1 of a zip upload to Nia: returns a one-time signed URL so the
// browser can send the zip straight to Supabase Storage (bypasses Vercel's
// 4.5 MB request-body limit). Step 2 is POST /api/nia/intake.

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { randomUUID } from "crypto";
import { getWorkspace, supabaseAdmin } from "@/lib/supabase";
import { checkRateLimit } from "@/lib/rate-limit";
import { logAuditEvent } from "@/lib/audit";
import { INTAKE_BUCKET, MAX_ZIP_BYTES } from "@/lib/intake";

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rl = checkRateLimit(`nia-intake-url:${userId}`, 10, 60_000);
  if (!rl.allowed) return NextResponse.json({ error: "Too many uploads, try again in a minute." }, { status: 429 });

  const { workspaceSlug, fileName, size } = await req.json().catch(() => ({}));
  if (!workspaceSlug || !fileName) return NextResponse.json({ error: "Missing workspaceSlug or fileName" }, { status: 400 });
  if (!String(fileName).toLowerCase().endsWith(".zip")) return NextResponse.json({ error: "Only .zip files can be sent to Nia this way." }, { status: 400 });
  if (typeof size === "number" && size > MAX_ZIP_BYTES) return NextResponse.json({ error: "Zip is larger than 100 MB." }, { status: 400 });

  let workspace;
  try { workspace = await getWorkspace(workspaceSlug, userId); }
  catch { return NextResponse.json({ error: "Workspace not found" }, { status: 404 }); }

  const batchId = randomUUID();
  const path = `${workspace.id}/${batchId}/upload.zip`;
  const { data, error } = await supabaseAdmin().storage.from(INTAKE_BUCKET).createSignedUploadUrl(path);
  if (error || !data) {
    await logAuditEvent({ req, actorId: userId, action: "nia.intake.upload_url_failed", metadata: { error: error?.message } });
    return NextResponse.json({ error: `Couldn't start the upload: ${error?.message ?? "unknown error"}` }, { status: 500 });
  }

  await logAuditEvent({ req, actorId: userId, action: "nia.intake.upload_url", metadata: { workspaceId: workspace.id, batchId } });
  return NextResponse.json({ batchId, path, signedUrl: data.signedUrl, token: data.token });
}
