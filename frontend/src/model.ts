// Pure document model: blueprint editing operations, undo/redo history, timeline math.
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Easing = "linear" | "hold" | "ease_in" | "ease_out" | "ease_in_out";
export const EASINGS: Easing[] = ["linear", "hold", "ease_in", "ease_out", "ease_in_out"];
/** time = seconds RELATIVE TO THE OPERATION'S START; easing shapes the segment that starts at this keyframe */
export interface Keyframe { time: number; value: number; easing?: Easing }
export interface Op {
  id: string; type: string; start: number; end?: number;
  parameters?: Record<string, any>; depends_on?: string[]; enabled?: boolean; label?: string;
  keyframes?: Record<string, Keyframe[]>;
}
export interface Asset { id: string; type: string; path: string }
/** a piece of the Video track. `source` = a video in the project's media (an asset id); none = the project's own video */
export interface Clip { id: string; start: number; end: number; label?: string; source?: string }
export interface Blueprint {
  blueprint_version: string; project?: { name?: string; source_video?: string };
  output?: Record<string, any>; assets: Asset[]; operations: Op[]; clips?: Clip[]; [k: string]: any;
}
export interface ParamSpec { animatable?: boolean; type: string; default?: any; minimum?: number; maximum?: number; enum?: string[]; description?: string; unit?: string; asset_types?: string[]; required?: boolean }
export interface OpSpec { type: string; title: string; category: string; track: string; description: string; supported: boolean; unsupported_reason: string; provides_alpha: boolean; parameters: Record<string, ParamSpec> }
export type Schema = { operations: Record<string, OpSpec> };

export const emptyBlueprint = (name = "Untitled"): Blueprint => ({
  blueprint_version: "1.0", project: { name }, output: { resolution: "source", fps: "source" }, assets: [], operations: [],
});

/** seconds as a number, "12.5", "1:02.250" or "00:01:02.250" (same rules as the backend) */
export function parseTime(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  if (/^(\d+:)?\d{1,2}:\d{1,2}(\.\d+)?$/.test(s)) return s.split(":").reduce((a, p) => a * 60 + parseFloat(p), 0);
  return undefined;
}
/** AI-written blueprints may use timecode strings; the editor works in numbers (unparseable values are left for the validator) */
export function normalizeTimes(bp: Blueprint): Blueprint {
  const fix = (x: any) => { const o = { ...x }; for (const k of ["start", "end"]) if (typeof o[k] === "string") { const n = parseTime(o[k]); if (n !== undefined) o[k] = n; } return o; };
  return { ...bp, operations: bp.operations.map(fix), ...(Array.isArray(bp.clips) ? { clips: bp.clips.map(fix) } : {}) };
}

export function parseBlueprintText(text: string): { bp?: Blueprint; error?: string } {
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "Blueprint root must be a JSON object" };
    if (!Array.isArray(v.operations)) v.operations = v.operations === undefined ? [] : v.operations;
    if (!Array.isArray(v.assets)) v.assets = v.assets === undefined ? [] : v.assets;
    return { bp: Array.isArray(v.operations) ? normalizeTimes(v) : v };
  } catch (e: any) { return { error: e.message }; }
}

// ---------- operation edits (all return a NEW blueprint; inputs are never mutated)
export const withOps = (bp: Blueprint, ops: Op[]): Blueprint => ({ ...bp, operations: ops });
const mapOp = (bp: Blueprint, id: string, f: (o: Op) => Op) => withOps(bp, bp.operations.map(o => (o.id === id ? f(o) : o)));

export function uniqueId(bp: Blueprint, base: string): string {
  const used = new Set(bp.operations.map(o => o.id));
  const stem = base.replace(/_\d+$/, "");
  for (let i = 1; ; i++) { const id = `${stem}_${String(i).padStart(3, "0")}`; if (!used.has(id)) return id; }
}
export function defaults(spec: OpSpec): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, p] of Object.entries(spec.parameters)) if (p.default !== undefined && p.default !== null) out[k] = p.default;
  return out;
}
export function addOp(bp: Blueprint, spec: OpSpec, start: number, end: number): { bp: Blueprint; id: string } {
  const id = uniqueId(bp, spec.type);
  const params: Record<string, any> = {};
  if (spec.type === "text_overlay") params.text = "Text";
  return { bp: withOps(bp, [...bp.operations, { id, type: spec.type, start, end, parameters: params }]), id };
}
/** what a background clip shows, for its label: the picture / video's file name, or "solid colour #rrggbb" */
export function backgroundContent(bp: Blueprint, op: Op): string {
  const aid = op.parameters?.asset_id;
  if (aid) { const a = bp.assets.find(x => x.id === aid); return a ? a.path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "") : String(aid); }
  return `solid colour ${op.parameters?.color ?? "#000000"}`;
}
// ---- studio looks: one look per background (the look takes its colour and light from that background and puts them on the subject in front of it)
const spans = (a: Op, b: Op, dur: number) => a.start < (b.end ?? dur) - 1e-6 && b.start < (a.end ?? dur) - 1e-6;
/** the background a studio look integrates the subject into: the same rule as the engine (a linked background first, else any it overlaps; one that covers the
 *  whole look wins, then the first in the list). null = none. */
