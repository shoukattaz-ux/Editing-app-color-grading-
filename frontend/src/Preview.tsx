import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Api, VideoInfo } from "./api";
import type { Blueprint } from "./model";
import * as m from "./model";
import { Btn, Empty, Icon } from "./ui";
import { MaskOverlay, ZoneOverlay, BoxesOverlay, LayerOverlay, LightBox, useFitRect } from "./MaskOverlay";
import type { Op } from "./model";
import { sampleHex } from "./keycard";

export type Mode = "original" | "edited" | "compare";

/** Processed still frame at time t (same engine as export). Debounced; stale responses are dropped. */
export const QUICK_WIDTH = 640;          // the long side of the fast frame shown while a slider is dragged
export const SETTLE_MS = 450;            // ... and the full-quality frame follows when nothing has changed for this long

function useFrame(api: Api, bp: Blueprint, t: number, original: boolean, enabled: boolean, width: number | null = 960, view?: string, draft = false, smooth = false) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // ONE frame renders at a time. While it renders, newer requests only replace the "wanted" one; when it finishes, the latest wanted frame
  // is rendered next and everything in between is skipped. (Firing a request for every slider step made the engine render them all at
  // once, competing for the processor, so the frame you actually wanted came last and slowest.)
  const want = useRef<{ key: string; draft: boolean; run: () => Promise<Blob> } | null>(null);
  const [shownDraft, setShownDraft] = useState(false);
  const [shownQuick, setShownQuick] = useState(false);
  const settle = useRef<ReturnType<typeof setTimeout>>();
  const running = useRef(false);
  const shownKey = useRef("");
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const pump = useCallback(async () => {
    if (running.current || !want.current) return;
    const job = want.current; want.current = null; running.current = true; setBusy(true);
    try {
      const blob = await job.run();
      if (alive.current) { shownKey.current = job.key; setShownDraft(job.draft && !job.key.endsWith("|q")); setShownQuick(job.key.endsWith("|q")); setUrl(old => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(blob); }); setErr(null); }
    } catch (e: any) { if (alive.current && !want.current) setErr(e.message); }
    finally { running.current = false; if (alive.current) { if (want.current) pump(); else setBusy(false); } }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const key = JSON.stringify([bp, Math.round(t * 1000), original, width, view ?? "", draft]);
    if (key === shownKey.current && !running.current) return;
    clearTimeout(settle.current);
    // SMOOTH DRAGGING: a change first shows a fast, smaller frame (about a third of the time), and the exact frame follows once nothing has changed for a moment.
    // Key views and loupes always stay exact (they are for judging fine edges).
    if (smooth && !original && !view && width !== null && width > QUICK_WIDTH) {
      const h = setTimeout(() => { want.current = { key: key + "|q", draft: true, run: () => api.frame(bp, t, original, QUICK_WIDTH, view, true) }; pump(); }, running.current ? 30 : 20);
      settle.current = setTimeout(() => { want.current = { key, draft, run: () => api.frame(bp, t, original, width, view, draft) }; pump(); }, SETTLE_MS);
      return () => { clearTimeout(h); clearTimeout(settle.current); };
    }
    const h = setTimeout(() => { want.current = { key, draft, run: () => api.frame(bp, t, original, width, view, draft) }; pump(); }, running.current ? 60 : 160);
    return () => clearTimeout(h);
  }, [api, bp, Math.round(t * 1000), original, enabled, width, view, draft, smooth, pump]);
  return { url, err, busy, draft: shownDraft, quick: shownQuick };
}

