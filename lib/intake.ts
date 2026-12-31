// lib/intake.ts
//
// Zip intake for Nia. The browser uploads a .zip straight to the private
// `crewos-intake` bucket (a signed upload URL, so big files skip Vercel's
// 4.5 MB request limit). /api/nia/intake then calls processIntakeZip(),
// which unpacks it safely, stores each file, and builds the message Nia
// reads to route every file to the right agent via orchestrate_task.

import { unzipSync } from "fflate";
import type { SupabaseClient } from "@supabase/supabase-js";

export const INTAKE_BUCKET = "crewos-intake";
export const MAX_ZIP_BYTES = 100 * 1024 * 1024;        // the zip itself
const MAX_FILE_BYTES = 50 * 1024 * 1024;               // any one unpacked file
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;             // everything unpacked (zip-bomb guard)
const MAX_FILES = 200;
const SIGNED_URL_SECONDS = 7 * 24 * 60 * 60;           // agents get 7 days to use the links
const MAX_TEXT_CHARS_PER_FILE = 12_000;
const MAX_TEXT_CHARS_TOTAL = 40_000;

const TYPES: Record<string, { mime: string; kind: "image" | "video" | "audio" | "text" | "doc" }> = {
  png: { mime: "image/png", kind: "image" },
  jpg: { mime: "image/jpeg", kind: "image" },
  jpeg: { mime: "image/jpeg", kind: "image" },
  webp: { mime: "image/webp", kind: "image" },
  gif: { mime: "image/gif", kind: "image" },
  mp4: { mime: "video/mp4", kind: "video" },
  mov: { mime: "video/quicktime", kind: "video" },
  mp3: { mime: "audio/mpeg", kind: "audio" },
  wav: { mime: "audio/wav", kind: "audio" },
  md: { mime: "text/markdown", kind: "text" },
  txt: { mime: "text/plain", kind: "text" },
  csv: { mime: "text/csv", kind: "text" },
  json: { mime: "application/json", kind: "text" },
  pdf: { mime: "application/pdf", kind: "doc" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "doc" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "doc" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "doc" },
};

export interface IntakeFile {
  name: string;        // path inside the zip, e.g. "predyctit-social/01-launch-feed.png"
  kind: string;
  bytes: number;
  url: string;         // signed URL, valid 7 days
  storage_path: string;
}

export interface IntakeResult {
  files: IntakeFile[];
  skipped: string[];
  texts: { name: string; content: string }[];
}

// Reject anything that could escape the batch folder or is OS clutter.
function safeEntryName(raw: string): string | null {
  const name = raw.replace(/\\/g, "/");
  if (name.endsWith("/")) return null;                                 // folder entry
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) return null;   // absolute path
  const parts = name.split("/");
  if (parts.some(p => p === ".." || p === "")) return null;           // zip-slip
  if (parts[0] === "__MACOSX" || parts.some(p => p.startsWith("."))) return null;
  return name;
}

export async function processIntakeZip(
  supabase: SupabaseClient,
  zipPath: string,
  batchPrefix: string,
): Promise<IntakeResult> {
  const { data: blob, error } = await supabase.storage.from(INTAKE_BUCKET).download(zipPath);
  if (error || !blob) throw new Error(`Couldn't read the uploaded zip: ${error?.message ?? "not found"}`);
  if (blob.size > MAX_ZIP_BYTES) throw new Error("Zip is larger than 100 MB.");

  const skipped: string[] = [];
  let total = 0;
  let count = 0;
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()), {
    // Checked before anything is decompressed, so a zip bomb never expands.
    filter: f => {
      const name = safeEntryName(f.name);
      if (!name) return false;
      const ext = name.split(".").pop()?.toLowerCase() ?? "";
      if (!TYPES[ext]) { skipped.push(`${name} (file type not accepted)`); return false; }
      if (f.originalSize > MAX_FILE_BYTES) { skipped.push(`${name} (over 50 MB)`); return false; }
      if (count >= MAX_FILES) { skipped.push(`${name} (over ${MAX_FILES} files)`); return false; }
      if (total + f.originalSize > MAX_TOTAL_BYTES) { skipped.push(`${name} (zip unpacks to over 300 MB)`); return false; }
      total += f.originalSize;
      count++;
      return true;
    },
  });

  const files: IntakeFile[] = [];
  const texts: { name: string; content: string }[] = [];
  let textChars = 0;

  for (const [rawName, data] of Object.entries(entries)) {
    const name = safeEntryName(rawName)!;
    const ext = name.split(".").pop()!.toLowerCase();
    const type = TYPES[ext];
    const storagePath = `${batchPrefix}/files/${name}`;

    const { error: upErr } = await supabase.storage
      .from(INTAKE_BUCKET)
      .upload(storagePath, data, { contentType: type.mime, upsert: true });
    if (upErr) { skipped.push(`${name} (couldn't store: ${upErr.message})`); continue; }

    const { data: signed, error: signErr } = await supabase.storage
      .from(INTAKE_BUCKET)
      .createSignedUrl(storagePath, SIGNED_URL_SECONDS);
    if (signErr || !signed) { skipped.push(`${name} (couldn't create a link)`); continue; }

    files.push({ name, kind: type.kind, bytes: data.byteLength, url: signed.signedUrl, storage_path: storagePath });

    if (type.kind === "text" && textChars < MAX_TEXT_CHARS_TOTAL) {
      let content = new TextDecoder().decode(data).slice(0, MAX_TEXT_CHARS_PER_FILE);
      content = content.slice(0, MAX_TEXT_CHARS_TOTAL - textChars);
      textChars += content.length;
      texts.push({ name, content });
    }
  }

  files.sort((a, b) => a.name.localeCompare(b.name));
  return { files, skipped, texts };
}

// The message Nia receives. She already knows every agent's role; this
// tells her what arrived and that she must hand it off with orchestrate_task.
export function buildNiaIntakeMessage(zipName: string, note: string, r: IntakeResult): string {
  const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  const list = r.files.map(f => `- ${f.name} · ${f.kind} · ${kb(f.bytes)}\n  link: ${f.url}`).join("\n");
  const docs = r.texts.map(t => `### ${t.name}\n${t.content}`).join("\n\n");
  const skipped = r.skipped.length ? `\n\nSkipped (not stored): ${r.skipped.join("; ")}` : "";

  return `[ZIP INTAKE] The CEO uploaded "${zipName}" with ${r.files.length} file(s).
CEO's note: ${note.trim() || "(none, work out what each file is for from its name and the documents below)"}

FILES (each link is valid for 7 days; pass the exact link to the agent who needs the file):
${list}${skipped}

DOCUMENTS IN THE ZIP (read these first, they usually say who does what):
${docs || "(no text documents)"}

YOUR JOB:
1. Work out which department and agent each file belongs to. Images or videos ready to post go to the social/marketing lead for that business (cmo, or biz_marketing / music_social / ecom_marketing when the workspace is that vertical). Higgsfield image or video prompts and ad creative go to Rex (ads), who runs Higgsfield. Captions, copy and blog work go to content. Email material goes to email. Numbers, invoices and budgets go to cfo. Legal documents go to legal. Code or technical files go to cto.
2. Call orchestrate_task ONCE with one step per agent (don't use message_teammate for this; if orchestrate_task fails, stop and tell the CEO the error). Each step's instruction must list that agent's exact file names and links, say what to do with them (post, schedule, generate, review), and copy any dates, captions or rules from the documents that apply to them.
3. Then reply to the CEO with a short table: file group, agent, what they're doing. Flag any file you couldn't place.`;
}