export function lookBackground(bp: Blueprint, look: Op, dur: number): string | null {
  const bgs = bp.operations.filter(o => o.type === "background_replacement");
  const linked = bgs.filter(b => look.depends_on?.includes(b.id));
  const cand = (linked.length ? linked : bgs).filter(b => spans(b, look, dur));
  if (!cand.length) return null;
  const covers = cand.find(b => b.start <= look.start + 1e-6 && (b.end ?? dur) >= (look.end ?? dur) - 1e-6);
  return (covers ?? cand[0]).id;
}
/** add a Studio Look for one background: the same times, linked to it. If that background already has its look, nothing is added (`existing` says which). */
export function addStudioLookFor(bp: Blueprint, spec: OpSpec, bgId: string, dur: number): { bp: Blueprint; id?: string; existing?: string } {
  const bg = bp.operations.find(o => o.id === bgId && o.type === "background_replacement"); if (!bg) return { bp };
  const existing = bp.operations.find(o => o.type === "studio_look" && lookBackground(bp, o, dur) === bgId);
  if (existing) return { bp, existing: existing.id };
  const r = addOp(bp, spec, bg.start, bg.end ?? dur);
  const asset = bg.parameters?.asset_id ? bp.assets.find(a => a.id === bg.parameters!.asset_id) : undefined;
  const name = asset ? asset.path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "") : (bg.label || "background");
  return { bp: withOps(r.bp, r.bp.operations.map(o => o.id !== r.id ? o : { ...o, end: bg.end, depends_on: [bgId], label: `Studio look · ${name}` })), id: r.id };
}
// ---- AUTO STUDIO LOOK: every background that has green-screen footage over it gets its own Studio Look by itself
export const AUTO_LOOK = "Auto look · ";
export const isAutoLook = (o: Op) => o.type === "studio_look" && (o.label ?? "").startsWith(AUTO_LOOK);
const isKey = (o: Op) => (o.type === "background_removal" || o.type === "chroma_key") && o.enabled !== false;
/** what a background shows, as a key to compare: the same picture / video (or the same solid colour) = the same background */
const shows = (b: Op) => (b.parameters?.asset_id ? `a:${b.parameters.asset_id}` : `c:${String(b.parameters?.color ?? "#101820").toLowerCase()}`);
/** the part of the timeline a background really covers (it may be longer than the footage above it) */
const covered = (b: Op, dur: number, fps: number): { start: number; end: number } | null => {
  const start = Math.max(0, b.start), end = Math.min(b.end ?? dur, dur);
  return end - start >= 1 / fps - 1e-6 ? { start, end } : null;
};
/** what the auto look reacts to: a key exists, the length of the footage, and each background's place and content. Moving a studio look or changing its settings is not in it. */
export function autoLookSignature(bp: Blueprint, dur: number): string {
  return JSON.stringify([bp.operations.some(isKey), Math.round(dur * 1000), bp.operations.filter(o => o.type === "background_replacement" && o.enabled !== false).map(b => [b.id, b.start, b.end ?? null, shows(b)])]);
}
/** Keep one Studio Look per background that has footage over it. Only does something when the backgrounds or the footage changed since `prev` (null = always), so a look
 *  you delete or turn off is not brought back until the backgrounds change again. Looks it made carry the label "Auto look · ..." and follow their background's times;
 *  a look you made or renamed yourself is never touched. A new look uses the normal settings, or a copy of the look of the same background elsewhere on the track. */
export function syncAutoLooks(next: Blueprint, prev: Blueprint | null, spec: OpSpec, dur: number, prevDur: number, fps: number): Blueprint {
  if (prev && autoLookSignature(next, dur) === autoLookSignature(prev, prevDur)) return next;
  const hasKey = next.operations.some(isKey);
  const bgs = next.operations.filter(o => o.type === "background_replacement" && o.enabled !== false).sort((a, b) => a.start - b.start);
  let bp = next;
  const lookOf = (b: Op) => bp.operations.find(o => o.type === "studio_look" && lookBackground(bp, o, dur) === b.id);
  // 1. auto looks whose background is gone, has no footage above it, or when there is no key at all
  const live = new Set(hasKey ? bgs.filter(b => covered(b, dur, fps)).map(b => b.id) : []);
  const drop = bp.operations.filter(o => isAutoLook(o) && !(o.depends_on ?? []).some(d => live.has(d))).map(o => o.id);
  if (drop.length) bp = withOps(bp, bp.operations.filter(o => !drop.includes(o.id)).map(o => o.depends_on?.some(d => drop.includes(d)) ? { ...o, depends_on: o.depends_on!.filter(d => !drop.includes(d)) } : o));
  // 2. each background with footage above it
  for (const b of bgs) {
    const r = hasKey ? covered(b, dur, fps) : null; if (!r) continue;
    const have = lookOf(b);
    if (have) {
      if (isAutoLook(have) && (have.start !== r.start || have.end !== r.end || !have.depends_on?.includes(b.id)))
        bp = withOps(bp, bp.operations.map(o => o.id !== have.id ? o : { ...o, start: r.start, end: r.end, depends_on: [b.id] }));
      continue;
    }
    if (prev && next.operations.some(o => o.type === "studio_look" && (o.depends_on ?? []).includes(b.id) && o.enabled === false)) continue;   // you turned it off
    const twin = bgs.filter(x => x.id !== b.id && shows(x) === shows(b)).map(lookOf).find(Boolean);                       // the same background elsewhere: the same look
    const r2 = addOp(bp, spec, r.start, r.end);
    const name = backgroundContent(bp, b).replace(/^solid colour /, "");
    bp = withOps(r2.bp, r2.bp.operations.map(o => o.id !== r2.id ? o : { ...o, end: r.end, depends_on: [b.id], label: `${AUTO_LOOK}${name}`, ...(twin?.parameters ? { parameters: JSON.parse(JSON.stringify(twin.parameters)) } : {}) }));
  }
  return bp;
}
/** a Studio Look for every background that has none yet */
export function addStudioLooksForAll(bp: Blueprint, spec: OpSpec, dur: number): { bp: Blueprint; ids: string[] } {
  const ids: string[] = [];
  for (const bg of bp.operations.filter(o => o.type === "background_replacement" && o.enabled !== false)) {
    const r = addStudioLookFor(bp, spec, bg.id, dur); bp = r.bp; if (r.id) ids.push(r.id);
  }
  return { bp, ids };
}
export const deleteOp = (bp: Blueprint, id: string): Blueprint =>
  withOps(bp, bp.operations.filter(o => o.id !== id).map(o => o.depends_on?.includes(id) ? { ...o, depends_on: o.depends_on.filter(d => d !== id) } : o));
