import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Blueprint, Op, Schema } from "./model";
import * as m from "./model";
import type { Issue, VideoInfo } from "./api";
import { Btn, Icon, openContextMenu } from "./ui";
import type { MenuItem } from "./ui";
import { MEDIA_MIME, MediaDrag } from "./Media";

const TRACKS: { id: string; label: string; icon: string }[] = [
  { id: "video", label: "Video", icon: "film" }, { id: "background", label: "Background", icon: "image" }, { id: "layers", label: "Objects", icon: "layers" },
  { id: "effects", label: "Effects", icon: "wand" }, { id: "overlay", label: "Text / Graphics", icon: "text" }, { id: "audio", label: "Audio", icon: "audio" },
];
const CAT_COLOR: Record<string, string> = { Keying: "#2fb57a", Compositing: "#7a6cf0", Color: "#e3913a", Enhance: "#3aa6e3", Graphics: "#e35a8a", Audio: "#a0a63a" };

/** distinct keyframe times (relative to the effect's start) across all its animated parameters */
const kfTimes = (op: Op): number[] => [...new Set(Object.values(op.keyframes ?? {}).flatMap(k => k.map(x => +x.time.toFixed(4))))].sort((a, b) => a - b);

export function Timeline({ bp, schema, video, layout, t, setT, sel, setSel, selClip, setSelClip, edit, issues, zoom, setZoom, sourceName, onCut, onDeleteClip, history, onDropMedia, durations, onRemoveGreen, onRemoveNoise, autoLook, onAutoLook }: {
  autoLook?: boolean; onAutoLook?: (on: boolean) => void;
  onRemoveNoise?: () => void;
  durations?: m.Durations;
  onRemoveGreen?: (ranges: { start: number; end: number }[] | null) => void;
  onDropMedia: (d: MediaDrag, t: number, lane: string) => void;
  history: { canUndo: boolean; canRedo: boolean; undoCount: number; redoCount: number; undoLabel: string; redoLabel: string; onUndo: () => void; onRedo: () => void };
  bp: Blueprint; schema: Schema; video: VideoInfo | null; layout: m.Layout; t: number; setT: (t: number) => void; sel: string | null; setSel: (id: string | null) => void;
  selClip: string | null; setSelClip: (id: string | null) => void;
  edit: (fn: (b: Blueprint) => Blueprint, key?: string) => void; issues: Issue[]; zoom: number; setZoom: (z: number) => void; sourceName: string;
  onCut: () => void; onDeleteClip: (id?: string) => void;
}) {
  const fps = layout.fps, dur = layout.duration || 10;
  const clipDrag = useRef<{ id: string; side: "start" | "end"; x0: number; edge0: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [dropLane, setDropLane] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => { try { return new Set<string>(JSON.parse(localStorage.getItem("evp.objectsOpen") ?? "[]")); } catch { return new Set<string>(); } });
  const toggleOpen = (id: string) => setOpen(o => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); try { localStorage.setItem("evp.objectsOpen", JSON.stringify([...n])); } catch { /* ignore */ } return n; });
  const drag = useRef<{ id: string; mode: "move" | "start" | "end"; x0: number; op: Op } | null>(null);
  const width = Math.max(300, dur * zoom + 40);
  useEffect(() => { const w = (scroller.current?.clientWidth ?? 900) - 160; if (video) setZoom(Math.max(8, Math.min(600, w / video.duration))); }, [video?.duration]);
  const srcDur: m.Durations = durations ?? video?.duration ?? 0;
  // several clips can be selected (Shift / Ctrl / Cmd + click) to remove the green screen of all of them at once
  const [multi, setMulti] = useState<Set<string>>(new Set());
  useEffect(() => { setMulti(ms => (selClip && ms.has(selClip) ? ms : new Set(selClip ? [selClip] : []))); }, [selClip]);
  const reorder = useRef<{ id: string; x0: number; moved: boolean } | null>(null);
  const [reorderX, setReorderX] = useState<number | null>(null);
  const clipName = (c: m.Clip) => (c.source ? (bp.assets.find(a => a.id === c.source)?.path.split(/[\\/]/).pop() ?? c.source) : sourceName);
  const downClip = (e: React.PointerEvent, c: m.LaidClip) => {
    e.stopPropagation(); setSel(null);
    if (e.shiftKey || e.ctrlKey || e.metaKey) {                  // add to / take out of the selection
      setMulti(ms => { const n = new Set(ms); if (n.has(c.id) && n.size > 1) n.delete(c.id); else n.add(c.id); return n; });
      setSelClip(c.id); return;
    }
    if (e.button !== 0) { if (!multi.has(c.id)) setMulti(new Set([c.id])); setSelClip(c.id); return; }   // right-click: keep a multi-selection (the menu acts on it), never start a trim
    setMulti(new Set([c.id])); setSelClip(c.id);
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const side = e.clientX - r.left < 8 ? "start" : r.right - e.clientX < 8 ? "end" : null;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (!side) { reorder.current = { id: c.id, x0: e.clientX, moved: false }; return; }   // the middle of a clip: drag it to another place
    clipDrag.current = { id: c.id, side, x0: e.clientX, edge0: side === "start" ? c.srcStart : c.srcEnd };
  };
  const moveClipDrag = (e: React.PointerEvent) => {
    const ro = reorder.current;
    if (ro) { if (Math.abs(e.clientX - ro.x0) > 6) { ro.moved = true; setReorderX(e.clientX - ro.x0); } return; }
    const d = clipDrag.current; if (!d) return;
    const target = d.edge0 + (e.clientX - d.x0) / zoom;
    edit(b => m.trimClip(b, d.id, d.side, target, srcDur, fps), `trim:${d.id}:${d.side}`);
  };
  const upClip = (e: React.PointerEvent) => {
    clipDrag.current = null;
    const ro = reorder.current; reorder.current = null; setReorderX(null);
    if (!ro || !ro.moved) return;
    const c = layout.clips.find(x => x.id === ro.id); if (!c) return;
    const centre = (c.tStart + c.tEnd) / 2 + (e.clientX - ro.x0) / zoom;
    const others = layout.clips.filter(x => x.id !== ro.id);
    const idx = others.filter(x => (x.tStart + x.tEnd) / 2 < centre).length;
    edit(b => m.moveClipTo(b, ro.id, idx, srcDur, fps));
  };
  const selRanges = (ids: Set<string>) => layout.clips.filter(c => ids.has(c.id)).map(c => ({ start: c.tStart, end: c.tEnd }));

  const lanes = useMemo(() => {
    const res: Record<string, { op: Op; lane: number }[]> = {};
    const ends: Record<string, number[]> = {};
    [...bp.operations].sort((a, b) => a.start - b.start).forEach(op => {
      if (m.isLayerChild(bp, op)) return;                                  // grades aimed at a second object are shown under its clip, not in the Effects track
      const tr = schema.operations[op.type]?.track ?? "effects";
      const e = ends[tr] ?? (ends[tr] = []);
      const end = op.end ?? dur;
      let lane = e.findIndex(x => x <= op.start + 1e-6);
      if (lane < 0) { lane = e.length; e.push(end); } else e[lane] = end;
      (res[tr] ?? (res[tr] = [])).push({ op, lane });
    });
    return res;
  }, [bp.operations, schema, dur]);

  // the Objects track: one row per second object, and (when it is expanded) one row for each grade aimed at it
  const objectRows = useMemo(() => {
    const rows: { op: Op; lane: number; child?: boolean }[] = [];
    bp.operations.filter(o => o.type === "layer").sort((a, b) => a.start - b.start).forEach(l => {
      rows.push({ op: l, lane: rows.length });
      if (open.has(l.id)) m.layerGrades(bp, l.id).forEach(c => rows.push({ op: c, lane: rows.length, child: true }));
    });
    return rows;
  }, [bp.operations, open]);
  const errIds = new Set(issues.filter(i => i.level === "error" && i.op_id).map(i => i.op_id));
  const seek = (e: React.PointerEvent, el: HTMLElement) => { const r = el.getBoundingClientRect(); setT(m.xToTime(e.clientX - r.left, zoom, fps, dur)); };

  const ticks: number[] = [];
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find(s => s * zoom >= 70) ?? 600;
  for (let s = 0; s <= dur; s += step) ticks.push(s);

  const onWheel = (e: React.WheelEvent) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); setZoom(Math.min(600, Math.max(8, zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)))); } };

  const down = (e: React.PointerEvent, op: Op) => {
    e.stopPropagation(); setSel(op.id); setSelClip(null);
    if (e.button !== 0) return;                                  // right-click: select only (the menu opens), never start a drag
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const mode = e.clientX - r.left < 7 ? "start" : r.right - e.clientX < 7 ? "end" : "move";
    drag.current = { id: op.id, mode, x0: e.clientX, op };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const moveDrag = (e: React.PointerEvent) => {
    const d = drag.current; if (!d) return;
    const r = m.dragOp(d.op, d.mode, (e.clientX - d.x0) / zoom, fps, dur);
    edit(b => m.setOpTime(b, d.id, r.start, r.end), "drag:" + d.id);
  };

  return (
    <div className="timeline">
      <div className="tl-bar">
        <span className="tl-title"><Icon n="layers" /> Timeline</span>
        <div className="undo-group" role="group" aria-label="Undo and redo">
          <button className="ur" onClick={history.onUndo} disabled={!history.canUndo} aria-label="Undo"
            title={history.canUndo ? `Undo: ${history.undoLabel} (Ctrl+Z)` : "Nothing to undo"}>
            <Icon n="undo" size={15} /><span>Undo</span>{history.undoCount > 0 && <em>{history.undoCount}</em>}</button>
          <button className="ur" onClick={history.onRedo} disabled={!history.canRedo} aria-label="Redo"
            title={history.canRedo ? `Redo: ${history.redoLabel} (Ctrl+Y)` : "Nothing to redo"}>
            <Icon n="redo" size={15} /><span>Redo</span>{history.redoCount > 0 && <em>{history.redoCount}</em>}</button>
        </div>
        <span className="sep" />
        <Btn icon="scissors" label="Cut" title="Cut the footage at the playhead (C)" disabled={!video} onClick={onCut} />
        <Btn icon="trash" label="Delete clip" kind="danger" title="Delete the selected clip; later footage and effects move earlier (Del)" disabled={!selClip || layout.clips.length < 2} onClick={() => onDeleteClip()} />
        <span className="sep" />
        <Btn icon="split" label="Split effect" title="Split the selected effect at the playhead" disabled={!sel} onClick={() => { if (!sel) return; const r = m.splitOp(bp, sel, t, fps); if (r.ids) { edit(() => r.bp); setSel(r.ids[1]); } }} />
        <Btn icon="trash" label="Delete effect" title="Delete the selected effect (Del)" disabled={!sel} onClick={() => { if (sel) { edit(b => m.deleteOp(b, sel)); setSel(null); } }} />
        {onAutoLook && <button className={"tl-auto" + (autoLook ? " on" : "")} onClick={() => onAutoLook(!autoLook)} aria-pressed={!!autoLook} aria-label="Auto Studio Look"
          title={autoLook ? "Auto Studio Look is ON: every background that has green-screen footage above it gets its own Studio Look by itself, for exactly the time they overlap. Click to switch it off." : "Auto Studio Look is off. Click to switch it on: every background that has green-screen footage above it will get its own Studio Look."}>Auto look: {autoLook ? "ON" : "off"}</button>}
        <span className="spacer" />
        <label className="zoom">Zoom <input type="range" min={8} max={600} value={zoom} onChange={e => setZoom(parseInt(e.target.value))} aria-label="Timeline zoom" /></label>
        <Btn label="Fit" onClick={() => { const w = (scroller.current?.clientWidth ?? 800) - 150; setZoom(Math.max(8, Math.min(600, w / dur))); }} />
      </div>
      <div className="tl-body" ref={scroller} onWheel={onWheel}>
        <div className="tl-inner" style={{ width: width + 120 }}>
          <div className="tl-row ruler-row">
            <div className="tl-label" />
            <div className="ruler" style={{ width }} onPointerDown={e => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); seek(e, e.currentTarget as HTMLElement); }}
              onPointerMove={e => { if (e.buttons) seek(e, e.currentTarget as HTMLElement); }}>
              {ticks.map(s => <span key={s} className="tick" style={{ left: s * zoom }}>{tickLabel(s)}</span>)}
            </div>
          </div>
          {TRACKS.map(tr => {
            const items: { op: Op; lane: number; child?: boolean }[] = tr.id === "layers" ? objectRows : (lanes[tr.id] ?? []);
            const nl = Math.max(1, ...items.map(i => i.lane + 1));
            return (
              <div className="tl-row" key={tr.id} style={{ height: 8 + nl * 28 }}>
                <div className="tl-label"><Icon n={tr.icon} size={14} /> {tr.label}
                  {tr.id === "video" && onRemoveGreen && video && <button className="tl-mini" onClick={() => onRemoveGreen(null)} title="Remove the green screen from all clips (one key over the whole Video track)" aria-label="Remove the green screen from all clips"><Icon n="wand" size={12} /></button>}
                  {tr.id === "audio" && onRemoveNoise && video?.has_audio && <button className="tl-mini" onClick={onRemoveNoise} title="Remove the noise from the whole sound (every clip)" aria-label="Remove the noise from the whole sound"><Icon n="wand" size={12} /></button>}</div>
                <div className={"tl-lane" + (dropLane === tr.id ? " dropok" : "")} style={{ width }}
                  onDragOver={e => { if (e.dataTransfer.types.includes(MEDIA_MIME)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; if (dropLane !== tr.id) setDropLane(tr.id); } }}
                  onDragLeave={() => setDropLane(l => (l === tr.id ? "" : l))}
                  onDrop={e => {
                    const raw = e.dataTransfer.getData(MEDIA_MIME); setDropLane(""); if (!raw) return;
                    e.preventDefault(); const r = e.currentTarget.getBoundingClientRect();
                    try { onDropMedia(JSON.parse(raw) as MediaDrag, m.xToTime(e.clientX - r.left, zoom, fps, dur), tr.id); } catch { /* not ours */ }
                  }} onPointerDown={e => { setSel(null); setSelClip(null); seek(e, e.currentTarget as HTMLElement); }}>
                  {tr.id === "video" && video && layout.clips.map((c, i) => (
                    <div key={c.id} className={`clip source footage ${c.source ? "other" : ""} ${selClip === c.id || (multi.size > 1 && multi.has(c.id)) ? "sel" : ""}`} style={{ left: c.tStart * zoom + (reorderX !== null && reorder.current?.id === c.id ? reorderX : 0), width: Math.max(10, (c.tEnd - c.tStart) * zoom - 1), top: 4, zIndex: reorder.current?.id === c.id ? 5 : undefined }}
                      title={`${c.label || clipName(c)} · ${m.formatTime(c.srcStart, fps).slice(3)} – ${m.formatTime(c.srcEnd, fps).slice(3)} of its video · drag an edge to trim, the middle to move it · Shift+click to select several`}
                      onPointerDown={e => downClip(e, c)} onPointerMove={moveClipDrag} onPointerUp={upClip}
                      onContextMenu={e => { setSel(null); if (!multi.has(c.id)) { setMulti(new Set([c.id])); } setSelClip(c.id); const inside = t > c.tStart + 1 / fps && t < c.tEnd - 1 / fps; const n = layout.clips.length;
                        const many = multi.has(c.id) && multi.size > 1;
                        openContextMenu(e, [
                          ...(onRemoveGreen ? [
                            { label: "Remove the green screen from all clips", icon: "wand", hint: "One key over the whole Video track: every clip, now and later", onClick: () => onRemoveGreen(null) },
                            many ? { label: `Remove the green screen from the ${multi.size} selected clips`, icon: "wand", onClick: () => onRemoveGreen(selRanges(multi)) }
                                 : { label: "Remove the green screen from this clip", icon: "wand", onClick: () => onRemoveGreen(selRanges(new Set([c.id]))) },
                            { sep: true, label: "" }] : []),
                          { label: "Cut at playhead", icon: "scissors", disabled: !inside, hint: inside ? "Split this clip at the playhead (C)" : "Move the playhead inside this clip first", onClick: onCut },
                          { label: "Duplicate clip", icon: "copy", onClick: () => { const r = m.duplicateClip(bp, c.id, srcDur, fps); if (r.id) { edit(() => r.bp); setSelClip(r.id); } } },
                          { label: "Move earlier", disabled: i === 0, onClick: () => edit(b => m.moveClip(b, c.id, -1, srcDur, fps)) },
                          { label: "Move later", disabled: i === n - 1, onClick: () => edit(b => m.moveClip(b, c.id, 1, srcDur, fps)) },
                          { sep: true, label: "" },
                          { label: n < 2 ? "Delete clip (the only clip stays)" : "Delete clip", icon: "trash", danger: true, disabled: n < 2, hint: n < 2 ? "A project keeps at least one clip. Cut it first, then delete the part you do not want." : "Later footage and effects move earlier (Del)", onClick: () => onDeleteClip(c.id) },
                        ]); }}>
                      <i className="handle l" /><Icon n="film" size={12} /><span>{layout.cut ? (c.label || `${clipName(c)} · ${m.formatTime(c.srcStart, fps).slice(3, 8)}–${m.formatTime(c.srcEnd, fps).slice(3, 8)}`) : sourceName}</span><i className="handle r" />
                    </div>))}
                  {tr.id === "video" && layout.cut && layout.clips.slice(1).map(c => <i key={"cut" + c.id} className="cutmark" style={{ left: c.tStart * zoom - 1 }} />)}
                  {tr.id === "audio" && video?.has_audio && items.length === 0 && <div className="clip source audio" style={{ left: 0, width: dur * zoom, top: 4 }}
                    onContextMenu={e => onRemoveNoise && openContextMenu(e, [{ label: "Remove the noise from the whole sound", icon: "wand", hint: "Fans, traffic, hiss and hum, in every clip", onClick: onRemoveNoise }])}><Icon n="audio" size={12} /> Source audio{layout.cut ? " (follows the cuts)" : ""}</div>}
                  {items.map(({ op, lane, child }) => {
                    const spec = schema.operations[op.type]; const end = op.end ?? dur;
                    const isLayer = op.type === "layer";
                    const kids = isLayer ? m.layerGrades(bp, op.id) : [];
                    const grades = bp.operations.filter(o => o.type === "color_grading" && !m.isLayerChild(bp, o) && o.id !== op.id);
                    const layers = bp.operations.filter(o => o.type === "layer");
                    return (
                      <div key={op.id} className={`clip op ${child ? "child" : ""} ${isLayer ? "layerclip" : ""} ${sel === op.id ? "sel" : ""} ${op.enabled === false ? "off" : ""} ${errIds.has(op.id) ? "err" : ""}`}
                        style={{ left: op.start * zoom + (child ? 6 : 0), width: Math.max(10, (end - op.start) * zoom - (child ? 6 : 0)), top: 4 + lane * 28, background: child ? "#b9741f" : (CAT_COLOR[spec?.category ?? ""] ?? "#667") }}
                        title={`${spec?.title ?? op.type}${op.type === "background_replacement" ? ` (${m.backgroundContent(bp, op)})` : ""} · ${op.start.toFixed(2)}–${end.toFixed(2)}s`}
                        onPointerDown={e => down(e, op)} onPointerMove={moveDrag} onPointerUp={() => { drag.current = null; }}
                        onContextMenu={e => { setSel(op.id); setSelClip(null); const inside = t > op.start + 1 / fps && t < end - 1 / fps;
                          const items: MenuItem[] = [];
                          if (isLayer) {
                            items.push({ label: open.has(op.id) ? "Collapse effects" : `Expand effects (${kids.length})`, icon: "layers", hint: "Show or hide the effects aimed at this object under its clip", onClick: () => toggleOpen(op.id) });
                            items.push({ label: "Add a colour grade to this object", icon: "color", hint: "A grade for this object only", onClick: () => { const r = m.addLayerGrade(bp, op.id); if (r.id) { edit(() => r.bp); setSel(r.id); setOpen(o => new Set(o).add(op.id)); } } });
                            grades.slice(0, 6).forEach(g => items.push({ label: `Same grade as: ${m.gradeName(g)}`, icon: "link", hint: "A grade for this object that follows that grade (change one, both change)", onClick: () => { const r = m.addLayerGrade(bp, op.id, { id: g.id, mode: "link" }); if (r.id) { edit(() => r.bp); setSel(r.id); setOpen(o => new Set(o).add(op.id)); } } }));
                            grades.slice(0, 6).forEach(g => items.push({ label: `Copy the grade of: ${m.gradeName(g)}`, icon: "copy", hint: "A separate grade that starts with the same settings", onClick: () => { const r = m.addLayerGrade(bp, op.id, { id: g.id, mode: "copy" }); if (r.id) { edit(() => r.bp); setSel(r.id); setOpen(o => new Set(o).add(op.id)); } } }));
                            items.push({ sep: true, label: "" });
                          } else if (op.type === "background_replacement" && schema.operations["studio_look"]) {
                            const look = bp.operations.find(o => o.type === "studio_look" && m.lookBackground(bp, o, dur) === op.id);
                            const spec = schema.operations["studio_look"];
                            items.push(look
                              ? { label: "Show the Studio Look of this background", icon: "color", hint: "This background already has its look", onClick: () => setSel(look.id) }
                              : { label: "Add a Studio Look for this background", icon: "color", hint: "Same times, linked to this background: its colour and light fall on the person in front of it", onClick: () => { const r = m.addStudioLookFor(bp, spec, op.id, dur); if (r.id) { edit(() => r.bp); setSel(r.id); } } });
                            const missing = bp.operations.filter(o => o.type === "background_replacement" && o.enabled !== false && !bp.operations.some(l => l.type === "studio_look" && m.lookBackground(bp, l, dur) === o.id)).length;
                            if (missing > 1 || (missing === 1 && look)) items.push({ label: `Add a Studio Look for every background (${missing})`, icon: "color", hint: "One look per background that has none yet", onClick: () => { const r = m.addStudioLooksForAll(bp, spec, dur); if (r.ids.length) { edit(() => r.bp); setSel(r.ids[0]); } } });
                            items.push({ sep: true, label: "" });
                          } else if (op.type === "color_grading") {
                            if (op.parameters?.same_as) items.push({ label: "Make independent (keep these settings)", icon: "reset", hint: "Stop following the other grade", onClick: () => edit(b => m.unlinkGrade(b, op.id)) });
                            layers.filter(l => l.id !== op.parameters?.layer_id).slice(0, 6).forEach(l => items.push({ label: `Also apply to: ${l.label || "Object " + l.id}`, icon: "link", hint: "Adds a grade for that object that follows this grade", onClick: () => { const r = m.addLayerGrade(bp, l.id, { id: op.id, mode: "link" }); if (r.id) { edit(() => r.bp); setSel(r.id); setOpen(o => new Set(o).add(l.id)); } } }));
                            if (!op.parameters?.layer_id && op.parameters?.apply_to !== "background") items.push({ label: "Also apply to: the background", icon: "link", hint: "Adds a grade for the background that follows this grade", onClick: () => { const r = m.addLinkedGrade(bp, op.id, "background"); if (r.id) { edit(() => r.bp); setSel(r.id); } } });
                            if (items.length) items.push({ sep: true, label: "" });
                          }
                          items.push(
                            { label: "Duplicate", icon: "copy", onClick: () => { const r = m.duplicateOp(bp, op.id); if (r.id) { edit(() => r.bp); setSel(r.id); } } },
                            { label: "Split at playhead", icon: "split", disabled: !inside, hint: inside ? "" : "Move the playhead inside this effect first", onClick: () => { const r = m.splitOp(bp, op.id, t, fps); if (r.ids) { edit(() => r.bp); setSel(r.ids[1]); } } },
                            { label: op.enabled === false ? "Turn on" : "Turn off (keep it, skip it)", icon: "eye", onClick: () => edit(b => m.toggleOp(b, op.id)) },
                            { sep: true, label: "" },
                            { label: isLayer ? "Delete object and its effects" : "Delete effect", icon: "trash", danger: true, hint: "Del", onClick: () => { edit(b => (isLayer ? m.deleteLayer(b, op.id) : m.deleteOp(b, op.id))); setSel(null); } });
                          openContextMenu(e, items); }}>
                        <i className="handle l" />
                        {isLayer && <button className="clip-exp" aria-label={open.has(op.id) ? "Collapse effects" : "Expand effects"} title={open.has(op.id) ? "Hide the effects of this object" : `Show the effects of this object (${kids.length})`}
                          onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); toggleOpen(op.id); }}>{open.has(op.id) ? "▾" : "▸"}</button>}
                        <span>{op.label || (child ? (op.parameters?.same_as ? "Colour grade (same as another)" : "Colour grade") : op.type === "background_replacement" ? `Background · ${m.backgroundContent(bp, op)}` : spec?.title) || op.type}</span>
                        {isLayer && kids.length > 0 && !open.has(op.id) && <em className="clip-badge" title="Effects aimed at this object">+{kids.length}</em>}
                        <i className="handle r" />
                        {kfTimes(op).filter(k => k >= 0 && k <= end - op.start).map(k => <i key={k} className="kfd" style={{ left: k * zoom - 4 }} title={`keyframe at ${(op.start + k).toFixed(2)}s`} />)}
                      </div>);
                  })}
                </div>
              </div>);
          })}
          <div className="playhead" style={{ left: 96 + t * zoom }}><i /></div>
        </div>
      </div>
    </div>
  );
}

/** ruler label: minutes:seconds (0:00, 0:01.5, 1:30) - plain time, not a frame timecode that reads like minutes */
export function tickLabel(s: number): string {
  const h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), sec = s - h * 3600 - mi * 60;
  const whole = Math.floor(sec + 1e-6), frac = sec - whole > 0.01 ? "." + Math.round((sec - whole) * 10) : "";
  return (h ? `${h}:${String(mi).padStart(2, "0")}` : `${mi}`) + `:${String(whole).padStart(2, "0")}${frac}`;
}
