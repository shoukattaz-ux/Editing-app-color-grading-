import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { importAssetFile, importBackground, importVideoFile, applyLut, useBackgroundItem, useObjectItem, importObject, ensureAsset } from "./imports";
import type { MediaDrag } from "./Media";
import { Api, ApiError, JobState, ProjectState, BatchState, BenchState, ReportConfig, Validation, AiDevice, connection } from "./api";
import * as m from "./model";
import type { Blueprint, Schema } from "./model";
import { Preview, Mode } from "./Preview";
import { Timeline } from "./Timeline";
import { GpuChip } from "./Gpu";
import { useBoxSel, setBoxSel } from "./boxSel";
import { layerBox, pivot, useAssetAspect } from "./layerbox";
import { mergeBlueprint, applyStrength, ExecOptions } from "./merge";
import { Properties } from "./Properties";
import { Sidebar, TABS, Tab, Ctx } from "./Sidebar";
import { Btn, ContextMenuHost, Empty, Icon, fmtEta, resolutionOptions } from "./ui";

type Toast = { id: number; msg: string; kind: "ok" | "err" };
const ACTIVE = ["queued", "running", "paused"];

export default function App() {
  const conn = useMemo(connection, []);
  const api = useMemo(() => (conn ? new Api(conn.base, conn.token) : null), [conn]);
  if (!api) return <Fatal title="Backend not connected">Start the app via Electron, or open this page with <code>?port=…&amp;token=…</code> (see docs/DEVELOPER.md).</Fatal>;
  return <Editor api={api} />;
}

const Fatal = ({ title, children }: { title: string; children: React.ReactNode }) => <div className="fatal"><Empty icon="warn" title={title}>{children}</Empty></div>;

