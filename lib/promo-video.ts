// lib/promo-video.ts
//
// Finished 15–30 second promo videos, made entirely inside CrewwOS:
//   1. promo_video_create: one Higgsfield clip per scene is submitted at once
//      (default model alibaba/happy-horse/text-to-video; scenes with a photo
//      use image-to-video), and a promo_videos row tracks them.
//   2. /api/promo/tick (every minute, from Supabase pg_cron): checks the
//      clips; once all are ready it renders the promo with ffmpeg (scenes,
//      crossfades, headlines, brand, end card, disclaimer, audio) and saves
//      an H.264 MP4 to Supabase Storage.
//   3. promo_video_status: progress and the finished link.
//
// Rendering can't happen inside a chat turn (clips take minutes and chat
// turns are capped at 5 minutes), which is why it's a background job.

import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { supabaseAdmin } from "./supabase";
import { submitGeneration, getStatus } from "./higgsfield";
import { renderPromo, planTiming, scenesForDuration, type PromoRenderSpec } from "./promo-render";

const BUCKET = "crewos-assets";
export const PROMO_ENDPOINT = process.env.PROMO_VIDEO_ENDPOINT || "alibaba/happy-horse/text-to-video";
export const PROMO_IMAGE_ENDPOINT = process.env.PROMO_IMAGE_TO_VIDEO_ENDPOINT || "bytedance/seedance-2.0/image-to-video";
export const CLIP_SECONDS = Number(process.env.PROMO_CLIP_SECONDS || 5);
const MAX_ATTEMPTS = 2;
const RENDER_STALE_MS = 7 * 60_000;

export type PromoSceneInput = { visual_prompt: string; headline: string; subline?: string; image_url?: string };
export type PromoCreateInput = {
  brand_name: string;
  duration_seconds?: number;
  aspect_ratio?: "9:16" | "1:1" | "16:9";
  accent_color?: string;
  visual_style?: string;
  scenes: PromoSceneInput[];
  cta_headline?: string;
  cta_button: string;
  website?: string;
  disclaimer?: string;
};

type SceneRow = PromoSceneInput & { job_id: string; endpoint: string; params: Record<string, unknown>; status: string; attempts: number; clip_url?: string; error?: string };

function clipParams(scene: PromoSceneInput, input: PromoCreateInput) {
  const style = input.visual_style ? ` ${input.visual_style.trim()}.` : "";
  const prompt = `${scene.visual_prompt.trim()}.${style} Cinematic, high quality, smooth camera motion. No text, no captions, no logos, no watermarks.`.replace(/\.\./g, ".");
  const params: Record<string, unknown> = { prompt, duration: CLIP_SECONDS, aspect_ratio: input.aspect_ratio ?? "9:16", resolution: "720p" };
  if (scene.image_url) params.image_url = scene.image_url;
  return { endpoint: scene.image_url ? PROMO_IMAGE_ENDPOINT : PROMO_ENDPOINT, params };
}