export function Preview({ api, bp, video, layout, t, setT, mode, setMode, proxyUrl, stale, onUpdateProxy, proxyBusy, videoRef, playing, setPlaying, auto, setAuto, masks, zone, boxes, objectBox, photo, pick, original }: {
  original?: { url: string | null };          // the Video track holds clips of several videos: Original plays them joined (null = still being prepared)
  pick?: { onPick: (hex: string) => void; onCancel: () => void } | null;
  objectBox?: { box: { x0: number; y0: number; x1: number; y1: number }; pivotAt: [number, number]; label: string; onMove: (dx: number, dy: number) => void; onScale: (f: number) => void } | null;
  boxes?: { list: LightBox[]; selected: number; onChange: (i: number, patch: Partial<LightBox>) => void; onSelect: (i: number) => void } | null;
  photo?: boolean;
  zone?: { x0: number; y0: number; x1: number; y1: number; colour: string; onChange: (patch: Record<string, any>) => void } | null;
  masks?: { ops: Op[]; selected: string | null; onChange: (id: string, patch: Record<string, any>) => void; onSelect: (id: string) => void };
  auto: boolean; setAuto: (v: boolean) => void;
  playing: boolean; setPlaying: (v: boolean | ((p: boolean) => boolean)) => void;
  api: Api; bp: Blueprint; video: VideoInfo | null; layout: m.Layout; t: number; setT: (t: number) => void; mode: Mode; setMode: (m: Mode) => void;
  proxyUrl: string | null; stale: boolean; onUpdateProxy: () => void; proxyBusy: boolean; videoRef: React.RefObject<HTMLVideoElement>;
}) {
  const fps = layout.fps, dur = layout.duration;
  const clipIdx = useRef(0);                       // clip being played in Original mode (the cut timeline is played by jumping between clips)
  const [wipe, setWipe] = useState(50);
  const [loupe, setLoupe] = useState<number>(0);          // 0 = off, else zoom factor (1 = 100% / 1:1 pixels)
  const wrap = useRef<HTMLDivElement>(null);
  // key QC views (matte / edge band / subject on a solid colour): judge a key by looking at the matte, not at the finished picture
  const [qc, setQc] = useState("normal");
  const [qcZoom, setQcZoom] = useState(0);                        // 0 = fit, else 1:1 / 2x / 4x with the normal picture beside it
  const hasKey = bp.operations.some(o => (o.type === "chroma_key" || o.type === "background_removal") && o.enabled !== false);
  const qcOn = qc !== "normal" && mode !== "original" && hasKey;
  const playable = !qcOn && ((mode === "original" && (!original || !!original.url)) || (mode === "edited" && !!proxyUrl && !stale));
  const needEditedFrame = qcOn ? qcZoom > 0 : (mode === "compare" || (mode === "edited" && !playable));
  const full = qcOn ? (qcZoom > 0 ? null : 960) : (mode === "compare" && loupe > 0 ? null : 960);
  const view = useFrame(api, bp, t, false, qcOn && !!video, full, qc);
  const fit = useFitRect(wrap, video?.width ?? 0, video?.height ?? 0);
  // fast draft: the live frame is processed at preview size (key included) instead of full size; key views and 1:1 zooms always stay exact
  const [draft, setDraftRaw] = useState(() => { try { return localStorage.getItem("evp.draft") === "1"; } catch { return false; } });
  const setDraft = (v: boolean) => { setDraftRaw(v); try { localStorage.setItem("evp.draft", v ? "1" : "0"); } catch { /* ignore */ } };
  const bigSource = (video?.width ?? 0) > 960;
  const [smooth, setSmoothRaw] = useState(() => { try { return localStorage.getItem("evp.smooth") !== "0"; } catch { return true; } });
  const setSmooth = (v: boolean) => { setSmoothRaw(v); try { localStorage.setItem("evp.smooth", v ? "1" : "0"); } catch { /* ignore */ } };
  const edited = useFrame(api, bp, t, false, needEditedFrame && !!video, full, undefined, draft && bigSource && full !== null, smooth);
  const orig = useFrame(api, bp, t, true, mode === "compare" && !!video, full);
  const src = mode === "original" ? (original ? original.url : api.sourceUrl()) : proxyUrl;
  // eyedropper: the ORIGINAL frame is shown over the picture and the colour under the pointer is read from it (the screen is only there before the key)
  const pickFrame = useFrame(api, bp, t, true, !!pick && !!video, 960);
  const pickData = useRef<ImageData | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; hex: string } | null>(null);
  useEffect(() => {
    pickData.current = null; if (!pick || !pickFrame.url) return;
    let alive = true; const img = new Image();
    img.onload = () => { if (!alive) return; const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight; const x = c.getContext("2d"); if (!x) return; x.drawImage(img, 0, 0); pickData.current = x.getImageData(0, 0, c.width, c.height); };
    img.src = pickFrame.url; return () => { alive = false; };
  }, [pick, pickFrame.url]);
  useEffect(() => { if (!pick) { setHover(null); return; } const k = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); pick.onCancel(); } }; window.addEventListener("keydown", k, true); return () => window.removeEventListener("keydown", k, true); }, [pick]);   // capture phase: Esc only cancels the eyedropper, it does not also clear the selection
  const colourAt = (e: React.PointerEvent | React.MouseEvent) => {
    const d = pickData.current; if (!d) return null;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
    return { x: e.clientX - r.left, y: e.clientY - r.top, hex: sampleHex(d.data, d.width, d.height, fx, fy, 2) };
  };

  // keep the <video> element and the shared playhead in sync
  // the time the <video> should show for timeline time t: Original = the source file (through the cuts), Edited = the rendered proxy
  const mediaTime = (tt: number) => (mode === "original" && !original ? m.timelineToSource(layout, tt).src : tt);      // the joined clips already follow the timeline
  useEffect(() => {
    const v = videoRef.current; if (!v || !playable) return;
    if (!playing && Math.abs(v.currentTime - mediaTime(t)) > 0.5 / fps) v.currentTime = mediaTime(t);
    if (!playing) clipIdx.current = m.timelineToSource(layout, t).index;
  }, [t, playable, src, playing, fps, layout]);
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      if (v && mode === "original" && layout.cut && !original) {
        const c = layout.clips[clipIdx.current], s = v.currentTime;
        if (c && s >= c.srcEnd - 0.5 / fps) {
          const next = layout.clips[clipIdx.current + 1];
          if (next) { clipIdx.current += 1; v.currentTime = next.srcStart; setT(next.tStart); }
          else { v.pause(); setPlaying(false); setT(Math.max(0, c.tEnd - 1 / fps)); return; }
        } else if (c) setT(c.tStart + Math.max(0, s - c.srcStart));
      } else if (v) { setT(v.currentTime); if (v.ended) setPlaying(false); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick); return () => cancelAnimationFrame(raf);
  }, [playing, mode, layout]);
  useEffect(() => { const v = videoRef.current; if (!v) return; if (playing && playable) v.play().catch(() => setPlaying(false)); else v.pause(); }, [playing, playable]);
  useEffect(() => { if (!playable) setPlaying(false); }, [playable]);

  const step = (n: number) => { setPlaying(false); setT(m.snap(Math.min(dur, Math.max(0, t + n / fps)), fps)); };
  const toggle = () => { if (!playable) return; if (!playing && t >= dur - 1 / fps) setT(0); setPlaying(p => !p); };
  const stop = () => { setPlaying(false); setT(0); };
  (window as any).__evpToggle = toggle; (window as any).__evpStep = step;

  if (!video) return <div className="preview"><Empty icon="film" title="No video imported">Import a source video from the Media tab to start.</Empty></div>;

  const badge = mode === "compare" && loupe > 0 ? `Before/After · full-resolution frames at ${loupe * 100}%` : mode === "original" ? "Original · source quality" : playable ? "Edited · 640px proxy preview (final render is full quality)"
    : mode === "compare" ? "Compare · 960px live frames" : (draft && bigSource ? "Edited · DRAFT live frame (fast; export is full quality)" : "Edited · live frame 960px — press Apply to full video to play it");
  return (
    <div className="preview">
      <div className="stage" ref={wrap}>
        {qcOn && qcZoom === 0 && (view.url ? <img className="media" src={view.url} alt="Key view" /> : <div className="media ph">{view.err ? <span className="err-text">{view.err}</span> : "Rendering…"}</div>)}
        {qcOn && qcZoom > 0 && <Loupe before={edited.url} after={view.url} zoom={qcZoom} labels={["NORMAL", qc === "alpha" ? "MATTE" : qc === "edge" ? "EDGE BAND" : "ON " + qc.toUpperCase()]} />}
        {playable && src && <video ref={videoRef} key={src} src={src} className="media" playsInline preload="auto" crossOrigin="anonymous" onLoadedMetadata={e => { (e.target as HTMLVideoElement).currentTime = mediaTime(t); }} />}
        {mode === "original" && original && !original.url && <div className="media ph">Joining the clips for the Original view…</div>}
        {mode === "edited" && !playable && !qcOn && edited.quick && edited.url && <span className="draft-tag fast-tag" title="A fast, smaller frame while you drag. The exact frame follows when you stop.">FAST PREVIEW · sharpens when you stop</span>}
        {mode === "edited" && !playable && !qcOn && edited.draft && edited.url && <span className="draft-tag" title="Fast draft: processed at preview size. Switch Draft off for exact full quality.">DRAFT</span>}
        {mode === "edited" && !playable && !qcOn && (edited.url ? <img className="media" src={edited.url} alt="Edited frame" /> : <div className="media ph">{edited.err ? <span className="err-text">{edited.err}</span> : "Rendering frame…"}</div>)}
        {mode === "compare" && !qcOn && loupe > 0 && <Loupe before={orig.url} after={edited.url} zoom={loupe} />}
        {mode === "compare" && !qcOn && loupe === 0 && (
          <div className="compare">
            {orig.url && <img className="media" src={orig.url} alt="Original frame" />}
            {edited.url && <img className="media top" src={edited.url} alt="Edited frame" style={{ clipPath: `inset(0 0 0 ${wipe}%)` }} />}
            <div className="wipe-line" style={{ left: `${wipe}%` }} />
            <input className="wipe" type="range" min={0} max={100} value={wipe} onChange={e => setWipe(+e.target.value)} aria-label="Before/after divider" />
            <span className="tag l">BEFORE</span><span className="tag r">AFTER</span>
            {edited.err && <div className="err-banner">{edited.err}</div>}
          </div>)}
        {pick && <>
          <div className="pick-banner"><Icon n="eyedropper" size={14} /> Click the green (or blue) screen · Esc to cancel <Btn label="Cancel" onClick={pick.onCancel} /></div>
          <div className="pick-layer" style={{ left: fit.left, top: fit.top, width: fit.width, height: fit.height }} role="button" aria-label="Pick the screen colour from the original picture"
            onPointerMove={e => setHover(colourAt(e))} onPointerLeave={() => setHover(null)} onClick={e => { const c = colourAt(e); if (c) pick.onPick(c.hex); }}>
            {pickFrame.url ? <img src={pickFrame.url} alt="Original frame" /> : <div className="media ph">{pickFrame.err ? <span className="err-text">{pickFrame.err}</span> : "Loading the original picture…"}</div>}
            {hover && <span className="pick-chip" style={{ left: hover.x + 14, top: hover.y + 14 }}><i style={{ background: hover.hex }} />{hover.hex}</span>}
          </div></>}
        {(edited.busy || orig.busy || view.busy || proxyBusy) && <div className="spin" title="Rendering" />}
        {zone && !(qcOn && qcZoom > 0) && !(mode === "compare" && !qcOn) && <ZoneOverlay rect={fit} zone={zone} onChange={zone.onChange} />}
        {boxes && boxes.list.length > 0 && !(qcOn && qcZoom > 0) && !(mode === "compare" && !qcOn) && <BoxesOverlay rect={fit} boxes={boxes.list} selected={boxes.selected} onChange={boxes.onChange} onSelect={boxes.onSelect} />}
        {objectBox && !(qcOn && qcZoom > 0) && !(mode === "compare" && !qcOn) && <LayerOverlay rect={fit} box={objectBox.box} pivotAt={objectBox.pivotAt} label={objectBox.label} onMove={objectBox.onMove} onScale={objectBox.onScale} />}
        {masks && masks.ops.length > 0 && !(qcOn && qcZoom > 0) && !(mode === "compare" && !qcOn) && <MaskOverlay rect={fit} masks={masks.ops} selected={masks.selected} onChange={masks.onChange} onSelect={masks.onSelect} />}
        {mode === "edited" && !photo && !playable && !qcOn && bp.operations.length > 0 && (          // small, in the corner: never covers the picture, which is already live (nothing to apply without effects)
          <div className="chip-top">{proxyBusy ? <><span className="mini-spin" /> Updating preview video…</>
            : <>{auto ? "Preview video updates automatically" : "Live frame: only this frame is rendered while you edit"}<Btn label="Apply to full video" icon="bolt" kind="primary" onClick={onUpdateProxy} disabled={proxyBusy} title="Render the whole timeline for playback" /></>}</div>)}
      </div>
      <div className="transport">
        <div className="seg" role="tablist" aria-label="Preview mode">
          {(["original", "edited", "compare"] as Mode[]).map(k => <button key={k} className={mode === k ? "on" : ""} onClick={() => setMode(k)} role="tab" aria-selected={mode === k}>{k === "compare" ? "Before/After" : k[0].toUpperCase() + k.slice(1)}</button>)}
        </div>
        {!photo && <Btn icon="stop" title="Stop (return to start)" onClick={stop} />}
        {!photo && <Btn icon="prev" title="Previous frame (←)" onClick={() => step(-1)} />}
        {!photo && <Btn icon={playing ? "pause" : "play"} kind="primary" title={playable ? "Play / pause (Space)" : "To play the edited video, press Apply to full video first (editing renders only the current frame)"} onClick={toggle} disabled={!playable} />}
        {!photo && <Btn icon="next" title="Next frame (→)" onClick={() => step(1)} />}
        {!photo && <code className="tc">{m.formatTime(t, fps)}</code>}
        {!photo ? <input className="scrub" type="range" min={0} max={Math.max(1, Math.round(dur * fps))} value={Math.round(t * fps)} onChange={e => { setPlaying(false); setT(+e.target.value / fps); }} aria-label="Scrub" /> : <span className="spacer" />}
        {mode === "compare" && (
          <select className="loupe-sel" value={loupe} onChange={e => setLoupe(+e.target.value)} aria-label="Zoom loupe" title="Pixel-level before/after at full output resolution">
            <option value={0}>Wipe</option><option value={1}>1:1 zoom</option><option value={2}>200%</option><option value={4}>400%</option>
          </select>)}
        <select className="loupe-sel" value={hasKey ? qc : "normal"} disabled={!hasKey || mode === "original"} onChange={e => setQc(e.target.value)} aria-label="Key view"
          title={!hasKey ? "Add a chroma key or background removal to use the key views" : mode === "original" ? "Switch to Edited or Before/After to look at the key" : "Look at the matte instead of the finished picture: halos and holes are easy to see"}>
          <option value="normal">View: normal</option><option value="alpha">Matte (alpha)</option><option value="edge">Edge band</option>
          <option value="red">On red</option><option value="white">On white</option><option value="grey">On grey</option><option value="checker">On checkerboard</option>
        </select>
        {qcOn && <select className="loupe-sel" value={qcZoom} onChange={e => setQcZoom(+e.target.value)} aria-label="Key view zoom" title="Zoom in on the edge: the normal picture is shown beside the key view">
          <option value={0}>Fit</option><option value={1}>1:1</option><option value={2}>200%</option><option value={4}>400%</option></select>}
        <button className={"autobtn" + (smooth ? " on" : "")} onClick={() => setSmooth(!smooth)} aria-pressed={smooth}
          title={smooth ? "Smooth dragging is ON: while you drag a slider you see a fast, smaller frame, and the exact frame follows when you stop. Click to always wait for the exact frame." : "Smooth dragging is off: every change waits for the exact frame. Click to see a fast frame while you drag."}>{smooth ? "Smooth drag: ON" : "Smooth drag: off"}</button>
        <button className={"autobtn" + (draft ? " on" : "")} onClick={() => setDraft(!draft)} aria-pressed={draft} disabled={!bigSource}
          title={!bigSource ? "Draft makes no difference for videos up to 960 px wide (they are already processed at preview size)"
            : draft ? "Draft is ON: the live frame is processed at preview size (about 2x faster at 1080p, more at 4K). Fine edges are a little less exact than the export. Key views and 1:1 zoom always show full quality. Click for full quality."
            : "Draft is off: the live frame is processed at full quality, exactly like the export. Click for a faster draft while you try settings."}>{draft ? "Draft: ON" : "Draft: off"}</button>
        <button className={"autobtn" + (auto ? " on" : "")} onClick={() => setAuto(!auto)} aria-pressed={auto}
          title={auto ? "Auto-apply is ON: after every change the WHOLE video is rendered again by itself (slow for long or heavy clips). Click to switch it off." : "Auto-apply is off (recommended): editing renders only the current frame; press Apply to full video when you are happy. Click to switch auto-apply on."}>{auto ? "Auto-apply: ON" : "Auto-apply: off"}</button>
        <span className="badge">{badge}</span>
        <Btn icon="full" title="Full screen" onClick={() => wrap.current?.requestFullscreen?.()} />
      </div>
    </div>
  );
}