function Editor({ api }: { api: Api }) {
  const [schema, setSchema] = useState<Schema | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [project, setProject] = useState<ProjectState | null>(null);
  const [hist, setHist] = useState<m.History<Blueprint>>(() => m.newHistory(m.emptyBlueprint()));
  const bp = hist.present;
  const srcFps = project?.video?.fps ?? 30;
  // the length of every video in the project's media, so clips of other videos on the Video track are trimmed within their own file
  const [mediaDur, setMediaDur] = useState<Record<string, number>>({});
  // AUTO STUDIO LOOK: every edit that changes the backgrounds or the footage also keeps one Studio Look per background (in the same undo step)
  const [autoLook, setAutoLookRaw] = useState(() => { try { return localStorage.getItem("evp.autoLook") !== "0"; } catch { return true; } });
  const autoRef = useRef<{ on: boolean; spec: Schema["operations"][string] | null; photo: boolean; dur: (b: Blueprint) => number; fps: number }>({ on: true, spec: null, photo: false, dur: () => 0, fps: 30 });
  const durs: m.Durations = useMemo(() => ({ main: project?.video?.duration ?? 0,
    of: Object.fromEntries(bp.assets.filter(a => a.type === "video" && mediaDur[a.path] !== undefined).map(a => [a.id, mediaDur[a.path]])) }), [bp.assets, mediaDur, project?.video?.duration]);
  const tl = useMemo(() => m.layoutClips(bp, durs, m.gridFps(bp, srcFps)), [bp, durs, srcFps]);
  autoRef.current = { on: autoLook, spec: schema?.operations["studio_look"] ?? null, photo: !!project?.photo, fps: m.gridFps(bp, srcFps), dur: b => m.layoutClips(b, durs, m.gridFps(b, srcFps)).duration };
  const [sel, setSelRaw] = useState<string | null>(null);
  const [selClip, setSelClipRaw] = useState<string | null>(null);
  const setSel = useCallback((id: string | null) => { setSelRaw(id); if (id) setSelClipRaw(null); }, []);
  const setSelClip = useCallback((id: string | null) => { setSelClipRaw(id); if (id) setSelRaw(null); }, []);
  const [t, setT] = useState(0);
  const [tab, setTab] = useState<Tab>("blueprint");
  const [mode, setMode] = useState<Mode>("original");
  const [zoom, setZoom] = useState(60);
  const [report, setReport] = useState<Validation | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [proxy, setProxy] = useState<{ key: string; path: string } | null>(null);      // key = the CONTENT of the edit it was rendered from (undo/redo makes new objects with the same content)
  const [job, setJob] = useState<JobState | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [photoSaveOpen, setPhotoSaveOpen] = useState(false);
  const boxSel = useBoxSel();
  const selLayer = project ? bp.operations.find(o => o.id === sel && o.type === "layer") : undefined;
  const selAsset = selLayer ? bp.assets.find(a => a.id === selLayer.parameters?.asset_id) : undefined;
  const layerAspect = useAssetAspect(project ? api : null, selAsset?.path ?? null, selAsset?.type ?? null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importMenu, setImportMenu] = useState(false);
  useEffect(() => { if (window.evp?.isElectron) document.body.classList.add("electron"); }, []);
  const [pathDlg, setPathDlg] = useState<{ title: string; kind: string; resolve: (p: string | null) => void } | null>(null);
  const [saved, setSaved] = useState<Blueprint | null>(null);
  const restoreView = useRef(false);
  const [floorNotes, setFloorNotes] = useState<Record<string, { y: number; cut: boolean }>>({});
  const [hairNotes, setHairNotes] = useState<Record<string, { used: number; skipped: number }>>({});
  const [cameraNotes, setCameraNotes] = useState<Record<string, any>>({});
  const [enhanceNotes, setEnhanceNotes] = useState<Record<string, any>>({});
  const [plateNotes, setPlateNotes] = useState<Record<string, { used: number; rejected: number }>>({});
  const onServer = useRef(false);                  // an auto-save file with unsaved edits exists on disk
  const [autoAt, setAutoAt] = useState<number | null>(null);
  const [layout, setLayout] = useState({ left: 320, right: 330, bottom: 260 });
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pickKey, setPickKeyRaw] = useState<string | null>(null);                     // the key effect whose colour is being picked with the eyedropper
  const setPickKey = (id: string | null) => { if (id) setPlaying(false); setPickKeyRaw(id); };
  const toastId = useRef(0);

  useEffect(() => { api.onPlate = n => setPlateNotes(old => ({ ...old, ...n })); api.onCamera = n => setCameraNotes(old => ({ ...old, ...n })); api.onEnhance = n => setEnhanceNotes(old => ({ ...old, ...n })); api.onHair = n => setHairNotes(old => ({ ...old, ...n })); api.onFloor = n => setFloorNotes(old => ({ ...old, ...n })); return () => { api.onPlate = undefined; api.onCamera = undefined; api.onHair = undefined; api.onFloor = undefined; }; }, [api]);
  useEffect(() => { api.schema().then(setSchema).catch(e => setFatal(e.message)); }, [api]);
  const toast = useCallback((msg: string, kind: "ok" | "err" = "ok") => {
    const id = ++toastId.current; setToasts(t => [...t, { id, msg, kind }]); setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), kind === "err" ? 7000 : 3000);
  }, []);
  // any edit shows its result: the preview leaves "Original" (the untouched source) for "Edited", so a new effect is never invisible
  const edit = useCallback((fn: (b: Blueprint) => Blueprint, key?: string) => {
    setHist(h => {
      let nb = fn(h.present); const a = autoRef.current;
      if (a.on && a.spec && !a.photo && nb !== h.present) nb = m.syncAutoLooks(nb, h.present, a.spec, a.dur(nb), a.dur(h.present), a.fps);
      return m.commit(h, nb, key);
    });
    setMode(md => (md === "original" ? "edited" : md));
  }, []);
  // undo / redo: one place for the buttons above the timeline, the toolbar and Ctrl+Z / Ctrl+Y; says what it undid
  const histRef = useRef(hist); histRef.current = hist;
  const schemaRef = useRef(schema); schemaRef.current = schema;
  const titleOf = useCallback((t: string) => schemaRef.current?.operations[t]?.title ?? t, []);
  const labelNext = (h: m.History<Blueprint>, dir: "undo" | "redo") => {
    const to = dir === "undo" ? h.past[h.past.length - 1] : h.future[0];
    return to ? m.describeChange(dir === "undo" ? to : h.present, dir === "undo" ? h.present : to, titleOf) : "";
  };
  const doUndo = useCallback(() => { const h = histRef.current; if (!h.past.length) return; const l = labelNext(h, "undo"); setHist(m.undo); toast(`Undid: ${l}`); }, [toast, titleOf]);
  const doRedo = useCallback(() => { const h = histRef.current; if (!h.future.length) return; const l = labelNext(h, "redo"); setHist(m.redo); toast(`Redid: ${l}`); }, [toast, titleOf]);
  const askPath = useCallback((title: string, kind: string) => {
    const b = window.evp;
    if (b?.pickFile && b?.pickFolder) {                      // desktop app: the operating system's own dialog, straight away
      const filters = kind === "video" ? [{ name: "Video or photo", extensions: ["mp4", "mov", "mkv", "avi", "webm", "m4v", "jpg", "jpeg", "png", "webp", "bmp"] }]
        : kind === "image" ? [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }] : undefined;
      return (kind === "any" && /folder/i.test(title) ? b.pickFolder(title) : b.pickFile({ title, filters })) as Promise<string | null>;
    }
    return new Promise<string | null>(res => setPathDlg({ title, kind, resolve: res }));      // browser / development: type a path
  }, []);

  const load = useCallback((p: ProjectState) => {
    const ui = (p.ui ?? {}) as Record<string, any>;               // the exact view you left: playhead, tab, zoom, selection, panel sizes
    setProject(p); setHist(m.reset(p.blueprint));
    setSaved(p.restored && p.saved_blueprint ? p.saved_blueprint : p.blueprint);     // restored-but-unsaved work counts as unsaved (title dot, Save)
    setSelRaw(typeof ui.sel === "string" ? ui.sel : null); setSelClipRaw(typeof ui.selClip === "string" ? ui.selClip : null);
    setT(typeof ui.t === "number" && ui.t >= 0 ? ui.t : 0); setProxy(null); setReport(null);
    setZoom(typeof ui.zoom === "number" && ui.zoom > 0 ? ui.zoom : 60);
    if (ui.layout && typeof ui.layout.left === "number") setLayout(l => ({ ...l, ...ui.layout }));
    setToasts(ts => ts.filter(x => x.kind !== "err"));                               // an old error (e.g. a wrong path before) no longer applies
    setMode("original"); setTab((ui.tab as Tab) || (p.video ? "blueprint" : "media"));
    restoreView.current = ui.mode === "edited" && !!p.video;
    onServer.current = !!p.restored;
    if (p.restored) toast("Restored your work exactly as you left it", "ok");
  }, [toast]);

  useEffect(() => { if (t > tl.duration) setT(Math.max(0, tl.duration - 1 / tl.fps)); }, [tl.duration]);
  useEffect(() => { if (selClip && !tl.clips.some(c => c.id === selClip)) setSelClipRaw(null); }, [tl, selClip]);

  // ---- footage cutting (clips)
  const cutHere = useCallback(() => {
    const v = project?.video; if (!v || project?.photo) return;
    const r = m.cutAt(bp, t, durs, tl.fps);
    if (!r.ids) { toast("Move the playhead inside a clip to cut (not at its very start or end)", "err"); return; }
    edit(() => r.bp); setSelClip(r.ids[1]);
  }, [bp, t, project?.video, tl.fps, durs, edit, toast, setSelClip]);
  const removeClip = useCallback((id?: string | null) => {
    const v = project?.video, cid = id ?? selClip; if (!v || !cid) return;
    if (tl.clips.length < 2) { toast("A project needs at least one clip", "err"); return; }
    const r = m.deleteClip(bp, cid, durs, tl.fps);
    edit(() => r.bp); setSelClipRaw(null);
    toast(r.removedOps.length ? `Clip deleted; ${plural(r.removedOps.length, "effect")} that only belonged to it ${r.removedOps.length === 1 ? "was" : "were"} removed` : "Clip deleted");
  }, [bp, selClip, project?.video, tl, durs, edit, toast]);

  useEffect(() => {
    if (!project || !api) return; let alive = true;
    const need = bp.assets.some(a => a.type === "video" && mediaDur[a.path] === undefined);
    if (!need) return;
    api.mediaBin().then(b => { if (alive) setMediaDur(d => ({ ...d, ...Object.fromEntries((b.assets ?? []).filter(x => x.kind === "video" && typeof x.duration === "number").map(x => [x.path, x.duration as number])) })); }).catch(() => {});
    return () => { alive = false; };
  }, [api, project?.path, bp.assets]);

  // validate (debounced) + autosave (debounced) after every document change
  const first = useRef(true);
  useEffect(() => {
    if (!project) return;
    if (first.current) { first.current = false; }
    const h1 = setTimeout(() => api.validate(bp).then(setReport).catch(() => {}), 400);
    const h2 = setTimeout(() => {
      if (bp !== saved) api.putBlueprint(bp, uiState).then(() => { onServer.current = true; setAutoAt(Date.now()); }).catch(() => {});
      else if (onServer.current) api.putBlueprint(bp, uiState, true).then(() => { onServer.current = false; }).catch(() => {});   // undone back to the saved state: forget the auto-save
    }, 350);      // auto-save: nothing waits for the Save button
    return () => { clearTimeout(h1); clearTimeout(h2); };
  }, [bp, project?.path]);

  // the view (playhead, tab, zoom, selection, panels) is saved too, so reopening shows the same screen
  const uiState = useMemo(() => ({ t, tab, mode, zoom, sel, selClip, layout }), [t, tab, mode, zoom, sel, selClip, layout]);
  const latest = useRef({ bp, saved, uiState, has: false });
  latest.current = { bp, saved, uiState, has: !!project };
  useEffect(() => {
    if (!project) return;
    const h = setTimeout(() => { api.putUi(uiState).catch(() => {}); }, 600);
    return () => clearTimeout(h);
  }, [uiState, project?.path]);
  useEffect(() => {
    const flush = async () => {
      const c = latest.current; if (!c.has) return;
      try { if (c.bp !== c.saved) await api.putBlueprint(c.bp, c.uiState); else await api.putUi(c.uiState); } catch { /* nothing more can be done */ }
    };
    (window as any).__evpFlush = flush;                                   // the desktop shell awaits this before it closes the window
    const onHide = () => { const c = latest.current; if (c.has) api.flushNow(c.bp !== c.saved ? c.bp : undefined, c.uiState); };
    const onVis = () => { if (document.visibilityState === "hidden") onHide(); };
    window.addEventListener("pagehide", onHide); document.addEventListener("visibilitychange", onVis);
    return () => { window.removeEventListener("pagehide", onHide); document.removeEventListener("visibilitychange", onVis); delete (window as any).__evpFlush; };
  }, [api]);

  const dirty = project && bp !== saved;
  const save = useCallback(async () => {
    if (!project) return;
    try { const r = await api.save(bp); onServer.current = false; setSaved(bp); setProject(p => p && { ...p, version: r.version, restored: false }); toast(`Saved (version ${r.version})`); } catch (e: any) { toast(e.message, "err"); }
  }, [api, bp, project, toast]);

  /** the whole project (video, pictures, every effect) as one .evpack file: to keep, to move to another computer, or to hand over */
  const packNow = useCallback(async () => {
    if (!project) return;
    const dir = await askPath("Choose the folder to save the project file in", "any"); if (!dir) return;
    try {
      await api.putBlueprint(bp);                                                     // exactly what is on the timeline now
      const r = await api.packProject(dir);
      const mb = (r.size / 1048576).toFixed(1);
      toast(`Project file saved: ${r.path} (${mb} MB, ${r.files} file${r.files === 1 ? "" : "s"})` + (r.missing.length ? ` — NOT included, missing on disk: ${r.missing.join(", ")}` : ""), r.missing.length ? "err" : "ok");
    } catch (e: any) { toast(e.message, "err"); }
  }, [api, bp, project, askPath, toast]);

  // ---- proxy render / execute
  const pollJob = useCallback(async (j: JobState, onDone: (j: JobState) => void) => {
    setJob(j);
    let cur = j;
    let misses = 0;
    while (ACTIVE.includes(cur.state)) {
      await new Promise(r => setTimeout(r, misses ? Math.min(3000, 300 * 2 ** misses) : 300));
      try { cur = await api.job(cur.id); setJob(cur); misses = 0; }
      catch { if (++misses > 12) { cur = { ...cur, state: "failed", error: "lost contact with the engine while rendering" } as JobState; break; } }   // a busy engine is not a failure: keep asking
    }
    onDone(cur);
  }, [api]);
  const proxyJob = useRef<{ id: string; key: string } | null>(null);           // the running full-video render and the edit it is for
  const updateProxy = useCallback(async (target: Blueprint = bp, quiet = false): Promise<boolean> => {
    const key = JSON.stringify(target);
    try {
      const r = await api.render(target, "proxy");
      if (r.job) proxyJob.current = { id: r.job.id, key };
      if (r.cached) { setProxy({ key, path: r.output }); if (!quiet) setMode("edited"); return true; }
      let ok = false;
      await pollJob(r.job!, j => { if (j.state === "done") { ok = true; setProxy({ key, path: r.output }); if (!quiet) { setMode("edited"); toast("Preview ready"); } } else if (j.state === "failed") toast("Preview failed: " + j.error, "err"); });
      return ok;
    } catch (e: any) { toast(e.message, "err"); return false; }
  }, [api, bp, pollJob, toast]);

  // The picture in the preview follows every slider live: only the CURRENT frame is rendered (the same engine as the export). The preview VIDEO
  // (for playback) is rendered only when you press "Apply to full video" (or switch Auto on), so editing never re-processes the whole clip.
  const [autoPreview, setAutoPreviewRaw] = useState(() => { try { return localStorage.getItem("evp.autoApply2") === "1"; } catch { return false; } });        // off by default: while you edit, only the current frame is rendered
  const setAutoPreview = (v: boolean) => { setAutoPreviewRaw(v); try { localStorage.setItem("evp.autoApply2", v ? "1" : "0"); } catch { /* ignore */ } };
  const bpKey = useMemo(() => JSON.stringify(bp), [bp]);
  const failedAuto = useRef<Set<string>>(new Set());
  useEffect(() => {          // you changed something while the whole video renders: that render is for the OLD settings, so stop it (it only slows the live frame)
    const pj = proxyJob.current;
    if (!pj || pj.key === bpKey || !job || job.id !== pj.id || !ACTIVE.includes(job.state)) return;
    proxyJob.current = null;
    api.jobAction(pj.id, "cancel").then(j => { setJob(j); toast("Stopped the full-video render: you changed something. Press Apply to full video when you are happy."); }).catch(() => {});
  }, [bpKey]);                     // edits whose automatic render FAILED: not retried in a loop (the button always retries)
  useEffect(() => {
    if (!project || !project.video || !autoPreview || mode !== "edited") return;
    if (proxy && proxy.key === bpKey) return;                              // already up to date (same content, whatever object)
    if (!report?.ok || tl.duration > 90) return;                           // invalid edits: nothing to render; very long videos: use the button
    if (job && job.kind === "proxy" && ACTIVE.includes(job.state)) return; // one at a time; re-checked when it finishes
    if (failedAuto.current.has(bpKey)) return;
    const h = setTimeout(async () => { const k = bpKey; if (!(await updateProxy(bp, true))) failedAuto.current.add(k); }, 1200);
    return () => clearTimeout(h);
  }, [bpKey, proxy, report, mode, autoPreview, job?.state, project?.path, tl.duration]);
  useEffect(() => {          // reopened on the edited preview: show it again (cached previews come back instantly)
    if (project && restoreView.current) { restoreView.current = false; setMode("edited"); }       // back on the live frame; no render starts by itself (Apply is instant if this video was rendered before)
  }, [project?.path, project?.version]);
  const executeBlueprint = useCallback(async (nb: Blueprint, o: ExecOptions = { how: "add", applyOutput: false, clip: null }) => {
    nb = { ...nb, operations: (nb.operations ?? []).map(x => ({ ...x, start: typeof x.start === "number" ? x.start : 0, end: typeof x.end === "number" ? x.end : tl.duration })) };      // 'no start / end' means the whole video; the timeline needs real times
    nb = applyStrength(nb, schema, o.strength ?? 1);               // "Strength" slider of the Blueprint tab: the master Amount of every pasted effect
    let next = nb, msg = "Blueprint applied — showing the current frame. Press Apply to full video to render it all.";
    if (o.how === "add") {
      // ADD: the pasted blueprint is merged into the timeline; nothing that is already there is removed or replaced
      const r = mergeBlueprint(bp, nb, schema, { applyOutput: o.applyOutput, clip: o.clip }, tl.duration);
      next = r.bp;
      try {
        const v = await api.validate(next);
        const lost = v.warnings.find(w => w.code === "SKIPPED_OPERATION" && w.op_id && bp.operations.some(x => x.id === w.op_id));
        if (!v.ok || lost) { toast(`Nothing was changed: ${(v.errors[0] ?? lost)?.message ?? "the result is not valid"}`, "err"); return; }
        if (v.repaired) next = v.repaired as Blueprint;
      } catch { /* the editor validates again after the edit */ }
      msg = `Added ${plural(r.added.length, "effect")}; your ${plural(bp.operations.length, "existing effect")} ${bp.operations.length === 1 ? "was" : "were"} kept` + (r.notes.length ? ` — note: ${r.notes[0]}` : "") + ". Showing the current frame; press Apply to full video to render it all.";
    }
    edit(() => next); setSel(null); setTab("effects");
    if (nb.operations.some(x => x.type === "studio_look" || x.type === "face_relighting")) msg += " Use the Master light slider (Effects panel) to make all the lights stronger or softer.";
    toast(msg);                                                    // only the current frame is rendered (live); the whole timeline waits for "Apply to full video"
  }, [edit, toast, bp, schema, tl.duration, api]);

  // keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const all = document.querySelectorAll<HTMLElement>(".modal-bg"), modal = all.length ? all[all.length - 1] : null;
      if (e.key === "Escape") {                                                           // Esc closes the open dialog / popover, else clears the selection
        if (modal) { e.preventDefault(); modal.click(); return; }
        const pop = document.querySelector<HTMLElement>(".gpupop .popclose"); if (pop) { pop.click(); return; }
        if (!["INPUT", "TEXTAREA", "SELECT"].includes((e.target as HTMLElement)?.tagName)) { setSel(null); setSelClip(null); }
        return;
      }
      if (modal) return;                                                                  // nothing behind an open dialog reacts to keys
      const tag = (e.target as HTMLElement)?.tagName; if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); }
      else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); doRedo(); }
      else if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
      else if (e.key === " ") { e.preventDefault(); (window as any).__evpToggle?.(); }
      else if (e.key === "ArrowLeft") (window as any).__evpStep?.(-1);
      else if (e.key === "ArrowRight") (window as any).__evpStep?.(1);
      else if (e.key === "Home") { e.preventDefault(); setT(0); }
      else if (e.key === "End") { e.preventDefault(); setT(Math.max(0, tl.duration - 1 / (tl.fps || 25))); }
      else if ((e.key === "c" || e.key === "C") && !mod) { cutHere(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && sel) { edit(b => m.deleteOp(b, sel)); setSel(null); }
      else if ((e.key === "Delete" || e.key === "Backspace") && selClip) { removeClip(); }
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [save, sel, selClip, edit, cutHere, removeClip, doUndo, doRedo, tl.duration, tl.fps]);

  // the Original view of a Video track with clips of several videos plays the joined clips (built by the engine, cached)
  const multi = m.isMultiSource(bp);
  const seqKey = multi ? JSON.stringify([bp.clips, bp.assets, bp.crop, bp.split, bp.output?.resolution]) : "";
  const [seqUrl, setSeqUrl] = useState<{ key: string; url: string | null }>({ key: "", url: null });
  useEffect(() => {
    if (!multi || !project || !api) return; let alive = true;
    const h = setTimeout(() => {
      api.sequence({ blueprint_version: bp.blueprint_version, assets: bp.assets, clips: bp.clips, crop: bp.crop, split: bp.split, output: bp.output, operations: [] } as Blueprint)
        .then(r => { if (alive) setSeqUrl({ key: seqKey, url: r.multi && r.key ? api.sequenceUrl(r.key) : null }); }).catch(() => {});
    }, 700);
    return () => { alive = false; clearTimeout(h); };
  }, [seqKey, project?.path]);

  if (fatal) return <Fatal title="Backend error">{fatal}</Fatal>;
  if (!schema) return <Fatal title="Starting…">Connecting to the processing engine.</Fatal>;
  if (!project) return <><Welcome api={api} onOpen={load} toast={toast} askPath={askPath} /><Toasts toasts={toasts} onClose={id => setToasts(ts => ts.filter(x => x.id !== id))} /><PathDialog dlg={pathDlg} close={() => setPathDlg(null)} /></>;

  const video = project.video;
  const stale = !proxy || proxy.key !== bpKey;
  const issues = [...(report?.errors ?? []), ...(report?.warnings ?? [])];
  const ctx: Ctx = { api, project, bp, schema, video, duration: tl.duration, t, mode, playing, videoRef, edit, setSel, askPath, toast, reload: load, issues, report, executeBlueprint, setReport, selClip, layout: tl, addClip: (d, at) => { addVideoClip(d, at); } };
  // a card from the Media bin dropped on the timeline: backgrounds on the Background track, LUTs on the Effects track, source videos on the Video track
  /** a video dropped on the Video track becomes a clip there (its whole length), at the nearest clip edge; it keeps its own sound */
  const addVideoClip = async (d: MediaDrag, at: number) => {
    if (d.kind !== "video") { toast(d.kind === "image" ? "A picture cannot be a clip: drop it on the Background track" : "Drop a LUT on the Effects track", "err"); return; }
    const fps = tl.fps;
    if (d.src === "source" && d.path === project?.source?.path) {                       // the project's own video again
      const r = m.insertClip(bp, undefined, 0, project?.video?.duration ?? 0, at, durs, fps); edit(() => r.bp); if (r.id) setSelClip(r.id);
      toast("Clip added"); return;
    }
    let id: string | null = bp.assets.find(a => a.path === d.path)?.id ?? null;
    let path = d.path;
    if (!id) {
      if (d.src === "source") {                                                         // an earlier source video: copied into the project's media first
        try { path = (await api.importAsset(d.path)).path; } catch (e: any) { toast(e.message, "err"); return; }
        id = bp.assets.find(a => a.path === path)?.id ?? null;
        if (!id) {
          const base = (d.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 40) || "clip"); let n = 1; let nid = base;
          while (bp.assets.some(a => a.id === nid)) nid = `${base}_${++n}`;
          const asset = { id: nid, type: "video", path }; edit(b => m.addAsset(b, asset)); id = nid;
        }
      } else id = ensureAsset(ctx, d);
    }
    if (!id) return;
    const len = d.duration ?? mediaDur[path] ?? (await api.mediaBin().then(b => (b.assets ?? []).find(x => x.path === path)?.duration).catch(() => undefined));
    if (!len) { toast("Could not read the length of this video", "err"); return; }
    setMediaDur(m0 => ({ ...m0, [path]: len }));
    const D: m.Durations = { main: project?.video?.duration ?? 0, of: { ...(typeof durs === "number" ? {} : durs.of), [id]: len } };
    const cid = id;
    edit(b => m.insertClip(b, cid, 0, len, at, D, fps).bp);
    toast(`'${d.name}' added as a clip with its own sound. To remove the green screen from all clips, right-click a clip or use the wand on the Video track.`);
  };
  /** remove the green screen: one key over the whole Video track (ranges = null), or one key per selected clip (neighbouring clips share one) */
  const removeGreen = (ranges: { start: number; end: number }[] | null) => {
    const spec = schema?.operations["background_removal"]; if (!spec) return;
    const keyOps = bp.operations.filter(o => (o.type === "background_removal" || o.type === "chroma_key") && o.enabled !== false);
    const fps = tl.fps, eps = 0.5 / fps;
    if (!ranges) {
      const all = keyOps.find(o => o.start <= eps && (o.end === undefined || o.end >= tl.duration - eps));
      if (all) { setSel(all.id); toast("The green screen is already removed from every clip (this key covers the whole Video track)"); return; }
    }
    const want = (ranges ?? [{ start: 0, end: tl.duration }]).sort((a, b) => a.start - b.start)
      .reduce<{ start: number; end: number }[]>((acc, r) => { const last = acc[acc.length - 1]; if (last && r.start <= last.end + eps) last.end = Math.max(last.end, r.end); else acc.push({ ...r }); return acc; }, [])
      .filter(r => !keyOps.some(o => o.start <= r.start + eps && (o.end ?? Infinity) >= r.end - eps));         // already covered
    if (!want.length) { toast("These clips already have their green screen removed"); return; }
    let first = "";
    edit(b => want.reduce((acc, r, i) => {
      const x = m.addOp(acc, spec, r.start, r.end); if (i === 0) first = x.id;
      return { ...x.bp, operations: x.bp.operations.map(o => o.id !== x.id ? o : ({ ...o, label: ranges ? "Remove green (selected clips)" : "Remove green (all clips)", parameters: { ...(o.parameters ?? {}), mode: "screen" },
        ...(ranges ? {} : { start: 0, end: undefined }) })) };
    }, b));
    setTimeout(() => first && setSel(first), 0);
    toast(ranges ? `Green screen removed from ${plural(want.length, "part")} of the track. Fine-tune it in the card on the right.` : "Green screen removed from every clip, including clips you add later. Add backgrounds on the Background track.");
  };
  /** switch the auto studio look on or off (remembered); switching it on makes the looks for the backgrounds that are already there */
  const setAutoLook = (on: boolean) => {
    setAutoLookRaw(on); try { localStorage.setItem("evp.autoLook", on ? "1" : "0"); } catch { /* ignore */ }
    const spec = schema?.operations["studio_look"];
    if (on && spec && !project?.photo) {
      const before = bp.operations.filter(o => o.type === "studio_look").length;
      const nb = m.syncAutoLooks(bp, null, spec, tl.duration, tl.duration, tl.fps);
      const added = nb.operations.filter(o => o.type === "studio_look").length - before;
      if (nb !== bp) edit(() => nb);
      toast(added > 0 ? `Auto Studio Look is on: ${plural(added, "background")} now light${added === 1 ? "s" : ""} the footage above ${added === 1 ? "it" : "them"}.` : "Auto Studio Look is on: every background that gets footage above it will light that footage.");
    } else toast(on ? "Auto Studio Look is on" : "Auto Studio Look is off: backgrounds no longer get a look by themselves (the looks already there stay).");
  };
  /** remove the noise from the whole sound: one Noise Removal over the whole timeline (every clip, also clips added later) */
  const removeNoise = () => {
    const spec = schema?.operations["audio_denoise"]; if (!spec) return;
    const eps = 0.5 / tl.fps;
    const all = bp.operations.find(o => o.type === "audio_denoise" && o.enabled !== false && o.start <= eps && (o.end === undefined || o.end >= tl.duration - eps));
    if (all) { setSel(all.id); toast("The noise is already removed from the whole sound"); return; }
    let id = "";
    edit(b => { const r = m.addOp(b, spec, 0, tl.duration); id = r.id; return { ...r.bp, operations: r.bp.operations.map(o => o.id !== r.id ? o : { ...o, end: undefined, label: "Noise removal (whole sound)", parameters: { method: "voice" } }) }; });
    setTimeout(() => id && setSel(id), 0);
    toast("Noise removal added over the whole sound (AI voice cleaner). You hear it after Apply to full video or in the export.");
  };
  const onDropMedia = (d: MediaDrag, at: number, lane: string) => {
    if (d.kind === "lut") { if (lane !== "effects") { toast("Drop a LUT on the Effects track", "err"); return; } applyLut(ctx, d, at); return; }
    if (lane === "video") { addVideoClip(d, at); return; }
    if (d.src === "source") { toast("Drop a video on the Video track (it becomes a clip there)", "err"); return; }
    if (lane === "layers") { useObjectItem(ctx, d, at); return; }                           // dropped on the Objects track: a second object
    if (lane !== "background") { toast("Drop a background on the Background track", "err"); return; }
    useBackgroundItem(ctx, d, at);
  };
  const drag = (key: "left" | "right" | "bottom", sign: 1 | -1) => (e: React.PointerEvent) => {
    const start = key === "bottom" ? e.clientY : e.clientX, v0 = layout[key]; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => setLayout(l => ({ ...l, [key]: Math.max(key === "bottom" ? 140 : 220, Math.min(key === "bottom" ? 520 : 560, v0 + sign * ((key === "bottom" ? ev.clientY : ev.clientX) - start))) }));
    const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
  };

  return (
    <div className="app" style={{ gridTemplateColumns: `56px ${layout.left}px 5px 1fr 5px ${layout.right}px`, gridTemplateRows: project?.photo ? `48px 1fr 0px 64px 26px` : `48px 1fr 5px ${layout.bottom}px 26px` }}>
      <header className="toolbar" style={{ gridColumn: "1 / -1" }}>
        <span className="logo"><Icon n="film" size={18} /> EVP</span>
        <b className="pname">{project.name}{dirty ? " •" : ""}</b>
        <span className="autosave" title="Every change is written to disk within a second, so closing or a crash loses nothing. Save creates a numbered version you can go back to.">{!dirty ? "Saved" : autoAt ? `Auto-saved ${new Date(autoAt).toLocaleTimeString()}` : "Auto-saving…"}</span>
        <span className="sep" />
        <span className="menu-wrap">
          <Btn icon="plus" label="Import" onClick={() => setImportMenu(v => !v)} title="Import a video, a background picture or a LUT" />
          {importMenu && <div className="menu" role="menu" onMouseLeave={() => setImportMenu(false)}>
            <button role="menuitem" onClick={() => { setImportMenu(false); importVideoFile(ctx); }}><Icon n="film" size={15} /> Video (the footage to edit)…</button>
            <button role="menuitem" onClick={() => { setImportMenu(false); importBackground(ctx); }}><Icon n="image" size={15} /> Background image or video…</button>
            <button role="menuitem" onClick={() => { setImportMenu(false); importObject(ctx); }}><Icon n="layers" size={15} /> Second object (green screen video or picture)…</button>
            <button role="menuitem" onClick={() => { setImportMenu(false); importAssetFile(ctx, "Import a colour LUT (.cube / .3dl)", "any"); }}><Icon n="color" size={15} /> Colour LUT…</button>
          </div>}
        </span>
        <Btn icon="save" label="Save" onClick={save} title="Save (Ctrl+S)" />
        <Btn icon="export" label="Project file" onClick={packNow} title="Save the whole project - your video, the pictures and every effect - as ONE .evpack file. Open it later (or on another computer) from the start screen: everything is back on the timeline, ready to edit." />
        <Btn icon="undo" onClick={doUndo} disabled={!hist.past.length} title="Undo (Ctrl+Z)" />
        <Btn icon="redo" onClick={doRedo} disabled={!hist.future.length} title="Redo (Ctrl+Y)" />
        <span className="spacer" />
        <Btn icon="bolt" label="Execute Blueprint" kind={bp.operations.length === 0 ? "primary" : undefined} onClick={() => setTab("blueprint")} title="Open the blueprint panel to paste, validate and execute" />
        {!project.photo && <Btn icon="eye" label="Apply to full video" kind={bp.operations.length > 0 && stale ? "primary" : undefined} onClick={() => updateProxy()} disabled={!video || (report ? !report.ok : false)} title="Happy with this frame? Render the whole timeline (640px preview video for playback). While you edit, only the current frame is rendered. Export makes the final full-quality file." />}
        {project.photo ? <Btn icon="export" label="Save photo" kind="primary" onClick={() => setPhotoSaveOpen(true)} disabled={!video} title="Save the edited photo as PNG, JPG or WebP at full size (the original is never changed)" />
          : <Btn icon="export" label="Export" onClick={() => setExportOpen(true)} disabled={!video} />}
        <GpuChip api={api} working={!!job && ACTIVE.includes(job.state)} />
        <Btn icon="gear" onClick={() => setSettingsOpen(true)} title="Settings: problem reports" />
      </header>

      <nav className="rail" aria-label="Panels">
        {TABS.map(x => <button key={x.id} className={tab === x.id ? "on" : ""} onClick={() => setTab(x.id)} title={x.label} aria-label={x.label}><Icon n={x.icon} size={18} /><span>{x.label}</span></button>)}
      </nav>
      <aside className="side"><Sidebar tab={tab} ctx={ctx} /></aside>
      <div className="vhandle" onPointerDown={drag("left", 1)} />

      <main className="center">
        {project.restored && dirty && (
          <div className="recovery"><Icon n="check" /> Restored your work exactly as you left it{project.restored_at ? ` (${new Date(project.restored_at * 1000).toLocaleString()})` : ""}. It was auto-saved but not yet saved as a version.
            <Btn label="Save now" kind="primary" onClick={save} />
            <Btn label="Back to last saved version" onClick={async () => { try { load(await api.revert()); toast("Went back to the last saved version"); } catch (e: any) { toast(e.message, "err"); } }} /></div>)}
        <Preview photo={!!project.photo} original={multi ? { url: seqUrl.key === seqKey ? seqUrl.url : null } : undefined} pick={pickKey ? { onPick: (hex: string) => { const id = pickKey; edit(b => { let nb = m.setParam(b, id, "key_color", hex); const o = nb.operations.find(x => x.id === id); if (o && o.parameters?.mode === "screen") nb = m.setParam(nb, id, "auto_screen", false); return nb; }); setPickKeyRaw(null); toast(`Screen colour ${hex} picked`); }, onCancel: () => setPickKeyRaw(null) } : null} objectBox={(() => {
            if (!selLayer || !layerAspect || !video) return null;
            const q = selLayer.parameters ?? {}; const kfs = selLayer.keyframes ?? {};
            const rel = t - selLayer.start;                                               // time inside the object's own clip
            const num = (k: string, d: number) => (kfs[k]?.length ? m.valueAt(kfs[k], rel) : typeof q[k] === "number" ? q[k] as number : d);     // animated values are read at the playhead
            const geo = { x: num("x", 0), y: num("y", 0), scale: num("scale", 0.5), anchor: (q.anchor === "center" ? "center" : "bottom") as "bottom" | "center" };
            const res = typeof bp.output?.resolution === "string" && /^\d+x\d+$/.test(bp.output.resolution) ? bp.output.resolution.split("x").map(Number) : [video.width, video.height];
            const box = layerBox(geo, layerAspect, res[0] / res[1]);
            const LIM: Record<string, [number, number]> = { x: [-1.5, 1.5], y: [-1.5, 1.5], scale: [0.02, 4] };
            // set one value: a keyframe at the playhead when that parameter is animated, otherwise the plain value; always from the latest state, so fast drags lose no steps
            const put = (b: Blueprint, k: string, v: number): Blueprint => {
              const o = b.operations.find(x => x.id === selLayer.id); const [lo, hi] = LIM[k]; const val = Math.min(hi, Math.max(lo, +v.toFixed(4)));
              return o?.keyframes?.[k]?.length ? m.setKeyframe(b, selLayer.id, k, rel, val, tl.fps, lo, hi) : m.setParam(b, selLayer.id, k, val);
            };
            const cur = (b: Blueprint, k: string, d: number): number => { const o = b.operations.find(x => x.id === selLayer.id); const kk = o?.keyframes?.[k]; return kk?.length ? m.valueAt(kk, rel) : typeof o?.parameters?.[k] === "number" ? o.parameters[k] : d; };
            return { box, pivotAt: pivot(box, geo.anchor), label: selLayer.label || "Second object",
              onMove: (dx: number, dy: number) => edit(b => put(put(b, "x", cur(b, "x", 0) + dx), "y", cur(b, "y", 0) + dy), `obj:${selLayer.id}`),
              onScale: (f: number) => edit(b => put(b, "scale", cur(b, "scale", 0.5) * f), `obj:${selLayer.id}`) }; })()} boxes={(() => { const o = bp.operations.find(x => x.id === sel); const q = o?.parameters ?? {};
            if (!o || o.type !== "studio_look" || !(typeof q.colour_light === "number" && q.colour_light > 0) || !Array.isArray(q.colour_zones) || !q.colour_zones.length) return null;
            return { list: q.colour_zones as any[], selected: Math.min(boxSel, q.colour_zones.length - 1), onSelect: setBoxSel,
              onChange: (i: number, patch: Record<string, any>) => edit(b => m.setParam(b, o.id, "colour_zones", (q.colour_zones as any[]).map((z, k) => k === i ? { ...z, ...patch } : z)), `box:${o.id}:${i}`) }; })()} zone={(() => { const o = bp.operations.find(x => x.id === sel); const q = o?.parameters ?? {};
            if (!o || o.type !== "studio_look" || !(typeof q.colour_light === "number" && q.colour_light > 0) || q.colour_light_place !== "zone") return null;
            const n = (k: string, d: number) => (typeof q[k] === "number" ? q[k] : d);
            return { x0: n("colour_light_zone_x0", 0.25), y0: n("colour_light_zone_y0", 0.1), x1: n("colour_light_zone_x1", 0.75), y1: n("colour_light_zone_y1", 0.9), colour: typeof q.colour_light_color_a === "string" ? q.colour_light_color_a : "#19b8ff",
              onChange: (patch: Record<string, any>) => edit(b => Object.entries(patch).reduce((acc, [k, v]) => m.setParam(acc, o.id, k, v), b), `zone:${o.id}`) }; })()}
          masks={{ ops: bp.operations.find(o => o.id === sel)?.type === "matte_mask" ? bp.operations.filter(o => o.type === "matte_mask" && o.enabled !== false) : [], selected: bp.operations.find(o => o.id === sel)?.type === "matte_mask" ? sel : null,
            onChange: (id, patch) => edit(b => Object.entries(patch).reduce((acc, [k, v]) => m.setParam(acc, id, k, v), b), `mask:${id}`), onSelect: setSel }} playing={playing} setPlaying={setPlaying} api={api} bp={bp} video={video} layout={tl} t={t} setT={setT} mode={mode} setMode={setMode} proxyUrl={proxy ? api.mediaUrl(proxy.path) : null}
          stale={stale} onUpdateProxy={() => { failedAuto.current.delete(bpKey); updateProxy(); }} auto={autoPreview} setAuto={setAutoPreview} proxyBusy={!!job && job.kind === "proxy" && ACTIVE.includes(job.state)} videoRef={videoRef} />
      </main>
      <div className="vhandle" onPointerDown={drag("right", -1)} />
      <aside className="side right"><Properties durations={durs} pickKey={pickKey} onPickKey={setPickKey} api={api} enhanceNotes={enhanceNotes} floorNotes={floorNotes} hairNotes={hairNotes} cameraNotes={cameraNotes} keyDoctor={(id: string) => api.keyDoctor(bp, id)} importAsset={() => importAssetFile(ctx, "Import the clean plate (a video or picture of the EMPTY green screen)", "any")} importSplitClip={() => importAssetFile(ctx, "Choose the clip or picture for the split screen", "any")} plateNotes={plateNotes} bp={bp} schema={schema} video={video} layout={tl} sel={sel} selClip={selClip} edit={edit} t={t} setT={setT} issues={issues} onSelect={setSel} onSelectClip={setSelClip}
          onCut={cutHere} onDeleteClip={() => removeClip()} onReapply={() => updateProxy()} /></aside>

      <div className="hhandle" style={{ gridColumn: "2 / -1", display: project.photo ? "none" : undefined }} onPointerDown={drag("bottom", -1)} />
      <div style={{ gridColumn: "1 / -1" }}>
        {project.photo ? <PhotoStrip photo={project.photo} bp={bp} sel={sel} setSel={setSel} /> : <Timeline durations={durs} autoLook={autoLook} onAutoLook={setAutoLook} onRemoveGreen={removeGreen} onRemoveNoise={removeNoise} onDropMedia={onDropMedia} history={{ canUndo: hist.past.length > 0, canRedo: hist.future.length > 0, undoCount: hist.past.length, redoCount: hist.future.length, undoLabel: labelNext(hist, "undo"), redoLabel: labelNext(hist, "redo"), onUndo: doUndo, onRedo: doRedo }} bp={bp} schema={schema} video={video} layout={tl} t={t} setT={setT} sel={sel} setSel={setSel} selClip={selClip} setSelClip={setSelClip} edit={edit} issues={issues} zoom={zoom} setZoom={setZoom}
          onCut={cutHere} onDeleteClip={(id?: string) => removeClip(id)} sourceName={project.source?.path?.split(/[\\/]/).pop() ?? "source"} />}
      </div>
      <footer className="status" style={{ gridColumn: "1 / -1" }}>
        {(() => {
          const warns = (report?.warnings ?? []).filter(w => w.code !== "NO_OPERATIONS");             // an empty project is not a problem
          const txt = !report ? "Checking…" : !report.ok ? `✖ ${plural(report.errors.length, "problem")} — click to see` : report.plan.length === 0 ? "No effects yet: add one from Effects, or paste a blueprint"
            : `✔ ${plural(report.plan.length, "effect")} ready` + (warns.length ? ` · ${plural(warns.length, "note")} — click to see` : "");
          return <button className={"status-link" + (report && !report.ok ? " bad" : "")} onClick={() => setTab("blueprint")} title="Open the project check in the Blueprint panel">{txt}</button>;
        })()}
        {job && <JobBar job={job} api={api} onUpdate={setJob} compact />}
        <span className="spacer" /><span>{hist.past.length ? plural(hist.past.length, "undo step") : "Nothing to undo"}</span>
      </footer>
      {settingsOpen && <SettingsDialog api={api} onClose={() => setSettingsOpen(false)} toast={toast} />}
      {photoSaveOpen && project.photo && <PhotoSaveDialog askPath={askPath} api={api} bp={bp} onClose={() => setPhotoSaveOpen(false)} toast={toast} photo={project.photo} />}
      {exportOpen && <ExportDialog askPath={askPath} api={api} bp={bp} edit={edit} onClose={() => setExportOpen(false)} job={job} setJob={setJob} pollJob={pollJob} toast={toast} projectName={project.name} video={video} />}
      <Toasts toasts={toasts} onClose={id => setToasts(ts => ts.filter(x => x.id !== id))} /><PathDialog dlg={pathDlg} close={() => setPathDlg(null)} /><ContextMenuHost />
    </div>
  );
}