export function duplicateOp(bp: Blueprint, id: string): { bp: Blueprint; id?: string } {
  const src = bp.operations.find(o => o.id === id); if (!src) return { bp };
  const nid = uniqueId(bp, src.type);
  const i = bp.operations.indexOf(src);
  const copy: Op = JSON.parse(JSON.stringify({ ...src, id: nid, depends_on: src.depends_on }));
  const ops = [...bp.operations]; ops.splice(i + 1, 0, copy);
  return { bp: withOps(bp, ops), id: nid };
}
export const toggleOp = (bp: Blueprint, id: string) => mapOp(bp, id, o => ({ ...o, enabled: o.enabled === false }));
export const setOpTime = (bp: Blueprint, id: string, start: number, end: number) => mapOp(bp, id, o => {
  const next: Op = { ...o, start, end };
  const dStart = start - o.start, dEnd = o.end === undefined ? NaN : end - o.end;
  // a MOVE (both edges shift together) carries the animation along; moving only the START edge keeps keyframes where they are on the timeline
  if (o.keyframes && Math.abs(dStart) > 1e-9 && !(Math.abs(dEnd - dStart) < 1e-6)) next.keyframes = remapKeyframes(o, a => a, start);
  return next;
});
export const setParam = (bp: Blueprint, id: string, key: string, value: any) =>
  mapOp(bp, id, o => { const p = { ...(o.parameters ?? {}) }; if (value === undefined) delete p[key]; else p[key] = value; return { ...o, parameters: p }; });
export const resetParams = (bp: Blueprint, id: string) => mapOp(bp, id, o => {
  const { keyframes: _k, ...rest } = o;
  return { ...rest, parameters: o.type === "text_overlay" ? { text: o.parameters?.text ?? "Text" } : {} };
});
export function splitOp(bp: Blueprint, id: string, t: number, fps: number): { bp: Blueprint; ids?: [string, string] } {
  const o = bp.operations.find(x => x.id === id);
  const end = o?.end;
  if (!o || end === undefined) return { bp };
  const s = snap(t, fps);
  if (s <= snap(o.start, fps) || s >= snap(end, fps)) return { bp };         // must fall strictly inside
  const nid = uniqueId(bp, o.type);
  const second: Op = { ...JSON.parse(JSON.stringify(o)), id: nid, start: s, depends_on: [...(o.depends_on ?? [])] };
  let left: Record<string, Keyframe[]> | undefined;
  if (o.keyframes) {                                                          // both halves keep the original curve (exact, no hitch)
    left = {}; second.keyframes = {};
    for (const [n, k] of Object.entries(o.keyframes)) { const [l, r] = splitKeyframes(k, s - o.start, end - o.start); left[n] = l; second.keyframes[n] = r; }
  }
  const ops = bp.operations.map(x => (x.id === id ? { ...x, end: s, ...(left ? { keyframes: left } : {}) } : x));
  ops.splice(ops.findIndex(x => x.id === id) + 1, 0, second);
  return { bp: withOps(bp, ops), ids: [id, nid] };
}
export const setOutput = (bp: Blueprint, patch: Record<string, any>) => ({ ...bp, output: { ...(bp.output ?? {}), ...patch } });
export const addAsset = (bp: Blueprint, a: Asset): Blueprint => ({ ...bp, assets: [...bp.assets.filter(x => x.id !== a.id), a] });

