// lib/promo-render.ts
//
// Turns a few short AI clips into one finished promo video: scenes joined
// with crossfades, brand name, headline and subline on each scene, an end
// card (call to action, website, disclaimer), audio carried over from the
// clips, exported as H.264 MP4 so it plays in any browser and uploads to
// TikTok/Reels/Shorts as-is.
//
// Text is drawn with libass (an .ass subtitle script), which the bundled
// ffmpeg-static build supports; it gives wrapping, fades, motion and boxes.
// No network access here: callers pass local clip paths.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

export type PromoScene = {
  headline: string;      // short, punchy; wrap a phrase in *asterisks* to color it with the accent
  subline?: string;      // optional supporting line
};

export type PromoRenderSpec = {
  brand_name: string;
  accent_color?: string; // #RRGGBB
  scenes: PromoScene[];
  cta_headline?: string; // end card headline, e.g. "Upload your slip. *See every pick's odds.*"
  cta_button: string;    // e.g. "FIRST SLIP FREE"
  website?: string;      // e.g. "predyctit.com"
  disclaimer?: string;   // small print shown throughout
  aspect?: "9:16" | "1:1" | "16:9";
};

// Scenes are joined end to end with a quick dip through black (FADE_EDGE at
// each edge). A true crossfade (xfade) makes ffmpeg hold every later scene's
// frames in memory until its turn: ~1.8 GB for a 30 s promo, which a small
// server kills.
export const FADE = 0;          // overlap between scenes (s)
export const FADE_EDGE = 0.2;   // fade to/from black at each cut (s)
export const END_CARD = 3.5;   // end card length (s)
export const MIN_SCENE = 2.5;

// Scene length that lands the whole video on the target duration.
export function planTiming(sceneCount: number, targetSeconds: number, clipSeconds: number) {
  const content = targetSeconds - END_CARD + FADE;
  let L = (content + FADE * (sceneCount - 1)) / sceneCount;
  L = Math.max(MIN_SCENE, Math.min(clipSeconds - 0.05, L));
  const total = sceneCount * L - FADE * (sceneCount - 1) + END_CARD - FADE;
  return { sceneSeconds: +L.toFixed(3), totalSeconds: +total.toFixed(2) };
}

// Scenes needed for a target length (15s -> 3, 20s -> 4, 25s -> 5, 30s -> 6).
export function scenesForDuration(targetSeconds: number, clipSeconds: number) {
  const content = targetSeconds - END_CARD + FADE;
  for (let m = 1; m <= 10; m++) if ((content + FADE * (m - 1)) / m <= clipSeconds - 0.05) return m;
  return 10;
}

const DIMS = { "9:16": [1080, 1920], "1:1": [1080, 1080], "16:9": [1920, 1080] } as const;

function assColor(hex: string, alpha = 0) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const h = m ? m[1] : "F5A623";
  const [r, g, b] = [h.slice(0, 2), h.slice(2, 4), h.slice(4, 6)];
  return `&H${alpha.toString(16).padStart(2, "0").toUpperCase()}${b}${g}${r}`.toUpperCase();
}

// Escape user text for ASS and turn *phrase* into accent-colored text.
function assText(s: string, accent: string, base = "&HFFFFFF&", breakBeforeAccent = false) {
  let clean = s.replace(/[\r\n]+/g, " ").replace(/\\/g, "∖").replace(/[{}]/g, "").trim();
  // "Know your odds *before you lock in.*" -> two lines, the colored phrase on its own line
  if (breakBeforeAccent) clean = clean.replace(/(\S)\s+\*/, "$1\\N*");
  return clean.replace(/\*([^*]+)\*/g, (_, p) => `{\\c${accent}&}${p}{\\c${base}}`).replace(/\*/g, "");
}

function ts(t: number) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