function PhotoStrip({ photo, bp, sel, setSel }: { photo: NonNullable<ProjectState["photo"]>; bp: Blueprint; sel: string | null; setSel: (id: string | null) => void }) {
  return (
    <div className="photostrip" aria-label="Photo layers">
      <span className="ps-name" title={photo.original}><Icon n="image" size={15} /> <b>{photo.name}</b> <em>{photo.width} × {photo.height}</em></span>
      <span className="ps-fx">{bp.operations.length === 0 ? <em>No effects yet: pick one from Effects on the left.</em>
        : bp.operations.map(o => <button key={o.id} className={"ps-chip" + (o.enabled === false ? " off" : "") + (sel === o.id ? " on" : "")} onClick={() => setSel(o.id)} title={o.enabled === false ? "Switched off" : "Click to edit"}>{o.type.replace(/_/g, " ")}</button>)}</span>
    </div>);
}

function PhotoSaveDialog({ askPath, api, bp, onClose, toast, photo }: { askPath: Ctx["askPath"]; api: Api; bp: Blueprint; onClose: () => void; toast: Ctx["toast"]; photo: NonNullable<ProjectState["photo"]> }) {
  const stem = photo.name.replace(/\.[^.]+$/, "");
  const [name, setName] = useState(stem + " edited");
  const [fmt, setFmt] = useState(() => { try { return localStorage.getItem("evp.photoFmt") ?? "jpg"; } catch { return "jpg"; } });
  const [quality, setQuality] = useState(95);
  const [dir, setDirRaw] = useState(() => { try { return localStorage.getItem("evp.photoDir") ?? ""; } catch { return ""; } });
  const setDir = (d: string) => { setDirRaw(d); try { localStorage.setItem("evp.photoDir", d); } catch { /* ignore */ } };
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [bfolder, setBfolder] = useState("");
  const [batch, setBatch] = useState<BatchState | null>(null);
  const bRunning = batch?.state === "running";
  useEffect(() => {
    if (!batch || batch.state !== "running") return;
    const h = setTimeout(() => { api.photoBatchStatus(batch.id).then(setBatch).catch(() => {}); }, 700);
    return () => clearTimeout(h);
  }, [batch, api]);
  const pickBatch = async () => { const p = await askPath("Choose the folder with the photos to edit", "any"); if (p) setBfolder(p); };
  const runBatch = async () => {
    try { setBatch(await api.photoBatch(bp, { folder: bfolder, format: fmt, quality, ...(dir ? { out_dir: dir } : {}) })); }
    catch (e: any) { toast(e instanceof ApiError ? e.message : String(e), "err"); }
  };
  const browse = async () => { const p = await askPath("Choose the folder to save the photo in", "any"); if (p) setDir(p); };
  const save = async () => {
    setBusy(true); setDone(null);
    try { try { localStorage.setItem("evp.photoFmt", fmt); } catch { /* ignore */ } const r = await api.photoExport(bp, { filename: name, format: fmt, quality, ...(dir ? { out_dir: dir } : {}) }); setDone(r.output); toast("Photo saved: " + r.output); }
    catch (e: any) { toast(e instanceof ApiError ? e.message : String(e), "err"); }
    setBusy(false);
  };
  return (
    <div className="modal-bg" onClick={() => !busy && !bRunning && onClose()}>
      <div className="modal" onClick={e => e.stopPropagation()} role="dialog" aria-label="Save photo">
        <h3>Save photo</h3>
        <div className="grid2">
          <label className="field"><span className="fl">file name</span><input value={name} onChange={e => setName(e.target.value)} aria-label="Photo file name" /></label>
          <label className="field"><span className="fl">format</span><select value={fmt} onChange={e => setFmt(e.target.value)} aria-label="Photo format"><option value="jpg">JPG (small, for sharing)</option><option value="png">PNG (lossless)</option><option value="webp">WebP (small, modern)</option></select></label>
          {fmt !== "png" && <label className="field"><span className="fl">quality {quality}</span><input type="range" min={60} max={100} value={quality} onChange={e => setQuality(+e.target.value)} aria-label="Photo quality" /></label>}
          <div className="field exportdir" style={{ gridColumn: "1 / -1" }}><span className="fl">save to</span>
            <div className="slider-row">
              <input readOnly value={dir || "The project's exports folder"} aria-label="Photo folder" onClick={browse} />
              <Btn icon="folder" label="Choose folder…" onClick={browse} disabled={busy} />
              {dir && <Btn label="Project folder" onClick={() => setDir("")} disabled={busy} />}
            </div>
            <span className="muted small">Saved at full size ({photo.width} × {photo.height}). The original photo is never changed and an existing file is never overwritten: the new one is saved as “name (2)”.</span></div>
        </div>
        <div className="batchbox">
          <h4>Apply this look to a whole folder</h4>
          <div className="slider-row">
            <input readOnly value={bfolder || "Choose a folder of photos…"} aria-label="Batch folder" onClick={pickBatch} />
            <Btn icon="folder" label="Choose folder…" onClick={pickBatch} disabled={bRunning} />
            <Btn icon="bolt" label="Edit all" onClick={runBatch} disabled={!bfolder || bRunning} title="Applies the effects you set up now to every photo in the folder, using the format and quality above" />
          </div>
          <span className="muted small">{dir ? "Edited copies go to the folder chosen above." : "Edited copies go to a new “edited” folder inside the photos' folder."} Originals are never changed.</span>
          {batch && <div role="status" aria-label="Batch progress">
            <progress value={batch.done + batch.failed.length} max={batch.total} />
            <div className="small">{batch.state === "running" ? `Editing ${batch.done + batch.failed.length + 1} of ${batch.total}: ${batch.current}` : batch.state === "cancelled" ? "Stopped" : `Finished: ${batch.done} of ${batch.total} saved`}{batch.failed.length ? `, ${batch.failed.length} could not be read` : ""}
              {batch.state !== "running" && batch.done > 0 && <> in <code>{batch.out_dir}</code></>}</div>
            {batch.failed.map(f => <div key={f.file} className="small err-text">{f.file}: {f.error}</div>)}
            {bRunning && <Btn label="Stop" onClick={() => api.photoBatchCancel(batch.id).then(setBatch).catch(() => {})} />}
          </div>}
        </div>
        {done && <p className="ok-line" role="status"><Icon n="check" /> Saved: <code>{done}</code></p>}
        <div className="btn-row"><span className="spacer" /><Btn label={done || batch ? "Close" : "Cancel"} onClick={onClose} disabled={busy || bRunning} /><Btn kind="primary" icon="export" label={busy ? "Saving…" : "Save photo"} onClick={save} disabled={busy || !name.trim()} /></div>
      </div>
    </div>);
}