// ---------- timeline math
export const snap = (t: number, fps: number) => Math.round(t * fps) / fps;
export const timeToX = (t: number, pxPerSec: number) => t * pxPerSec;
export const xToTime = (x: number, pxPerSec: number, fps: number, duration: number) => Math.min(duration, Math.max(0, snap(x / pxPerSec, fps)));
export function formatTime(t: number, fps: number): string {
  const f = Math.round(t * fps), total = Math.floor(f / fps), fr = f - total * fps;
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}:${p(Math.round(fr))}`;
}
export function dragOp(o: Op, mode: "move" | "start" | "end", deltaSec: number, fps: number, duration: number): { start: number; end: number } {
  const end0 = o.end ?? duration, minLen = 1 / fps;
  if (mode === "move") {
    const len = end0 - o.start;
    const s = Math.min(Math.max(0, snap(o.start + deltaSec, fps)), snap(duration - len, fps));
    return { start: s, end: snap(s + len, fps) };
  }
  if (mode === "start") return { start: Math.min(Math.max(0, snap(o.start + deltaSec, fps)), snap(end0 - minLen, fps)), end: end0 };
  return { start: o.start, end: Math.max(snap(o.start + minLen, fps), Math.min(duration, snap(end0 + deltaSec, fps))) };
}

// ---------- undo / redo history
export interface History<T> { past: T[]; present: T; future: T[]; lastKey?: string; lastAt?: number }
export const newHistory = <T,>(present: T): History<T> => ({ past: [], present, future: [] });
/** commit a change; edits with the same coalesce key within `windowMs` merge into one undo step (slider drags). */
export function commit<T>(h: History<T>, next: T, key?: string, now = Date.now(), windowMs = 800, limit = 200): History<T> {
  if (next === h.present) return h;
  if (key && h.lastKey === key && h.lastAt !== undefined && now - h.lastAt < windowMs)
    return { ...h, present: next, future: [], lastAt: now };
  return { past: [...h.past, h.present].slice(-limit), present: next, future: [], lastKey: key, lastAt: now };
}
export const undo = <T,>(h: History<T>): History<T> => h.past.length
  ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] } : h;
export const redo = <T,>(h: History<T>): History<T> => h.future.length
  ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) } : h;
/** replace present without recording history (e.g. after loading a project) */
export const reset = <T,>(present: T): History<T> => newHistory(present);


// ======================================================================= cutting (clips = edit decision list)
export interface LaidClip extends Clip { sf: number; ef: number; srcStart: number; srcEnd: number; tStart: number; tEnd: number; implicit?: boolean }
export interface Layout { clips: LaidClip[]; duration: number; frames: number; cut: boolean; fps: number }

/** output-grid fps used for all frame snapping (same rule as the backend: numeric output.fps, else the source's) */
export const gridFps = (bp: Blueprint, srcFps: number) => (typeof bp.output?.fps === "number" ? bp.output.fps : srcFps);

/** the length of every video a clip can come from: the project's own video (`main`) and the media videos by asset id.
 *  A plain number = only the project's own video is known (a clip of another video is then not clamped to its file). */
export type Durations = number | { main: number; of: Record<string, number> };
export const durationOf = (d: Durations, source?: string): number =>
  typeof d === "number" ? (source ? Infinity : d) : source ? (d.of[source] ?? Infinity) : d.main;
const mainDuration = (d: Durations) => (typeof d === "number" ? d : d.main);
/** does the Video track hold another video than the project's own? */
export const isMultiSource = (bp: Blueprint) => !!bp.clips?.some(c => c.source) || !!bp.crop;
/** crop of the frame (fractions 0-0.45 of each side); extend = fill the sides up to the output's shape in the screen's own colour; nothing set = no crop at all */
export interface Crop { top?: number; bottom?: number; left?: number; right?: number; extend?: boolean; fill?: string }
export function setCrop(bp: Blueprint, patch: Crop): Blueprint {
  const c: Crop = { ...(bp.crop ?? {}), ...patch };
  const empty = !(c.top || c.bottom || c.left || c.right) && !c.extend;
  const { crop: _drop, ...rest } = bp;
  return empty ? rest as Blueprint : { ...rest, crop: c } as Blueprint;
}

/** split screen: another clip / picture fills the top (or bottom) part of the picture, the edited video the rest; nothing set = no split */
export interface Split { asset_id: string; top?: number; clip_at?: "top" | "bottom"; zoom?: number; offset_x?: number; offset_y?: number; line_color?: string; line_width?: number }
export function setSplit(bp: Blueprint, patch: Partial<Split>): Blueprint {
  const cur = bp.split as Split | undefined;
  const asset_id = patch.asset_id ?? cur?.asset_id;
  if (!asset_id) return bp;                                   // a split needs its clip first
  return { ...bp, split: { top: 0.5, ...(cur ?? {}), ...patch, asset_id } } as Blueprint;
}
export function removeSplit(bp: Blueprint): Blueprint { const { split: _drop, ...rest } = bp; return rest as Blueprint; }

/** timeline layout: the clips back to back. No clips = one implicit clip covering the whole source. */
export function layoutClips(bp: Blueprint, srcDuration: Durations, fps: number): Layout {
  const mainDur = mainDuration(srcDuration);
  const raw: Clip[] = bp.clips && bp.clips.length ? bp.clips : [{ id: "clip_001", start: 0, end: mainDur }];
  let off = 0;
  const clips: LaidClip[] = raw.map(c => {
    const srcFrames = Math.round(durationOf(srcDuration, c.source) * fps);
    const sf = Math.max(0, Math.round(c.start * fps)), ef = Math.min(srcFrames, Math.max(sf + 1, Math.round((c.end ?? durationOf(srcDuration, c.source)) * fps)));
    const n = ef - sf, lc: LaidClip = { ...c, sf, ef, srcStart: sf / fps, srcEnd: ef / fps, tStart: off / fps, tEnd: (off + n) / fps, implicit: !(bp.clips && bp.clips.length) };
    off += n; return lc;
  });
  const cut = !(clips.length === 1 && !clips[0].source && clips[0].sf === 0 && clips[0].ef >= Math.round(mainDur * fps));
  return { clips, duration: off / fps, frames: off, cut, fps };
}
/** which clip is at timeline time t, and the source time it shows */
export function timelineToSource(l: Layout, t: number): { index: number; src: number } {
  const f = Math.min(l.frames - 1, Math.max(0, Math.round(t * l.fps)));
  let off = 0;
  for (let i = 0; i < l.clips.length; i++) {
    const n = l.clips[i].ef - l.clips[i].sf;
    if (f < off + n) return { index: i, src: (l.clips[i].sf + (f - off)) / l.fps };
    off += n;
  }
  const last = l.clips[l.clips.length - 1]; return { index: l.clips.length - 1, src: (last.ef - 1) / l.fps };
}

const toClips = (l: Layout): Clip[] => l.clips.map(c => ({ id: c.id, start: c.sf / l.fps, end: c.ef / l.fps, ...(c.label ? { label: c.label } : {}), ...(c.source ? { source: c.source } : {}) }));
const withClips = (bp: Blueprint, clips: Clip[]): Blueprint => ({ ...bp, clips });
export function uniqueClipId(bp: Blueprint, l: Layout): string {
  const used = new Set([...(bp.clips ?? []).map(c => c.id), ...l.clips.map(c => c.id)]);
  for (let i = 1; ; i++) { const id = `clip_${String(i).padStart(3, "0")}`; if (!used.has(id)) return id; }
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;       // clean float noise (the backend snaps to frames anyway)
/** shift/shrink effect times when `len` seconds are removed from [a, a+len). Effects wholly inside disappear. */
export function rippleRemove(ops: Op[], a: number, len: number, fps: number): { ops: Op[]; removed: string[] } {
  const b = a + len, eps = 0.5 / fps, removed: string[] = [], out: Op[] = [];
  for (const o of ops) {
    const end = o.end;
    if (end !== undefined && end <= a + eps) { out.push(o); continue; }
    if (o.start >= b - eps) { out.push({ ...o, start: r6(o.start - len), ...(end !== undefined ? { end: r6(end - len) } : {}) }); continue; }
    const ns = o.start < a ? o.start : a;
    const ne = end === undefined ? undefined : end > b ? end - len : a;
    if (ne !== undefined && ne - ns < 1 / fps - 1e-9) { removed.push(o.id); continue; }
    const kf = remapKeyframes(o, x => (x < a ? x : x >= b ? x - len : null), ns);       // keyframes in the cut-out range vanish; later ones follow the footage
    out.push({ ...o, start: r6(ns), ...(ne !== undefined ? { end: r6(ne) } : {}), ...(kf ? { keyframes: kf } : {}) });
  }
  return { ops: out, removed };
}
/** make room for `len` seconds at t. Effects after t move; effects spanning t grow; with `attach`, effects ending exactly at t grow too. */
export function rippleInsert(ops: Op[], t: number, len: number, fps: number, attach: boolean): Op[] {
  const eps = 0.5 / fps;
  return ops.map(o => {
    const end = o.end;
    if (o.start >= t - eps) return { ...o, start: r6(o.start + len), ...(end !== undefined ? { end: r6(end + len) } : {}) };
    if (end !== undefined && (end > t + eps || (attach && end >= t - eps))) {
      const kf = remapKeyframes(o, x => (x >= t ? x + len : x), o.start);            // keyframes after the insertion point move with the footage
      return { ...o, end: r6(end + len), ...(kf ? { keyframes: kf } : {}) };
    }
    return o;
  });
}

/** split the clip under timeline time t into two (no change to the picture; effects keep their times) */
export function cutAt(bp: Blueprint, t: number, srcDuration: Durations, fps: number): { bp: Blueprint; ids?: [string, string] } {
  const l = layoutClips(bp, srcDuration, fps);
  const f = Math.round(t * fps);
  let off = 0;
  for (const c of l.clips) {
    const n = c.ef - c.sf;
    if (f > off && f < off + n) {
      const cs = toClips(l), i = l.clips.indexOf(c), cut = c.sf + (f - off), nid = uniqueClipId(bp, l);
      cs.splice(i, 1, { ...cs[i], end: cut / fps }, { id: nid, start: cut / fps, end: c.ef / fps, ...(c.source ? { source: c.source } : {}) });
      return { bp: withClips(bp, cs), ids: [cs[i].id, nid] };
    }
    off += n;
  }
  return { bp };                                  // at a boundary/edge: nothing to cut
}
/** remove a clip (ripple: later footage and effects move earlier). The last clip cannot be removed. */
export function deleteClip(bp: Blueprint, id: string, srcDuration: Durations, fps: number): { bp: Blueprint; removedOps: string[] } {
  const l = layoutClips(bp, srcDuration, fps), c = l.clips.find(x => x.id === id);
  if (!c || l.clips.length < 2) return { bp, removedOps: [] };
  const r = rippleRemove(bp.operations, c.tStart, c.tEnd - c.tStart, fps);
  return { bp: { ...withClips(bp, toClips(l).filter(x => x.id !== id)), operations: r.ops }, removedOps: r.removed };
}
/** change a clip's source in- or out-point (frame-snapped, clamped to the source and to >= 1 frame). Effects ripple. */
export function trimClip(bp: Blueprint, id: string, side: "start" | "end", srcTime: number, srcDuration: Durations, fps: number): Blueprint {
  const l = layoutClips(bp, srcDuration, fps), c = l.clips.find(x => x.id === id);
  if (!c) return bp;
  const srcFrames = Math.round(durationOf(srcDuration, c.source) * fps);
  let sf = c.sf, ef = c.ef;
  if (side === "start") sf = Math.min(ef - 1, Math.max(0, Math.round(srcTime * fps)));
  else ef = Math.max(sf + 1, Math.min(srcFrames, Math.round(srcTime * fps)));
  const delta = (ef - sf) - (c.ef - c.sf);
  if (delta === 0) return bp;
  let ops = bp.operations;
  if (delta < 0) ops = rippleRemove(ops, side === "end" ? c.tEnd + delta / fps : c.tStart, -delta / fps, fps).ops;
  else ops = rippleInsert(ops, side === "end" ? c.tEnd : c.tStart, delta / fps, fps, true);
  const cs = toClips(l).map(x => x.id === id ? { ...x, start: sf / fps, end: ef / fps } : x);
  return { ...withClips(bp, cs), operations: ops };
}
/** duplicate a clip right after itself (a repeated take); later effects move later */
export function duplicateClip(bp: Blueprint, id: string, srcDuration: Durations, fps: number): { bp: Blueprint; id?: string } {
  const l = layoutClips(bp, srcDuration, fps), i = l.clips.findIndex(x => x.id === id);
  if (i < 0) return { bp };
  const nid = uniqueClipId(bp, l), cs = toClips(l), c = l.clips[i];
  cs.splice(i + 1, 0, { id: nid, start: c.sf / fps, end: c.ef / fps, ...(c.source ? { source: c.source } : {}) });
  return { bp: { ...withClips(bp, cs), operations: rippleInsert(bp.operations, c.tEnd, c.tEnd - c.tStart, fps, false) }, id: nid };
}
/** swap a clip with its neighbour. Effects keep their *timeline* times (they do not follow the footage). */
export function moveClip(bp: Blueprint, id: string, dir: -1 | 1, srcDuration: Durations, fps: number): Blueprint {
  const l = layoutClips(bp, srcDuration, fps), i = l.clips.findIndex(x => x.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= l.clips.length) return bp;
  const cs = toClips(l); [cs[i], cs[j]] = [cs[j], cs[i]];
  return withClips(bp, cs);
}
/** put a clip of a video (`source` = its asset id; none = the project's own video) on the Video track at timeline time t: at the nearest clip edge,
 *  so it never lands inside another clip. Later footage and effects move later by its length. */
export function insertClip(bp: Blueprint, source: string | undefined, srcStart: number, srcEnd: number, t: number, srcDuration: Durations, fps: number): { bp: Blueprint; id?: string } {
  const l = layoutClips(bp, srcDuration, fps);
  const sf = Math.max(0, Math.round(srcStart * fps)), ef = Math.max(sf + 1, Math.round(srcEnd * fps));
  let i = l.clips.findIndex(c => t < (c.tStart + c.tEnd) / 2);               // before the first clip whose middle is after t
  if (i < 0) i = l.clips.length;
  const at = i < l.clips.length ? l.clips[i].tStart : l.duration;
  const nid = uniqueClipId(bp, l), cs = toClips(l);
  cs.splice(i, 0, { id: nid, start: sf / fps, end: ef / fps, ...(source ? { source } : {}) });
  return { bp: { ...withClips(bp, cs), operations: rippleInsert(bp.operations, at, (ef - sf) / fps, fps, false) }, id: nid };
}
/** move a clip to another place in the order (0 = first). Effects keep their timeline times. */
export function moveClipTo(bp: Blueprint, id: string, index: number, srcDuration: Durations, fps: number): Blueprint {
  const l = layoutClips(bp, srcDuration, fps), i = l.clips.findIndex(x => x.id === id);
  const j = Math.max(0, Math.min(l.clips.length - 1, index));
  if (i < 0 || i === j) return bp;
  const cs = toClips(l); const [c] = cs.splice(i, 1); cs.splice(j, 0, c);
  return withClips(bp, cs);
}
/** a project whose only clip is the whole source is stored without 'clips' */
export const simplifyClips = (bp: Blueprint, srcDuration: Durations, fps: number): Blueprint => {
  if (!bp.clips) return bp;
  const l = layoutClips(bp, srcDuration, fps);
  if (l.cut) return bp;
  const { clips: _c, ...rest } = bp; return rest as Blueprint;
};

export function labelClip(bp: Blueprint, id: string, label: string, srcDuration: Durations, fps: number): Blueprint {
  const l = layoutClips(bp, srcDuration, fps);
  if (!l.clips.some(c => c.id === id)) return bp;
  return withClips(bp, toClips(l).map(c => c.id === id ? (label ? { ...c, label } : { id: c.id, start: c.start, end: c.end }) : c));
}

// ======================================================================= keyframes (mirror of backend/evp/keyframes.py)
export const MAX_KEYFRAMES = 64;
export function ease(name: Easing | undefined, u: number): number {
  switch (name ?? "linear") {
    case "hold": return 0;
    case "ease_in": return u * u;
    case "ease_out": return u * (2 - u);
    case "ease_in_out": return u * u * (3 - 2 * u);
    default: return u;
  }
}
/** value at time t (relative to the operation's start). kfs sorted by time, non-empty. Held before the first / after the last. */
export function valueAt(kfs: Keyframe[], t: number): number {
  if (t <= kfs[0].time) return kfs[0].value;
  const last = kfs[kfs.length - 1];
  if (t >= last.time) return last.value;
  let lo = 0, hi = kfs.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (kfs[mid].time <= t) lo = mid; else hi = mid; }
  const a = kfs[lo], b = kfs[lo + 1];
  return a.value + (b.value - a.value) * ease(a.easing, (t - a.time) / (b.time - a.time));
}
export const isAnimated = (o: Op, name: string) => !!o.keyframes?.[name]?.length;
/** a parameter's value at TIMELINE time t: interpolated if keyframed, else the static value, else the default */
export function paramAt(o: Op, name: string, t: number, fallback: any): any {
  const k = o.keyframes?.[name];
  if (k?.length) return valueAt(k, t - o.start);
  return o.parameters?.[name] ?? fallback;
}
const sortKf = (k: Keyframe[]) => [...k].sort((a, b) => a.time - b.time);
const clampV = (v: number, min?: number, max?: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v));
const withKf = (bp: Blueprint, id: string, name: string, k: Keyframe[] | null): Blueprint => mapOp(bp, id, o => {
  const kf = { ...(o.keyframes ?? {}) };
  if (k && k.length) kf[name] = k; else delete kf[name];
  const { keyframes: _drop, ...rest } = o;
  return Object.keys(kf).length ? { ...rest, keyframes: kf } : rest;
});

/** add or update the keyframe at (relative) time tRel; creating the animation if the parameter was static */
export function setKeyframe(bp: Blueprint, id: string, name: string, tRel: number, value: number, fps: number, min?: number, max?: number, easing?: Easing): Blueprint {
  const o = bp.operations.find(x => x.id === id); if (!o) return bp;
  const cur = sortKf(o.keyframes?.[name] ?? []);
  const v = clampV(value, min, max), i = cur.findIndex(k => Math.abs(k.time - tRel) < 0.5 / fps);
  if (i >= 0) { if (cur[i].value === v && (easing === undefined || cur[i].easing === easing)) return bp; cur[i] = { ...cur[i], value: v, ...(easing ? { easing } : {}) }; }
  else { if (cur.length >= MAX_KEYFRAMES) return bp; cur.push({ time: snap(tRel, fps), value: v, easing: easing ?? "linear" }); }
  return withKf(bp, id, name, sortKf(cur));
}
/** remove a keyframe; removing the last one turns the parameter static at that value (no visual jump) */
export function removeKeyframe(bp: Blueprint, id: string, name: string, index: number): Blueprint {
  const o = bp.operations.find(x => x.id === id), cur = o?.keyframes?.[name];
  if (!o || !cur || index < 0 || index >= cur.length) return bp;
  if (cur.length === 1) return setParam(withKf(bp, id, name, null), id, name, cur[0].value);
  return withKf(bp, id, name, cur.filter((_, i) => i !== index));
}
/** move a keyframe in time and/or value; it cannot cross its neighbours (one frame of clearance) */
export function moveKeyframe(bp: Blueprint, id: string, name: string, index: number, tRel: number, value: number, fps: number, min?: number, max?: number): Blueprint {
  const cur = bp.operations.find(x => x.id === id)?.keyframes?.[name];
  if (!cur || index < 0 || index >= cur.length) return bp;
  const lo = index > 0 ? cur[index - 1].time + 1 / fps : -Infinity, hi = index < cur.length - 1 ? cur[index + 1].time - 1 / fps : Infinity;
  const k = cur.map((x, i) => i === index ? { ...x, time: Math.min(hi, Math.max(lo, snap(tRel, fps))), value: clampV(value, min, max) } : x);
  return withKf(bp, id, name, k);
}
export function setKeyframeEasing(bp: Blueprint, id: string, name: string, index: number, easing: Easing): Blueprint {
  const cur = bp.operations.find(x => x.id === id)?.keyframes?.[name];
  if (!cur || !cur[index]) return bp;
  return withKf(bp, id, name, cur.map((k, i) => i === index ? { ...k, easing } : k));
}
/** stopwatch on: the first keyframe holds the current value */
export const enableAnimation = (bp: Blueprint, id: string, name: string, tRel: number, value: number, fps: number, min?: number, max?: number) =>
  setKeyframe(bp, id, name, tRel, value, fps, min, max);
/** stopwatch off: back to a static value (the one at the playhead, so nothing jumps) */
export const disableAnimation = (bp: Blueprint, id: string, name: string, value: number) => setParam(withKf(bp, id, name, null), id, name, value);

/** Keyframes of an operation that is cut in two at relative time t (length = its length): both halves keep the ORIGINAL curve.
 *  Only keyframes that can influence a half are kept (inside it plus one bracketing keyframe each side); the right half is shifted by -t. */
export function splitKeyframes(kfs: Keyframe[], t: number, length: number): [Keyframe[], Keyframe[]] {
  const prune = (k: Keyframe[], lo: number, hi: number) => {
    let first = 0, last = k.length - 1;
    for (let i = 0; i < k.length; i++) if (k[i].time <= lo) first = i;
    for (let i = k.length - 1; i >= 0; i--) if (k[i].time >= hi) last = i;
    return k.slice(first, last + 1);
  };
  return [prune(kfs, 0, t), prune(kfs.map(k => ({ ...k, time: k.time - t })), 0, length - t)];
}
/** re-time an operation's keyframes through an absolute-time mapping (null = that moment no longer exists). If nothing survives,
 *  the nearest keyframe is kept at the start so the animation is not silently lost. */
function remapKeyframes(o: Op, map: (abs: number) => number | null, newStart: number): Record<string, Keyframe[]> | undefined {
  if (!o.keyframes) return undefined;
  const out: Record<string, Keyframe[]> = {};
  for (const [name, kfs] of Object.entries(o.keyframes)) {
    let kept = kfs.map(k => ({ ...k, abs: map(o.start + k.time) })).filter(k => k.abs !== null)
      .map(k => ({ time: r6((k.abs as number) - newStart), value: k.value, ...(k.easing ? { easing: k.easing } : {}) }));
    if (!kept.length) { const k = kfs[kfs.length - 1]; kept = [{ time: 0, value: k.value, ...(k.easing ? { easing: k.easing } : {}) }]; }
    kept = sortKf(kept).filter((k, i, a) => i === a.length - 1 || a[i + 1].time - k.time > 1e-6);
    out[name] = kept;
  }
  return out;
}


/** a short human description of what changed between two versions of the blueprint ("Delete Studio Look"), for the Undo / Redo tooltips and toasts */
export function describeChange(a: Blueprint, b: Blueprint, titleOf: (type: string) => string = t => t): string {
  const ao = new Map(a.operations.map(o => [o.id, o])), bo = new Map(b.operations.map(o => [o.id, o]));
  const added = b.operations.filter(o => !ao.has(o.id)), removed = a.operations.filter(o => !bo.has(o.id));
  const name = (o: Op) => titleOf(o.type);
  const nClips = (x: Blueprint) => (x.clips ?? []).length;
  if (added.length && removed.length && added.length === removed.length && added.length > 1) return "Apply blueprint";
  if (added.length === 1 && !removed.length) return `Add ${name(added[0])}`;
  if (removed.length === 1 && !added.length) return `Delete ${name(removed[0])}`;
  if (added.length > 1 && !removed.length) return `Add ${added.length} effects`;
  if (removed.length > 1 && !added.length) return `Delete ${removed.length} effects`;
  if (added.length || removed.length) return "Change effects";
  const ca = JSON.stringify(a.clips ?? null), cb = JSON.stringify(b.clips ?? null);
  if (ca !== cb) return nClips(b) > nClips(a) ? "Cut footage" : nClips(b) < nClips(a) ? "Delete clip" : "Trim or move clip";
  const changed = b.operations.filter(o => JSON.stringify(o) !== JSON.stringify(ao.get(o.id)));
  if (changed.length === 1) {
    const o = changed[0], p = ao.get(o.id)!;
    if (o.start !== p.start || o.end !== p.end) return `Move or trim ${name(o)}`;
    if (JSON.stringify(o.keyframes ?? null) !== JSON.stringify(p.keyframes ?? null)) return `Animate ${name(o)}`;
    if ((o.enabled ?? true) !== (p.enabled ?? true)) return `${(o.enabled ?? true) ? "Enable" : "Disable"} ${name(o)}`;
    const keys = Object.keys({ ...(p.parameters ?? {}), ...(o.parameters ?? {}) }).filter(k => JSON.stringify(p.parameters?.[k]) !== JSON.stringify(o.parameters?.[k]));
    if (keys.length === 1) return `Change ${keys[0].replace(/_/g, " ")} (${name(o)})`;
    return `Edit ${name(o)}`;
  }
  if (changed.length > 1) return `Edit ${changed.length} effects`;
  if (JSON.stringify(a.assets) !== JSON.stringify(b.assets)) return "Change assets";
  if (JSON.stringify(a.output ?? null) !== JSON.stringify(b.output ?? null)) return "Change output settings";
  return "Change";
}


// ---- second objects (layers) and the grades aimed at them
/** the Color Gradings aimed at one second object (they are shown under its clip) */
export const layerGrades = (bp: Blueprint, layerId: string): Op[] => bp.operations.filter(o => o.type === "color_grading" && o.parameters?.layer_id === layerId);
/** a grade aimed at a second object that exists */
export const isLayerChild = (bp: Blueprint, o: Op): boolean => o.type === "color_grading" && !!o.parameters?.layer_id && bp.operations.some(x => x.id === o.parameters!.layer_id && x.type === "layer");
/** a short name for a grade in menus */
export const gradeName = (o: Op): string => (o.label || "Color Grading") + (o.parameters?.layer_id ? " (an object)" : o.parameters?.apply_to === "subject" ? " (main subject)" : o.parameters?.apply_to === "background" ? " (background)" : " (whole picture)");
/** the grade's explicit settings with any 'same_as' link followed (the engine does the same: the linked grade's settings, keeping only its own amount / target) */
export function explicitGrade(bp: Blueprint, id: string, depth = 0): Record<string, any> {
  const o = bp.operations.find(x => x.id === id); if (!o) return {};
  const p = o.parameters ?? {};
  if (!p.same_as || depth > 6) return { ...p };
  const own: Record<string, any> = {}; for (const k of ["amount", "apply_to", "layer_id", "same_as"]) if (p[k] !== undefined) own[k] = p[k];
  return { ...explicitGrade(bp, p.same_as, depth + 1), ...own };
}
/** add a Color Grading aimed at one second object: its own settings, a LINK to another grade (same_as: it follows that grade), or a COPY of another grade's settings */
export function addLayerGrade(bp: Blueprint, layerId: string, from?: { id: string; mode: "link" | "copy" }): { bp: Blueprint; id?: string } {
  const ly = bp.operations.find(o => o.id === layerId && o.type === "layer"); if (!ly) return { bp };
  const id = uniqueId(bp, "color_grading");
  let parameters: Record<string, any> = { layer_id: layerId };
  if (from?.mode === "link") parameters.same_as = from.id;
  else if (from) { const { same_as: _s, layer_id: _l, apply_to: _a, ...rest } = explicitGrade(bp, from.id); parameters = { ...rest, layer_id: layerId }; }
  const op: Op = { id, type: "color_grading", start: ly.start, end: ly.end, parameters };
  return { bp: withOps(bp, [...bp.operations, op]), id };
}
/** a linked grade for the background (or the main subject) that follows an existing grade */
export function addLinkedGrade(bp: Blueprint, fromId: string, applyTo: "subject" | "background"): { bp: Blueprint; id?: string } {
  const src = bp.operations.find(o => o.id === fromId && o.type === "color_grading"); if (!src) return { bp };
  const id = uniqueId(bp, "color_grading");
  const op: Op = { id, type: "color_grading", start: src.start, end: src.end, parameters: { apply_to: applyTo, same_as: fromId } };
  return { bp: withOps(bp, [...bp.operations, op]), id };
}
/** a linked grade becomes independent: it keeps the settings it had, and stops following the other grade */
export function unlinkGrade(bp: Blueprint, id: string): Blueprint {
  const o = bp.operations.find(x => x.id === id); if (!o?.parameters?.same_as) return bp;
  const full = explicitGrade(bp, id); delete full.same_as;
  return mapOp(bp, id, x => ({ ...x, parameters: full }));
}
/** delete a second object together with the grades aimed at it */
export const deleteLayer = (bp: Blueprint, id: string): Blueprint => {
  const kids = new Set(layerGrades(bp, id).map(o => o.id));
  return withOps(bp, bp.operations.filter(o => o.id !== id && !kids.has(o.id)).map(o => o.depends_on?.some(d => d === id || kids.has(d)) ? { ...o, depends_on: o.depends_on.filter(d => d !== id && !kids.has(d)) } : o));
};
