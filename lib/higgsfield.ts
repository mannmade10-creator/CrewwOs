// lib/higgsfield.ts
//
// Real Higgsfield API client (https://docs.higgsfield.ai). Replaces the old
// "MCP passthrough shims", which only echoed requests back and never reached
// Higgsfield.
//
// Auth: an API key from console.higgsfield.ai, saved per workspace on the
// Integrations page (provider "higgsfield"), or HIGGSFIELD_API_KEY as a
// platform-wide fallback. Older ID + secret keys also work. Note: the API bills a prepaid USD balance on the Higgsfield API
// account, separate from Higgsfield app subscription credits.
//
// Every generation is async: submit -> request_id -> poll status -> output
// URLs. Higgsfield deletes outputs after ~7 days, so finished files are copied
// into Supabase Storage and the permanent URL is what agents get back.

import { getIntegrationCredentials } from "./integrations";
import { supabaseAdmin } from "./supabase";

const API = "https://api.higgsfield.ai";
const STORAGE_BUCKET = "crewos-assets";
const TERMINAL = new Set(["completed", "failed", "nsfw", "canceled"]);

// Defaults the agents use unless they pass an endpoint. Override per
// deployment if Higgsfield renames a model (see console.higgsfield.ai).
export const DEFAULT_VIDEO_ENDPOINT = process.env.HIGGSFIELD_VIDEO_ENDPOINT || "bytedance/seedance-2.0/text-to-video";
export const DEFAULT_IMAGE_ENDPOINT = process.env.HIGGSFIELD_IMAGE_ENDPOINT || "meta/muse-image-2.0/text-to-image";

// Endpoint IDs look like "vendor/model/operation". Anything else is refused,
// so an agent can never point the API key at another host or path.
const ENDPOINT_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){1,4}$/i;

async function authHeader(workspaceId: string): Promise<string> {
  // New console keys are one value ("Authorization: Key <api-key>"); older
  // keys come as an ID + secret ("Key <id>:<secret>"). Both are accepted.
  let key = "";
  let secret = "";
  try {
    const c = await getIntegrationCredentials(workspaceId, "higgsfield");
    key = (c.api_key ?? c.api_key_id ?? "").trim();
    secret = (c.api_key_secret ?? "").trim();
  } catch {
    // fall through to the platform-wide env keys
  }
  if (!key) {
    key = (process.env.HIGGSFIELD_API_KEY ?? process.env.HIGGSFIELD_API_KEY_ID ?? "").trim();
    secret = (process.env.HIGGSFIELD_API_KEY_SECRET ?? "").trim();
  }
  if (!key) {
    throw new Error("Higgsfield isn't set up: paste an API key from console.higgsfield.ai on the Integrations page (Higgsfield AI).");
  }
  return `Key ${secret && !key.includes(":") ? `${key}:${secret}` : key}`;
}

async function hf(workspaceId: string, method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(`${API}/${path}`, {
    method,
    headers: { Authorization: await authHeader(workspaceId), "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const detail = data?.detail ?? data?.error ?? data?.message ?? data?.raw ?? res.statusText;
    if (res.status === 401) throw new Error("Higgsfield rejected the API key (401). Check the key on the Integrations page.");
    if (res.status === 402) throw new Error("The Higgsfield API balance is empty (402). Add funds at console.higgsfield.ai.");
    throw new Error(`Higgsfield ${res.status} on ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)}`);
  }
  return data;
}

export async function submitGeneration(workspaceId: string, endpoint: string, params: Record<string, unknown>) {
  const ep = endpoint.replace(/^https?:\/\/api\.higgsfield\.ai\//i, "").replace(/^\/+|\/+$/g, "");
  if (!ENDPOINT_RE.test(ep) || ep.startsWith("requests/") || ep.startsWith("files/")) {
    throw new Error(`"${endpoint}" isn't a Higgsfield model endpoint ID (expected something like "${DEFAULT_VIDEO_ENDPOINT}").`);
  }
  const data = await hf(workspaceId, "POST", ep, params);
  return { request_id: data.request_id as string, status: data.status as string, endpoint: ep };
}

export async function getStatus(workspaceId: string, requestId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) throw new Error(`"${requestId}" isn't a Higgsfield request_id.`);
  return hf(workspaceId, "GET", `requests/${requestId}/status`);
}

// Copies each finished output into Supabase Storage so links outlive
// Higgsfield's 7-day retention. Falls back to the original URL on failure.
async function persistOutputs(workspaceId: string, requestId: string, status: any) {
  const outputs: { kind: string; url: string }[] = [
    ...(status.images ?? []).map((m: any) => ({ kind: "image", url: m.url })),
    ...(status.video?.url ? [{ kind: "video", url: status.video.url }] : []),
    ...(status.audio?.url ? [{ kind: "audio", url: status.audio.url }] : []),
  ];
  const supabase = supabaseAdmin();
  const saved: { kind: string; url: string; higgsfield_url: string }[] = [];
  for (let i = 0; i < outputs.length; i++) {
    const o = outputs[i];
    try {
      const res = await fetch(o.url);
      if (!res.ok) throw new Error(String(res.status));
      const type = res.headers.get("content-type") ?? (o.kind === "video" ? "video/mp4" : o.kind === "audio" ? "audio/mpeg" : "image/png");
      const ext = type.split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg").replace("quicktime", "mov") || "bin";
      const path = `higgsfield/${workspaceId}/${requestId}-${i + 1}.${ext}`;
      const { error } = await supabase.storage.from(STORAGE_BUCKET).upload(path, await res.arrayBuffer(), { contentType: type, upsert: true });
      if (error) throw error;
      saved.push({ kind: o.kind, url: supabase.storage.from(STORAGE_BUCKET).getPublicUrl(path).data.publicUrl, higgsfield_url: o.url });
    } catch {
      saved.push({ kind: o.kind, url: o.url, higgsfield_url: o.url });
    }
  }
  return saved;
}

// Capped at 90s so a chat turn (Vercel limit 300s) can't run out of time
// while waiting; long renders are picked up by checking again later.
export async function waitForGeneration(workspaceId: string, requestId: string, timeoutSeconds = 75) {
  const deadline = Date.now() + Math.min(Math.max(timeoutSeconds, 5), 90) * 1000;
  let delay = 3000;
  let status: any = await getStatus(workspaceId, requestId);
  while (!TERMINAL.has(status.status) && Date.now() + delay < deadline) {
    await new Promise(r => setTimeout(r, delay));
    delay = Math.min(delay * 1.5, 10_000);
    status = await getStatus(workspaceId, requestId);
  }
  if (status.status === "completed") {
    return { request_id: requestId, status: "completed", outputs: await persistOutputs(workspaceId, requestId, status) };
  }
  if (TERMINAL.has(status.status)) {
    return { request_id: requestId, status: status.status, error: status.error ?? (status.status === "nsfw" ? "Rejected by Higgsfield content moderation. Reword the prompt." : null) };
  }
  return { request_id: requestId, status: status.status, note: `Still rendering. Don't wait again in this turn: tell the user it's still rendering and give them job_id ${requestId} so they can ask you to check it in a minute or two.` };
}