function JobBar({ job, api, onUpdate, compact }: { job: JobState; api: Api; onUpdate: (j: JobState) => void; compact?: boolean }) {
  const act = async (a: "pause" | "resume" | "cancel" | "retry") => { try { onUpdate(await api.jobAction(job.id, a)); } catch { /* shown via state */ } };
  const live = ACTIVE.includes(job.state);
  const w = job.state === "queued" ? job.waiting_for : null;
  const kindName = (k: string) => (k === "proxy" ? "preview" : "export");
  const stopEarlier = async () => { if (!w) return; try { await api.jobAction(w.id, "cancel"); } catch { /* the next poll shows what happened */ } };
  return (
    <div className={`jobbar ${job.state}`}>
      <span>{job.kind === "proxy" ? "Preview" : "Export"}: {w ? "waiting" : job.state}</span>
      {w ? <>
        <span className="muted" role="status" aria-label="Waiting for the earlier render">Waiting for the earlier {kindName(w.kind)} render{w.state === "paused" ? " (paused)" : ""}: {w.current && w.current !== "queued" ? w.current + " · " : ""}{Math.round(w.progress * 100)}%{w.eta_seconds ? ` · about ${fmtEta(w.eta_seconds)} left` : ""}</span>
        <Btn label="Stop the earlier render" onClick={stopEarlier} title="Cancels the render that is in front of this one, so this one starts now" /></>
      : <><progress value={job.progress} max={1} aria-label="progress" /><span>{Math.round(job.progress * 100)}%</span>{live && <span>ETA {fmtEta(job.eta_seconds)}</span>}</>}
      {live && job.current.startsWith("AI matting") && <span className="muted">{job.current}</span>}
      {live && job.state === "running" && <Btn label="Pause" onClick={() => act("pause")} />}{job.state === "paused" && <Btn label="Resume" onClick={() => act("resume")} />}
      {live && <Btn label="Cancel" kind="danger" onClick={() => act("cancel")} />}{(job.state === "failed" || job.state === "cancelled") && <Btn label="Retry" onClick={() => act("retry")} />}
      {job.error && <span className="err-text" title={job.error}>{job.error.length > 110 ? job.error.slice(0, 110) + "…" : job.error}</span>}
      {job.error && <Btn label="Copy error" onClick={() => { navigator.clipboard?.writeText([job.error, ...job.log.slice(-6)].join("\n")).catch(() => {}); }} title="Copy the full error and the last log lines to send to support" />}
    </div>);
}