export function buildAss(spec: PromoRenderSpec, sceneSeconds: number, total: number) {
  const [W, H] = DIMS[spec.aspect ?? "9:16"];
  const tall = H > W;
  const accent = assColor(spec.accent_color ?? "#F5A623").replace(/^&H00/, "&H");
  const accentBox = assColor(spec.accent_color ?? "#F5A623");
  const k = W / 1080; // font scale for wide formats
  const headSize = Math.round((tall ? 132 : 104) * k);
  const lines: string[] = [];
  const ev = (start: number, end: number, style: string, text: string, layer = 1) =>
    lines.push(`Dialogue: ${layer},${ts(start)},${ts(end)},${style},,0,0,0,,${text}`);

  // Headline block sits in the lower third, above the app UI zone.
  const headY = tall ? Math.round(H * 0.715) : Math.round(H * 0.70);
  const subY = headY + Math.round(30 * k);
  const footY = H - (tall ? 290 : 40);

  spec.scenes.forEach((sc, i) => {
    const s0 = i * (sceneSeconds - FADE);
    const a = s0 + (i === 0 ? 0.2 : 0.35), b = s0 + sceneSeconds - 0.15;
    ev(a, b, "Head", `{\\an2\\fad(250,200)\\move(${W / 2},${headY + 50},${W / 2},${headY},0,420)}${assText(sc.headline.toUpperCase(), accent, undefined, true)}`);
    if (sc.subline) ev(a + 0.25, b, "Sub", `{\\an8\\fad(250,200)\\pos(${W / 2},${subY})}${assText(sc.subline, accent, "&HE3DDD6&")}`);
  });

  // End card
  const e0 = total - END_CARD;
  ev(e0 - 0.1, total + 1, "Shade", `{\\an7\\pos(0,0)\\fad(450,0)\\p1}m 0 0 l ${W} 0 ${W} ${H} 0 ${H}{\\p0}`, 0);
  const ctaHead = spec.cta_headline?.trim();
  const mid = H / 2;
  if (ctaHead) ev(e0 + 0.15, total + 1, "CtaHead", `{\\an2\\fad(300,0)\\move(${W / 2},${mid - 90 * k + 50},${W / 2},${mid - 90 * k},0,450)}${assText(ctaHead.toUpperCase(), accent, undefined, true)}`);
  ev(e0 + 0.45, total + 1, "Button", `{\\an8\\fad(250,0)\\pos(${W / 2},${mid + (ctaHead ? 20 : -60) * k})}${assText(spec.cta_button.toUpperCase(), accent, "&H100D0A&")}`);
  if (spec.website) ev(e0 + 0.7, total + 1, "Url", `{\\an8\\fad(250,0)\\pos(${W / 2},${mid + (ctaHead ? 220 : 140) * k})}${assText(spec.website, accent)}`);

  // Brand (hidden on the end card, where the button and site carry it) and small print
  ev(0, e0, "Brand", `{\\an8\\pos(${W / 2},${tall ? 120 : 50})\\fad(300,300)}${assText(spec.brand_name, accent)}`);
  if (spec.disclaimer) ev(0, total + 1, "Foot", `{\\an2\\pos(${W / 2},${footY})}${assText(spec.disclaimer, accent, "&HD9D2C9&")}`);

  // With BorderStyle 3 libass fills the box with OutlineColour.
  const style = (name: string, font: string, size: number, color: string, bold: number, outline: number, shadow: number, back = "&H96000000", borderStyle = 1, marginLR = 70, outlineColour = "&HC8000000", spacing = 0) =>
    `Style: ${name},${font},${size},${color},${color},${outlineColour},${back},${bold},0,0,0,100,100,${spacing},0,${borderStyle},${outline},${shadow},2,${marginLR},${marginLR},0,1`;

  return [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${W}`, `PlayResY: ${H}`, "WrapStyle: 0", "ScaledBorderAndShadow: yes", "YCbCr Matrix: TV.709", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    style("Head", "Oswald", headSize, "&H00FFFFFF", -1, 0, 5, "&H78000000"),
    style("Sub", "IBM Plex Sans", Math.round(50 * k), "&H00E3DDD6", 0, 0, 3, "&H78000000", 1, 90),
    style("Brand", "Oswald", Math.round(66 * k), "&H00FFFFFF", -1, 0, 4, "&H78000000", 1, 70, "&HC8000000", 2),
    style("CtaHead", "Oswald", Math.round((tall ? 118 : 92) * k), "&H00FFFFFF", -1, 0, 4, "&H78000000"),
    style("Button", "Oswald", Math.round(70 * k), "&H00100D0A", -1, 28, 0, "&H00000000", 3, 70, accentBox, 1),
    style("Url", "JetBrains Mono", Math.round(76 * k), "&H00FFFFFF", -1, 0, 4, "&H78000000"),
    style("Foot", "IBM Plex Sans", Math.round(24 * k), "&H00D9D2C9", 0, 0, 2, "&H96000000", 1, 110),
    style("Shade", "Arial", 20, "&H50000000", 0, 0, 0),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...lines,
  ].join("\n");
}

export async function probeDuration(ffmpeg: string, file: string): Promise<number> {
  const out = await run(ffmpeg, ["-hide_banner", "-i", file], true);
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(out);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

export async function probeHasAudio(ffmpeg: string, file: string): Promise<boolean> {
  const out = await run(ffmpeg, ["-hide_banner", "-i", file], true);
  return /Stream #\d+:\d+.*: Audio:/.test(out);
}

// ffmpeg prints pages of stream info; keep the lines that explain a failure.
function errorLines(err: string) {
  const hits = err.split("\n").filter(l => /error|invalid|no such|failed|unable|cannot|not found/i.test(l));
  return (hits.length ? hits.slice(-8).join("\n") : err.slice(-800)).slice(0, 1500);
}

function run(bin: string, args: string[], allowFail = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", d => { err += d.toString(); if (err.length > 200_000) err = err.slice(-100_000); });
    p.on("error", reject);
    p.on("close", code => (code === 0 || allowFail ? resolve(err) : reject(new Error(`ffmpeg failed (${code}): ${errorLines(err)}`))));
  });
}

// clips[i] is the local file for scenes[i]; the first clip is reused,
// darkened, under the end card.
export async function renderPromo(opts: {
  ffmpeg: string; workDir: string; fontsDir: string; shadePng?: string;
  spec: PromoRenderSpec; clips: string[]; sceneSeconds: number; out: string;
  // Narration: voiceover[i] plays over scene i; endVoiceover over the end card.
  voiceovers?: (string | null | undefined)[]; endVoiceover?: string | null;
}) {
  const { ffmpeg, workDir, fontsDir, spec, clips, sceneSeconds: L, out } = opts;
  // Output size: full 1080p by default; PROMO_RENDER_SCALE=0.6667 renders 720p
  // (about 25% faster) if a server is too slow.
  const [FW, FH] = DIMS[spec.aspect ?? "9:16"];
  const scale = Math.min(1, Number(process.env.PROMO_RENDER_SCALE || (Number(process.env.PROMO_RENDER_HEIGHT || 0) / Math.max(FW, FH)) || 1));
  const even = (n: number) => Math.round(n * scale / 2) * 2;
  const [W, H] = [even(FW), even(FH)];
  const n = clips.length;
  if (n !== spec.scenes.length) throw new Error("one clip per scene is required");
  const total = n * L - FADE * (n - 1) + END_CARD - FADE;

  await fs.mkdir(workDir, { recursive: true });
  const assPath = path.join(workDir, "promo.ass");
  await fs.writeFile(assPath, buildAss(spec, L, total), "utf8");

  const hasAudio = await Promise.all(clips.map(c => probeHasAudio(ffmpeg, c)));

  // Pass 1: prepare each scene on its own (scale, trim, fades, sound), one
  // ffmpeg at a time, so only one clip is ever decoded at once. Opening every
  // clip in a single ffmpeg held ~1–2 GB of frames, more than a small server has.
  const norm = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H},setsar=1,fps=30,format=yuv420p`;
  const segOut = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-g", "30", "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2"];
  const segments: string[] = [];
  const makeSegment = async (src: string, withAudio: boolean, len: number, vf: string, af: string, file: string) => {
    const a = ["-hide_banner", "-y", "-threads", "2", "-i", src];
    if (!withAudio) a.push("-f", "lavfi", "-t", String(len), "-i", "anullsrc=r=48000:cl=stereo");
    a.push("-filter_complex", `[0:v]${vf}[v];${withAudio ? `[0:a]${af}` : `[1:a]anull`}[a]`, "-map", "[v]", "-map", "[a]", ...segOut, "-t", len.toFixed(3), file);
    await run(ffmpeg, a);
    segments.push(file);
  };
  const audioSeg = (len: number) => `aresample=48000,aformat=channel_layouts=stereo,atrim=0:${len},asetpts=PTS-STARTPTS,apad=whole_dur=${len},atrim=0:${len}`;
  for (let i = 0; i < n; i++) {
    const fades = `${i === 0 ? "" : `fade=t=in:st=0:d=${FADE_EDGE},`}fade=t=out:st=${(L - FADE_EDGE).toFixed(3)}:d=${FADE_EDGE}`;
    await makeSegment(clips[i], hasAudio[i], L, `${norm},trim=0:${L},setpts=PTS-STARTPTS,${fades}`, audioSeg(L), path.join(workDir, `seg${i}.mkv`));
  }
  // End card background: first clip, slowed and pushed in slightly.
  await makeSegment(clips[0], hasAudio[0], END_CARD,
    `${norm},setpts=2*PTS,fps=30,trim=0:${END_CARD},setpts=PTS-STARTPTS,scale=${Math.round(W * 1.08 / 2) * 2}:-2,crop=${W}:${H},setsar=1,fade=t=in:st=0:d=${FADE_EDGE}`,
    `aresample=48000,aformat=channel_layouts=stereo,atrim=0:${END_CARD / 2},asetpts=PTS-STARTPTS,atempo=0.5,volume=0.6,apad=whole_dur=${END_CARD},atrim=0:${END_CARD}`,
    path.join(workDir, "seg-end.mkv"));
  const listFile = path.join(workDir, "segments.txt");
  await fs.writeFile(listFile, segments.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n", "utf8");

  // Pass 2: the joined scenes (read one after another), plus shading, text and narration.
  const args: string[] = ["-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", listFile];
  const useShade = !!opts.shadePng;
  if (useShade) args.push("-i", opts.shadePng!); // one frame, repeated in the filter
  const shadeIdx = 1;

  // Narration inputs, each placed where its scene starts.
  type Vo = { idx: number; start: number; room: number; dur: number };
  const vos: Vo[] = [];
  let nextIdx = useShade ? 2 : 1;
  const voList: { file: string; start: number; room: number }[] = [];
  (opts.voiceovers ?? []).forEach((file, i) => {
    if (file) voList.push({ file, start: i * (L - FADE) + 0.3, room: L - 0.45 });
  });
  if (opts.endVoiceover) voList.push({ file: opts.endVoiceover, start: total - END_CARD + 0.25, room: END_CARD - 0.6 });
  for (const v of voList) {
    const dur = await probeDuration(ffmpeg, v.file);
    args.push("-i", v.file);
    vos.push({ idx: nextIdx++, start: v.start, room: v.room, dur });
  }

  const f: string[] = [];
  let v = "0:v";
  if (useShade) {
    f.push(`[${shadeIdx}:v]scale=${W}:${H},format=yuva420p,loop=loop=-1:size=1:start=0,fps=30,settb=1/30[sh]`, `[0:v][sh]overlay=0:0:shortest=1:format=yuv420[vsh]`);
    v = "vsh";
  }
  const esc = (p: string) => p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  f.push(`[${v}]ass='${esc(assPath)}':fontsdir='${esc(fontsDir)}',trim=0:${total.toFixed(3)},format=yuv420p[vout]`);

  let al = "0:a";
  if (vos.length) {
    // Scene sound (including any on-camera dialogue) dips only while the
    // narrator speaks; lines that run long are sped up slightly (max 1.3x).
    const voLabels: string[] = [];
    vos.forEach((v, j) => {
      const tempo = v.dur > v.room ? Math.min(1.3, v.dur / v.room) : 1;
      const ms = Math.round(v.start * 1000);
      f.push(`[${v.idx}:a]aresample=48000,aformat=channel_layouts=stereo,${tempo > 1 ? `atempo=${tempo.toFixed(3)},` : ""}volume=1.5,adelay=${ms}|${ms},apad=whole_dur=${total.toFixed(3)}[vo${j}]`);
      voLabels.push(`[vo${j}]`);
    });
    if (voLabels.length > 1) f.push(`${voLabels.join("")}amix=inputs=${voLabels.length}:duration=longest:dropout_transition=0:normalize=0[vosum]`);
    else f.push(`${voLabels[0]}anull[vosum]`);
    f.push(`[vosum]asplit=2[vomain][vokey]`);
    f.push(`[${al}][vokey]sidechaincompress=threshold=0.015:ratio=10:attack=15:release=450:makeup=1[aduck]`);
    f.push(`[aduck][vomain]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amix]`);
    al = "amix";
  }
  f.push(`[${al}]atrim=0:${total.toFixed(3)},afade=t=out:st=${(total - 1.2).toFixed(3)}:d=1.2,alimiter=limit=0.95[aout]`);

  args.push(
    "-filter_complex", f.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", process.env.PROMO_X264_PRESET || "ultrafast", "-threads", "2", "-crf", "22", "-maxrate", "5M", "-bufsize", "10M",
    "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", "30",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-t", total.toFixed(3), out,
  );
  await run(ffmpeg, args);
  return { totalSeconds: +total.toFixed(2) };
}
