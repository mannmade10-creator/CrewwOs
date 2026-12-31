// app/api/nia/intake/route.ts
//
// Step 2 of a zip upload to Nia. The zip is already in the private
// `crewos-intake` bucket (see ./upload-url). This unpacks it, stores every
// file with a 7-day link, records the batch, and runs a Nia turn that routes
// each file to the right agent with orchestrate_task.

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getWorkspace, supabaseAdmin } from "@/lib/supabase";
import { runAgentTurn } from "@/lib/agent-runtime";
import { checkRateLimit } from "@/lib/rate-limit";
import { logAuditEvent } from "@/lib/audit";
import { buildNiaIntakeMessage, processIntakeZip } from "@/lib/intake";

// Unpacking plus Nia's routing (she runs every agent's step) can take a few
// minutes. With Fluid compute (on by default), 300 s is the maximum on Hobby.
export const maxDuration = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rl = checkRateLimit(`nia-intake:${userId}`, 5, 60_000);
  if (!rl.allowed) return NextResponse.json({ error: "Too many uploads, try again in a minute." }, { status: 429 });

  const { workspaceSlug, batchId, zipName, note } = await req.json().catch(() => ({}));
  if (!workspaceSlug || !batchId || !UUID.test(batchId)) {
    return NextResponse.json({ error: "Missing workspaceSlug or batchId" }, { status: 400 });
  }

  let workspace;
  try { workspace = await getWorkspace(workspaceSlug, userId); }
  catch { return NextResponse.json({ error: "Workspace not found" }, { status: 404 }); }

  // The zip path is rebuilt from the workspace this user owns, never taken
  // from the request, so nobody can point Nia at another workspace's upload.
  const prefix = `${workspace.id}/${batchId}`;
  const zipPath = `${prefix}/upload.zip`;
  const supabase = supabaseAdmin();

  const { data: batch, error: batchErr } = await supabase
    .from("nia_intake_batches")
    .insert({ workspace_id: workspace.id, user_id: userId, zip_path: zipPath, note: note ?? null })
    .select("id")
    .single();
  if (batchErr || !batch) {
    return NextResponse.json({ error: `Couldn't record the upload: ${batchErr?.message}. Has migration 005_nia_intake.sql been run?` }, { status: 500 });
  }

  try {
    const result = await processIntakeZip(supabase, zipPath, prefix);
    if (result.files.length === 0) {
      throw new Error(`Nothing usable in the zip.${result.skipped.length ? " Skipped: " + result.skipped.join("; ") : ""}`);
    }

    const message = buildNiaIntakeMessage(String(zipName ?? "upload.zip"), String(note ?? ""), result);
    const { reply, newMessages } = await runAgentTurn({
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      agentSlug: "nia",
      userId,
      message,
    });

    await supabase.from("nia_intake_batches").update({
      status: "routed",
      file_count: result.files.length,
      manifest: result.files.map(({ url, ...f }) => f), // links expire; keep the storage paths
      nia_reply: reply,
      completed_at: new Date().toISOString(),
    }).eq("id", batch.id);

    await logAuditEvent({ req, actorId: userId, action: "nia.intake.routed", metadata: { workspaceId: workspace.id, batchId, files: result.files.length } });
    return NextResponse.json({ reply, newMessages, files: result.files.length, skipped: result.skipped });
  } catch (err: any) {
    const detail = err?.message ?? String(err);
    await supabase.from("nia_intake_batches").update({ status: "failed", error: detail, completed_at: new Date().toISOString() }).eq("id", batch.id);
    await logAuditEvent({ req, actorId: userId, action: "nia.intake.failed", metadata: { workspaceId: workspace.id, batchId, error: detail } });
    return NextResponse.json({ error: detail }, { status: 500 });
  }
}