function ExportDialog({ askPath, api, bp, edit, onClose, job, setJob, pollJob, toast, projectName, video }: { askPath: Ctx["askPath"]; api: Api; bp: Blueprint; edit: Ctx["edit"]; onClose: () => void; video: ProjectState["video"]; job: JobState | null; setJob: (j: JobState | null) => void; pollJob: (j: JobState, d: (j: JobState) => void) => Promise<void>; toast: Ctx["toast"]; projectName: string }) {
  const o = bp.output ?? {};
  const [name, setName] = useState(projectName);
  const [dir, setDirRaw] = useState(() => { try { return localStorage.getItem("evp.exportDir") ?? ""; } catch { return ""; } });   // "" = the project's own exports folder
  const setDir = (d: string) => { setDirRaw(d); try { localStorage.setItem("evp.exportDir", d); } catch { /* ignore */ } };
  const browse = async () => { const p = await askPath("Choose the export folder", "any"); if (p) setDir(p); };
  const [enc, setEnc] = useState("auto");
  const [sys, setSys] = useState<any>(null);
  const [log, setLog] = useState(false);
  const [exportJob, setExportJob] = useState<JobState | null>(job?.kind === "render" ? job : null);
  useEffect(() => { api.system().then(setSys).catch(() => {}); }, [api]);
  useEffect(() => { if (job?.kind === "render") setExportJob(job); }, [job]);
  const start = async () => {
    try {
      const r = await api.render(bp, "export", { filename: name, encoder: enc, ...(dir ? { out_dir: dir } : {}) });
      await pollJob(r.job!, j => { if (j.state === "done") toast("Export finished: " + j.output); else if (j.state === "failed") toast("Export failed: " + j.error, "err"); });
    } catch (e: any) { toast(e instanceof ApiError ? e.message : String(e), "err"); }
  };
  const running = !!exportJob && ACTIVE.includes(exportJob.state);
  const set = (p: Record<string, any>) => edit(b => m.setOutput(b, p), "out");
  return (
    <div className="modal-bg" onClick={() => !running && onClose()}>
      <div className="modal" onClick={e => e.stopPropagation()} role="dialog" aria-label="Export">
        <h3>Export final video</h3>
        <div className="grid2">
          <label className="field"><span className="fl">file name</span><input value={name} onChange={e => setName(e.target.value)} /></label>
          <div className="field exportdir" style={{ gridColumn: "1 / -1" }}><span className="fl">save to</span>
            <div className="slider-row">
              <input readOnly value={dir || "The project's exports folder"} title={dir || "Inside this project's folder"} aria-label="Export folder" onClick={browse} />
              <Btn icon="folder" label="Choose folder…" onClick={browse} disabled={running} title="Pick where the exported video is saved" />
              {dir && <Btn label="Project folder" onClick={() => setDir("")} disabled={running} title="Back to the project's own exports folder" />}
            </div>
            <span className="muted small">An existing file with the same name is never overwritten: the new one is saved as “name (2)”.</span></div>
          <label className="field"><span className="fl">container</span><select value={o.format ?? "mp4"} onChange={e => set({ format: e.target.value })}><option disabled={["prores", "prores4444", "vp9_alpha"].includes(o.codec ?? "")}>mp4</option><option disabled={o.codec === "vp9_alpha"}>mov</option><option disabled={o.codec !== "vp9_alpha"} value="webm">webm</option></select></label>
          {(o.codec === "prores") && <label className="field"><span className="fl">ProRes profile</span><select value={o.prores_profile ?? "hq"} onChange={e => set({ prores_profile: e.target.value })}><option value="proxy">Proxy</option><option value="lt">LT</option><option value="standard">422</option><option value="hq">422 HQ</option></select></label>}
          <label className="field"><span className="fl">resolution</span><select value={String(o.resolution ?? "source")} onChange={e => set({ resolution: e.target.value })}>{resolutionOptions(video, o.resolution).map(r => <option key={r}>{r}</option>)}</select></label>
          <label className="field"><span className="fl">frame rate</span><select value={String(o.fps ?? "source")} onChange={e => set({ fps: e.target.value === "source" ? "source" : parseFloat(e.target.value) })}>{["source", "24", "25", "30", "50", "60"].map(r => <option key={r}>{r}</option>)}</select></label>
          <label className="field"><span className="fl">codec</span><select value={o.codec ?? "h264"} onChange={e => set(e.target.value === "prores" || e.target.value === "prores4444" ? { codec: e.target.value, format: "mov" } : e.target.value === "vp9_alpha" ? { codec: "vp9_alpha", format: "webm" } : { codec: e.target.value, format: "mp4" })}><option value="h264">H.264</option><option value="h265">H.265 / HEVC</option><option value="prores">ProRes 422 10-bit (.mov, for editing)</option><option value="prores4444">Transparent: ProRes 4444 (.mov, for editors)</option><option value="vp9_alpha">Transparent: WebM VP9 (.webm, for browsers)</option></select></label>
          {(o.codec === "h264" || o.codec === "h265" || o.codec === undefined || o.codec === "vp9_alpha") && <label className="field"><span className="fl">quality CRF (lower = better)</span><input type="number" min={0} max={51} value={o.crf ?? 20} onChange={e => set({ crf: parseInt(e.target.value) || 20 })} /></label>}
          {(o.codec === "h264" || o.codec === "h265" || o.codec === undefined) && <label className="field"><span className="fl">bitrate (optional, e.g. 12M)</span><input value={o.video_bitrate ?? ""} onChange={e => set({ video_bitrate: e.target.value || undefined })} /></label>}
          {(o.codec === "h264" || o.codec === "h265" || o.codec === undefined) && <label className="field"><span className="fl">audio bitrate</span><select value={o.audio_bitrate ?? "192k"} onChange={e => set({ audio_bitrate: e.target.value })}>{["128k", "192k", "256k", "320k"].map(r => <option key={r}>{r}</option>)}</select></label>}
          <label className="field"><span className="fl">encoder</span><select value={enc} onChange={e => setEnc(e.target.value)}><option value="auto">Auto (GPU if it works, else CPU)</option><option value="cpu">CPU only</option></select></label>
        </div>
        {sys && <p className="muted">{sys.cpu_count} CPU threads · hardware encoders: {sys.hardware_encoders_working.length ? sys.hardware_encoders_working.join(", ") : "none detected (CPU encode)"} · AI device: {sys.ai_devices?.[0] ?? "unavailable"}{sys.ai_devices?.[0] === "CPU" ? " (install onnxruntime-gpu / -directml for GPU)" : ""}</p>}
        {exportJob && <JobBar job={exportJob} api={api} onUpdate={j => { setExportJob(j); setJob(j); }} />}
        {exportJob && <><div className="muted">{exportJob.current}{exportJob.hardware_fallback ? " · GPU encoder failed, used CPU" : ""}</div>
          {exportJob.state === "done" && <div className="issue ok"><Icon n="check" size={14} /> Saved to {exportJob.output}{window.evp?.reveal && <Btn icon="folder" label="Show in folder" onClick={() => window.evp!.reveal!(exportJob.output)} />}</div>}
          <Btn label={log ? "Hide log" : "Show render log"} onClick={() => setLog(l => !l)} />{log && <pre className="log">{exportJob.log.join("\n")}</pre>}</>}
        <div className="btn-row end"><Btn label="Close" onClick={onClose} disabled={running} /><Btn icon="export" kind="primary" label="Start export" onClick={start} disabled={running} /></div>
      </div>
    </div>);
}