/** Side-by-side magnifier: both panes show the same spot of full-resolution frames at 1:1 (or 2x/4x) pixels.
 *  Drag either pane to move; the two panes stay locked together. */
function Loupe({ before, after, zoom, labels = ["BEFORE", "AFTER"] }: { before: string | null; after: string | null; zoom: number; labels?: [string, string] }) {
  const [focus, setFocus] = useState({ x: 0.5, y: 0.4 });
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const drag = useRef<{ x: number; y: number; f: { x: number; y: number } } | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!after) return; const i = new Image(); i.onload = () => setNat({ w: i.naturalWidth, h: i.naturalHeight }); i.src = after; }, [after]);
  const style = (url: string | null): React.CSSProperties => {
    if (!url || !nat || !pane.current) return {};
    const pw = pane.current.clientWidth, ph = pane.current.clientHeight, w = nat.w * zoom, h = nat.h * zoom;
    return { backgroundImage: `url(${url})`, backgroundSize: `${w}px ${h}px`, imageRendering: zoom > 1 ? "pixelated" : "auto",
             backgroundPosition: `${pw / 2 - focus.x * w}px ${ph / 2 - focus.y * h}px`, backgroundRepeat: "no-repeat" };
  };
  const down = (e: React.PointerEvent) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, f: focus }; };
  const move = (e: React.PointerEvent) => {
    const d = drag.current; if (!d || !nat) return;
    setFocus({ x: Math.min(1, Math.max(0, d.f.x - (e.clientX - d.x) / (nat.w * zoom))), y: Math.min(1, Math.max(0, d.f.y - (e.clientY - d.y) / (nat.h * zoom))) });
  };
  return (
    <div className="loupe">
      {[[labels[0], before], [labels[1], after]].map(([label, url]) => (
        <div key={label as string} ref={label === labels[1] ? pane : undefined} className="loupe-pane" style={style(url as string | null)}
          onPointerDown={down} onPointerMove={move} onPointerUp={() => { drag.current = null; }} role="img" aria-label={`${label} at ${zoom * 100}%`}>
          <span className="tag l">{label} · {zoom * 100}%</span>
          {!url && <span className="loupe-wait">Rendering full-resolution frame…</span>}
        </div>))}
    </div>);
}