export async function createPromo(workspaceId: string, input: PromoCreateInput) {
  const duration = Math.round(Math.min(30, Math.max(15, Number(input.duration_seconds) || 20)));
  const needed = scenesForDuration(duration, CLIP_SECONDS);
  const scenes = (input.scenes ?? []).filter(s => s?.visual_prompt?.trim() && s?.headline?.trim());
  if (!input.brand_name?.trim()) throw new Error("brand_name is required.");
  if (!input.cta_button?.trim()) throw new Error("cta_button is required (e.g. 'Book now', 'First slip free').");
  if (scenes.length < 2 || scenes.length > 7) {
    throw new Error(`Give ${needed} scenes for a ${duration}-second video (15s → 3, 20s → 4, 25s → 5, 30s → 6). Each needs a visual_prompt and a headline.`);
  }
  for (const s of scenes) if (s.image_url && !/^https:\/\//i.test(s.image_url)) throw new Error(`image_url must be a public https link: ${s.image_url}`);
  const timing = planTiming(scenes.length, duration, CLIP_SECONDS);

  // Submit every clip up front so they render in parallel.
  const rows: SceneRow[] = [];
  for (const s of scenes) {
    const { endpoint, params } = clipParams(s, input);
    const r = await submitGeneration(workspaceId, endpoint, params);
    rows.push({ ...s, endpoint, params, job_id: r.request_id, status: r.status || "queued", attempts: 1 });
  }

  const spec = {
    brand_name: input.brand_name.trim(),
    accent_color: input.accent_color,
    aspect: input.aspect_ratio ?? "9:16",
    cta_headline: input.cta_headline,
    cta_button: input.cta_button.trim(),
    website: input.website,
    disclaimer: input.disclaimer,
    duration_seconds: duration,
  };
  const { data, error } = await supabaseAdmin()
    .from("promo_videos")
    .insert({ workspace_id: workspaceId, status: "generating", spec, scenes: rows, scene_seconds: timing.sceneSeconds, total_seconds: timing.totalSeconds })
    .select("id")
    .single();
  if (error) throw new Error(`Couldn't save the promo job (has migration 008_promo_videos.sql been run?): ${error.message}`);
  return {
    promo_id: data.id,
    status: "generating",
    clips_submitted: rows.length,
    length_seconds: timing.totalSeconds,
    note: "Clips are rendering on Higgsfield; CrewwOS assembles the finished video automatically, usually within 5–10 minutes. Check with promo_video_status.",
  };
}

// Poll one promo's clips and record progress. Returns true when every clip is ready.
async function refreshClips(promo: any): Promise<{ ready: boolean; failed?: string }> {
  const supabase = supabaseAdmin();
  const scenes: SceneRow[] = promo.scenes;
  let changed = false;
  for (const s of scenes) {
    if (s.status === "completed" && s.clip_url) continue;
    let st: any;
    try { st = await getStatus(promo.workspace_id, s.job_id); } catch (e: any) { s.error = e.message; changed = true; continue; }
    if (st.status === "completed") {
      const url = st.video?.url;
      if (url) { s.status = "completed"; s.clip_url = url; changed = true; }
      else { s.status = "failed"; s.error = "Higgsfield returned no video for this scene."; changed = true; }
    } else if (["failed", "nsfw", "canceled"].includes(st.status)) {
      if (s.attempts < MAX_ATTEMPTS) {
        const r = await submitGeneration(promo.workspace_id, s.endpoint, s.params);
        s.job_id = r.request_id; s.status = r.status || "queued"; s.attempts += 1; s.error = undefined;
      } else {
        s.status = st.status;
        s.error = st.status === "nsfw" ? "Rejected by Higgsfield moderation; reword this scene's visual_prompt." : (st.error || "Clip generation failed.");
      }
      changed = true;
    } else if (st.status !== s.status) { s.status = st.status; changed = true; }
  }
  if (changed) await supabase.from("promo_videos").update({ scenes, updated_at: new Date().toISOString() }).eq("id", promo.id);
  const dead = scenes.find(s => ["failed", "nsfw", "canceled"].includes(s.status) && s.attempts >= MAX_ATTEMPTS);
  if (dead) return { ready: false, failed: `Scene "${dead.headline}": ${dead.error}` };
  return { ready: scenes.every(s => s.status === "completed" && s.clip_url) };
}

async function download(url: string, file: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't download a clip (${res.status}).`);
  await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
}

function ffmpegPath(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require("ffmpeg-static") as string | null;
  if (!p) throw new Error("ffmpeg isn't available on this server.");
  return p;
}

async function renderOne(promo: any) {
  const supabase = supabaseAdmin();
  const work = path.join(os.tmpdir(), `promo-${promo.id}`);
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(work, { recursive: true });
  try {
    const scenes: SceneRow[] = promo.scenes;
    const clips = scenes.map((_, i) => path.join(work, `clip${i}.mp4`));
    await Promise.all(scenes.map((s, i) => download(s.clip_url!, clips[i])));
    const spec: PromoRenderSpec = {
      brand_name: promo.spec.brand_name,
      accent_color: promo.spec.accent_color,
      aspect: promo.spec.aspect,
      cta_headline: promo.spec.cta_headline,
      cta_button: promo.spec.cta_button,
      website: promo.spec.website,
      disclaimer: promo.spec.disclaimer,
      scenes: scenes.map(s => ({ headline: s.headline, subline: s.subline })),
    };
    const assets = path.join(process.cwd(), "assets", "promo");
    const out = path.join(work, "promo.mp4");
    const { totalSeconds } = await renderPromo({
      ffmpeg: ffmpegPath(), workDir: work, fontsDir: path.join(assets, "fonts"), shadePng: path.join(assets, "shade.png"),
      spec, clips, sceneSeconds: Number(promo.scene_seconds), out,
    });
    const key = `promos/${promo.workspace_id}/${promo.id}.mp4`;
    const { error } = await supabase.storage.from(BUCKET).upload(key, await fs.readFile(out), { contentType: "video/mp4", upsert: true });
    if (error) throw new Error(`Saving the video failed: ${error.message}`);
    const url = supabase.storage.from(BUCKET).getPublicUrl(key).data.publicUrl;
    await supabase.from("promo_videos").update({ status: "completed", output_url: url, total_seconds: totalSeconds, error: null, updated_at: new Date().toISOString() }).eq("id", promo.id);
    return url;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// One background pass: refresh clip progress for pending promos and render
// at most one finished set (rendering takes ~30–90 s).
export async function tickPromos(opts: { render: boolean; workspaceId?: string; promoId?: string } = { render: true }) {
  const supabase = supabaseAdmin();
  let q = supabase.from("promo_videos").select("*").in("status", ["generating", "rendering"]).order("created_at", { ascending: true }).limit(10);
  if (opts.workspaceId) q = q.eq("workspace_id", opts.workspaceId);
  if (opts.promoId) q = q.eq("id", opts.promoId);
  const { data: rows, error } = await q;
  if (error) throw new Error(error.message);
  const report: any[] = [];
  let rendered = false;
  for (const promo of rows ?? []) {
    if (promo.status === "rendering") {
      // A render whose server was cut off gets another try.
      const stale = !promo.render_started_at || Date.now() - new Date(promo.render_started_at).getTime() > RENDER_STALE_MS;
      if (!stale || !opts.render || rendered) { report.push({ id: promo.id, status: "rendering" }); continue; }
      if ((promo.render_attempts ?? 0) >= 2) {
        await supabase.from("promo_videos").update({ status: "failed", error: "Rendering didn't finish after two tries." }).eq("id", promo.id);
        report.push({ id: promo.id, status: "failed" });
        continue;
      }
    } else {
      const r = await refreshClips(promo);
      if (r.failed) {
        await supabase.from("promo_videos").update({ status: "failed", error: r.failed, updated_at: new Date().toISOString() }).eq("id", promo.id);
        report.push({ id: promo.id, status: "failed", error: r.failed });
        continue;
      }
      if (!r.ready || !opts.render || rendered) { report.push({ id: promo.id, status: "generating" }); continue; }
    }
    // Claim the render so overlapping ticks don't both do it.
    const { data: claimed } = await supabase.from("promo_videos")
      .update({ status: "rendering", render_started_at: new Date().toISOString(), render_attempts: (promo.render_attempts ?? 0) + 1 })
      .eq("id", promo.id).eq("status", promo.status)
      .filter("render_started_at", promo.render_started_at ? "eq" : "is", promo.render_started_at ?? null)
      .select("*").maybeSingle();
    if (!claimed) { report.push({ id: promo.id, status: "rendering" }); continue; }
    rendered = true;
    try {
      const url = await renderOne(claimed);
      report.push({ id: promo.id, status: "completed", url });
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 900);
      await supabase.from("promo_videos").update({ status: (claimed.render_attempts ?? 1) >= 2 ? "failed" : "generating", error: msg, updated_at: new Date().toISOString() }).eq("id", promo.id);
      report.push({ id: promo.id, status: "error", error: msg });
    }
  }
  return report;
}

export async function promoStatus(workspaceId: string, promoId?: string) {
  // Refresh clip progress (no rendering here; that happens in the background job).
  await tickPromos({ render: false, workspaceId, promoId }).catch(() => {});
  let q = supabaseAdmin().from("promo_videos").select("id,status,spec,scenes,output_url,error,total_seconds,created_at").eq("workspace_id", workspaceId).order("created_at", { ascending: false }).limit(promoId ? 1 : 5);
  if (promoId) q = q.eq("id", promoId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []).map((p: any) => {
    const done = (p.scenes ?? []).filter((s: any) => s.status === "completed").length;
    const total = (p.scenes ?? []).length;
    const minutes = (Date.now() - new Date(p.created_at).getTime()) / 60000;
    return {
      promo_id: p.id,
      brand: p.spec?.brand_name,
      status: p.status,
      clips_ready: `${done}/${total}`,
      length_seconds: p.total_seconds,
      video_url: p.output_url ?? undefined,
      error: p.error ?? undefined,
      note: p.status === "generating" && minutes > 20
        ? "This is taking longer than usual. If clips are all ready but it hasn't rendered, the background job (Supabase cron calling /api/promo/tick) may not be set up."
        : p.status === "completed" ? "Finished H.264 MP4: plays in any browser and uploads directly to TikTok, Reels, Shorts and Facebook." : undefined,
    };
  });
}