function AiDeviceBox({ api }: { api: Api }) {
  const [d, setD] = useState<AiDevice | null>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  useEffect(() => { api.aiDevice().then(setD).catch(() => {}); }, [api]);
  const choose = async (v: string) => { setBusy(true); setErr(""); try { setD(await api.setAiDevice(v)); } catch (e: any) { setErr(String(e.message ?? e)); } setBusy(false); };
  const [bench, setBench] = useState<BenchState | null>(null);
  useEffect(() => { api.benchStatus().then(setBench).catch(() => {}); }, [api, d?.choice]);
  useEffect(() => {
    if (bench?.state !== "running") return;
    const h = setTimeout(() => { api.benchStatus().then(setBench).catch(() => {}); }, 800);
    return () => clearTimeout(h);
  }, [bench, api]);
  const runBench = async () => { try { setBench(await api.benchStart()); } catch (e: any) { setErr(String(e.message ?? e)); } };
  if (!d) return null;
  const gpu = d.provider !== "CPU";
  return (
    <div style={{ marginBottom: 14 }}>
      <h3>AI device</h3>
      <p className="muted">Runs the AI cut-out, upscaling and face tools. Currently: <b>{gpu ? d.running_on : "the processor (no graphics card in use)"}</b>.
        {!gpu && " On Windows the graphics card is used through DirectML; if you have one and this still says processor, update the app from GitHub and reinstall its requirements."}</p>
      <select value={d.choice} disabled={busy} onChange={e => choose(e.target.value)} aria-label="AI device" style={{ width: "100%" }}>
        {d.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {d.fell_back && <div className="issue warning">The graphics card ({d.wanted}) could not be used - DirectML refused it - so the processor was used instead. Pick another device in the list, or update the graphics driver.</div>}
      {err && <div className="issue error">{err}</div>}
      <div className="speedtest" aria-label="Speed test">
        <div className="btn-row"><Btn icon="bolt" label={bench?.state === "running" ? "Testing…" : "Test speed"} onClick={runBench} disabled={bench?.state === "running"}
          title="Times the AI upscale and the face AI on this computer (about a minute). The estimates in the editor then use the real numbers." /></div>
        {bench?.state === "running" && <p className="muted small" role="status">Testing: {bench.step || "starting"}… (the first run loads the models)</p>}
        {bench?.state === "failed" && <div className="issue error">The speed test failed: {bench.error}</div>}
        {bench?.state === "done" && bench.result && (() => {
          const r = bench.result, per720 = (1280 * 720 * 0.25 * r.upscale_us_per_px) / 1e6, per1080 = (1920 * 1080 * 0.25 * r.upscale_us_per_px) / 1e6;
          const names: Record<string, string> = { gfpgan: "GFPGAN (natural)", gpen512: "GPEN (strongest detail)", codeformer: "CodeFormer" };
          return (<div className="speedresult">
            <p className="small">Measured on <b>{r.running_on}</b>{r.fell_back ? " (the graphics card could not be used, so the processor ran it)" : ""}{bench.valid === false ? " — this was a different device from the one in use now; run the test again" : ""}.</p>
            <ul className="small">
              <li>AI upscale (Fast, 2x): about <b>{per720.toFixed(1)} s</b> per 720p frame, <b>{per1080.toFixed(1)} s</b> per 1080p frame → a 1-minute 720p video at 24 fps ≈ <b>{Math.max(1, Math.round((per720 * 1440) / 60))} min</b>.</li>
              {r.speedup ? <li>The graphics card is about <b>{r.speedup.toFixed(1)}×</b> faster than the processor for upscaling.</li> : null}
              {Object.entries(r.faces).map(([k, v]) => <li key={k}>Face AI, {names[k] ?? k}: <b>{v ? v.toFixed(2) + " s" : "failed"}</b> per face per frame.</li>)}
            </ul>
            <p className="muted small">{bench.valid === false ? "These numbers are not used for estimates until you test again on the current device." : "The time estimates and warnings in the editor now use these numbers. Models that are not downloaded yet were not tested."}</p>
          </div>);
        })()}
      </div>
    </div>);
}

function AboutBox() {
  const [info, setInfo] = useState<{ version: string; packaged: boolean; logDir: string } | null>(null);
  useEffect(() => { window.evp?.app?.info().then(setInfo).catch(() => {}); }, []);
  return (
    <div style={{ marginBottom: 14 }}>
      <h3>About</h3>
      <p className="muted">EVP Editor {info?.version ?? ""}{info && !info.packaged ? " (development)" : ""}. Updates come from the project's GitHub releases; nothing is downloaded or installed without asking you.</p>
      <div className="btn-row"><Btn label="Check for updates" onClick={() => window.evp?.app?.checkUpdates()} /><Btn icon="folder" label="Open logs folder" onClick={() => window.evp?.app?.openLogs()} /></div>
    </div>);
}

function SettingsDialog({ api, onClose, toast }: { api: Api; onClose: () => void; toast: Ctx["toast"] }) {
  const [cfg, setCfg] = useState<ReportConfig | null>(null);
  const [endpoint, setEndpoint] = useState(""); const [bucket, setBucket] = useState("evp-reports");
  const [keyId, setKeyId] = useState(""); const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState("");
  const [note, setNote] = useState("");
  const load = useCallback(() => api.reportConfig().then(c => { setCfg(c); setEndpoint(e => e || c.endpoint); setBucket(b => c.bucket || b); }).catch(() => {}), [api]);
  useEffect(() => { load(); }, [load]);
  const save = async (extra: Record<string, any> = {}) => {
    setBusy(true);
    try {
      const c = await api.saveReportConfig({ endpoint: endpoint || undefined, bucket: bucket || undefined, access_key_id: keyId || undefined, secret_access_key: secret || undefined, ...extra });
      setCfg(c); setKeyId(""); setSecret(""); setMsg("Saved.");
    } catch (e: any) { setMsg(e instanceof ApiError ? e.message : String(e)); }
    setBusy(false);
  };
  const test = async () => {
    setBusy(true); setMsg("Sending a test report…");
    try { const r = await api.reportTest(); setMsg(r.ok ? "Test report delivered." : `Could not deliver: ${r.error ?? "unknown error"}${r.queued ? " (kept to retry later)" : ""}`); await load(); }
    catch (e: any) { setMsg(String(e)); }
    setBusy(false);
  };
  const send = async () => {
    setBusy(true);
    try { const r = await api.reportSend(note); setMsg(r.ok ? "Report sent. Thank you." : `Could not send: ${r.error}`); if (r.ok) setNote(""); await load(); }
    catch (e: any) { setMsg(String(e)); }
    setBusy(false);
  };
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()} role="dialog" aria-label="Settings">
        <AiDeviceBox api={api} />
        {window.evp?.app && <AboutBox />}
        <h3>Problem reports</h3>
        <p className="muted">When a render fails, the app can upload a small diagnostic file (error, log tail, versions, your blueprint with file names only) to <b>your own</b> Cloudflare R2 bucket. It never contains video, audio or frames, and home-folder names are masked. Your keys are stored only on this computer (owner-only file) and are never sent anywhere except to your R2 endpoint.</p>
        <div className="grid2">
          <label className="field"><span className="fl">R2 endpoint <em>(https://&lt;account&gt;.r2.cloudflarestorage.com)</em></span><input value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="https://…r2.cloudflarestorage.com" /></label>
          <label className="field"><span className="fl">bucket name</span><input value={bucket} onChange={e => setBucket(e.target.value)} /></label>
          <label className="field"><span className="fl">Access Key ID <em>{cfg?.access_key_id_masked ? `(saved ${cfg.access_key_id_masked})` : ""}</em></span><input value={keyId} onChange={e => setKeyId(e.target.value)} autoComplete="off" placeholder={cfg?.access_key_id_masked ? "leave empty to keep" : ""} /></label>
          <label className="field"><span className="fl">Secret Access Key {cfg?.has_secret ? "(saved)" : ""}</span><input type="password" value={secret} onChange={e => setSecret(e.target.value)} autoComplete="new-password" placeholder={cfg?.has_secret ? "leave empty to keep" : ""} /></label>
        </div>
        <label className="check"><input type="checkbox" checked={cfg?.auto_send ?? true} onChange={e => save({ auto_send: e.target.checked })} /> Send a report automatically when a render fails (at most 6 per hour, never the same error twice)</label>
        <div className="btn-row"><Btn label="Save" kind="primary" onClick={() => save()} disabled={busy} /><Btn label="Send test report" onClick={test} disabled={busy || !cfg?.configured} /></div>
        <h3 style={{ marginTop: 16 }}>Report a problem now</h3>
        <textarea rows={3} value={note} onChange={e => setNote(e.target.value)} placeholder="What went wrong? (optional)" style={{ width: "100%" }} />
        <div className="btn-row"><Btn label="Send report" onClick={send} disabled={busy || !cfg?.configured} /></div>
        {msg && <div className="issue">{msg}</div>}
        {cfg && !cfg.configured && <p className="muted">Not configured: reports stay on this computer until you add the endpoint, bucket and keys above.</p>}
        {!!cfg?.pending && <p className="muted">{cfg.pending} report(s) waiting to be delivered (no connection earlier); they are retried automatically.</p>}
        <div className="btn-row end"><Btn label="Close" onClick={onClose} /></div>
      </div>
    </div>);
}

/** 1 effect / 2 effects */
export function plural(n: number, word: string): string { return `${n} ${word}${n === 1 ? "" : "s"}`; }

function Welcome({ api, onOpen, toast, askPath }: { api: Api; onOpen: (p: ProjectState) => void; toast: Ctx["toast"]; askPath: Ctx["askPath"] }) {
  const [recent, setRecent] = useState<{ path: string; name: string; modified?: number; unsaved?: boolean }[]>([]);
  const [defs, setDefs] = useState<{ projects_dir: string } | null>(null);
  const [over, setOver] = useState(false); const [busy, setBusy] = useState(false);
  const [adv, setAdv] = useState(false);
  const [name, setName] = useState("My Project"); const [parent, setParent] = useState(""); const [source, setSource] = useState("");
  useEffect(() => { api.recent().then(setRecent).catch(() => {}); api.defaults().then(setDefs).catch(() => {}); }, [api]);
  const go = async (f: () => Promise<ProjectState>) => { setBusy(true); try { onOpen(await f()); } catch (e: any) { toast(e.message, "err"); } setBusy(false); };
  const withVideo = async () => { const p = await askPath("Choose your video or photo (MP4, MOV, MKV, JPG, PNG, WebP…)", "video"); if (p) go(() => api.quickProject(p)); };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault(); setOver(false);
    const f = e.dataTransfer.files?.[0]; if (!f) return;
    const path = window.evp?.pathFor ? window.evp.pathFor(f) : (f as any).path;
    if (!path) { toast("Drag and drop is not available here: click the box to choose the file", "err"); return; }
    go(() => api.quickProject(path));
  };
  const short = (p: string) => p.length > 58 ? p.slice(0, 22) + " … " + p.slice(-30) : p;
  return (
    <div className="welcome2">
      <div className="dragbar" />
      <div className="hero">
        <span className="mark"><Icon n="film" size={26} /></span>
        <div><h1>EVP Editor</h1><p>AI blueprint video editor: key, replace backgrounds, grade, enhance. Everything stays editable.</p></div>
      </div>
      <div className="cols">
        <section className="wcard start">
          <h3>Start</h3>
          <div className={"drop" + (over ? " over" : "")} role="button" tabIndex={0} aria-label="Choose a video"
            onClick={() => !busy && withVideo()} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") withVideo(); }}
            onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
            <Icon n="export" size={34} />
            <b>{busy ? "Creating your project…" : "Drop a video or a photo here"}</b>
            <span>{busy ? "one moment" : "or click to choose a file"}</span>
            <em>MP4 · MOV · MKV · AVI · WebM · JPG · PNG · WebP</em>
          </div>
          <div className="btn-row">
            <Btn icon="plus" label="Empty project" disabled={busy} onClick={() => go(() => api.quickProject())} title="Start without a video; add one later" />
            <Btn icon="folder" label="Open project…" disabled={busy} onClick={async () => { const p = await askPath("Open a .evproj folder", "any"); if (p) go(() => api.openProject(p)); }} />
            <Btn icon="film" label="Open project file…" disabled={busy} onClick={async () => { const p = await askPath("Open a project file (.evpack)", "any"); if (p) go(() => api.unpackProject(p)); }} title="A single .evpack file made with the Project file button: the video, the pictures and all the effects come back, ready to edit" />
            <span className="spacer" />
            <button className="link" onClick={() => setAdv(a => !a)}>{adv ? "Hide" : "Name and folder…"}</button>
          </div>
          {adv && <div className="adv">
            <label className="field"><span className="fl">project name</span><input value={name} onChange={e => setName(e.target.value)} /></label>
            <label className="field"><span className="fl">save in folder <em>(default: {defs?.projects_dir ?? "…"})</em></span><div className="slider-row"><input value={parent} onChange={e => setParent(e.target.value)} placeholder="Default folder" /><Btn label="Browse" onClick={async () => { const p = await askPath("Choose the projects folder", "any"); if (p) setParent(p); }} /></div></label>
            <label className="field"><span className="fl">video (optional)</span><div className="slider-row"><input value={source} onChange={e => setSource(e.target.value)} placeholder="Choose a video file…" /><Btn label="Browse" onClick={async () => { const p = await askPath("Choose your video (MP4, MOV, MKV, AVI, WebM)", "video"); if (p) setSource(p); }} /></div></label>
            <Btn kind="primary" icon="plus" label="Create project" disabled={!name.trim() || busy}
              onClick={() => go(() => parent.trim() ? api.newProject(parent.trim(), name.trim(), source.trim() || undefined) : api.quickProject(source.trim() || undefined, name.trim()))} />
          </div>}
        </section>
        <section className="wcard recent">
          <h3>Recent projects</h3>
          {recent.length === 0 && <p className="muted">Nothing yet. Your projects will appear here.</p>}
          {recent[0] && <button className="continue" disabled={busy} onClick={() => go(() => api.openProject(recent[0].path))}><Icon n="bolt" size={15} /> Continue where you left off: <b>{recent[0].name}</b></button>}
          <div className="recent-list">{recent.map(r => <button className="item" key={r.path} onClick={() => go(() => api.openProject(r.path))}><Icon n="folder" size={15} /><span><b>{r.name}{r.unsaved && <i className="badge" title="Auto-saved work that was never saved as a version. Opening it restores exactly that state.">auto-saved</i>}</b><em>{r.modified ? new Date(r.modified * 1000).toLocaleString() + " · " : ""}{short(r.path)}</em></span></button>)}</div>
        </section>
      </div>
      <footer className="foot">{defs ? `New projects are saved in ${defs.projects_dir}` : ""}</footer>
    </div>);
}

function PathDialog({ dlg, close }: { dlg: { title: string; kind: string; resolve: (p: string | null) => void } | null; close: () => void }) {
  const [v, setV] = useState("");
  useEffect(() => { setV(""); }, [dlg]);
  if (!dlg) return null;
  const done = (p: string | null) => { dlg.resolve(p); close(); };
  const browse = async () => {
    const b = window.evp;
    const p = dlg.kind === "any" && dlg.title.toLowerCase().includes("folder") ? await b?.pickFolder?.(dlg.title)
      : await b?.pickFile?.({ title: dlg.title, filters: dlg.kind === "video" ? [{ name: "Video or photo", extensions: ["mp4", "mov", "mkv", "avi", "webm", "jpg", "jpeg", "png", "webp", "bmp"] }] : dlg.kind === "image" ? [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }] : undefined });
    if (p) done(p);
  };
  return (
    <div className="modal-bg" onClick={() => done(null)}><div className="modal small" onClick={e => e.stopPropagation()} role="dialog" aria-label={dlg.title}>
      <h3>{dlg.title}</h3>
      <input autoFocus value={v} onChange={e => setV(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && v.trim()) done(v.trim()); }} placeholder="Full path" />
      <div className="btn-row end">{window.evp?.pickFile && <Btn icon="folder" label="Browse…" onClick={browse} />}<Btn label="Cancel" onClick={() => done(null)} /><Btn kind="primary" label="OK" disabled={!v.trim()} onClick={() => done(v.trim())} /></div>
    </div></div>);
}

const Toasts = ({ toasts, onClose }: { toasts: Toast[]; onClose: (id: number) => void }) => <div className="toasts" role="status" aria-live="polite">{toasts.map(t => <div key={t.id} className={`toast ${t.kind}`} onClick={() => onClose(t.id)} title="Click to close">{t.msg}</div>)}</div>;
