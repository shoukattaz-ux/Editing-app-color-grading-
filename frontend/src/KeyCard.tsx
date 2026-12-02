import React from "react";
import type { Op } from "./model";
import * as m from "./model";
import type { Blueprint } from "./model";
import { Btn, Icon } from "./ui";
import { simToIntensity, intensityToSim, blendToSoft, softToBlend, screenName } from "./keycard";

type Edit = (fn: (b: Blueprint) => Blueprint, key?: string) => void;
const DEFAULTS = { similarity: 0.12, blend: 0.08 };

/** One slider row: a plain name, the value, a reset arrow when it is not at its default */
function Row({ label, hint, value, def, onChange, aria }: { label: string; hint: string; value: number; def: number; onChange: (v: number) => void; aria: string }) {
  return (
    <div className="kc-row" title={hint}>
      <div className="kc-head"><span className="fl">{label}</span>
        <input className="kc-num" type="number" min={0} max={100} value={value} aria-label={`${aria} value`} onChange={e => { const n = parseFloat(e.target.value); if (!isNaN(n)) onChange(Math.min(100, Math.max(0, Math.round(n)))); }} />
        <button className="kc-reset" onClick={() => onChange(def)} disabled={value === def} aria-label={`Reset ${aria}`} title={`Back to ${def}`}><Icon n="reset" size={12} /></button></div>
      <input type="range" min={0} max={100} step={1} value={value} onChange={e => onChange(+e.target.value)} aria-label={aria} />
    </div>);
}

/** The simple way to remove a screen: pick the colour on the video, drag Intensity until it is gone, soften the edge. Everything else stays under "All settings". */
export function KeyCard({ op, edit, picking, onPick, onStopPick }: { op: Op; edit: Edit; picking: boolean; onPick: () => void; onStopPick: () => void }) {
  const pr = op.parameters ?? {};
  const isBg = op.type === "background_removal";
  const mode = isBg ? String(pr.mode ?? "chroma") : "chroma";
  const num = (k: string, d: number) => (typeof pr[k] === "number" ? (pr[k] as number) : d);
  const color = typeof pr.key_color === "string" ? pr.key_color : "#00ff00";
  const intensity = simToIntensity(num("similarity", DEFAULTS.similarity)), soft = blendToSoft(num("blend", DEFAULTS.blend));
  const set = (k: string, v: any) => edit(b => m.setParam(b, op.id, k, v), `p:${op.id}:${k}`);
  const setMode = (v: string) => edit(b => m.setParam(b, op.id, "mode", v === "chroma" ? undefined : v), `p:${op.id}:mode`);
  const auto = isBg && mode === "screen" && pr.auto_screen !== false;
  const resetAll = () => edit(b => ["key_color", "similarity", "blend", "spill_suppression", "auto_screen"].reduce((acc, k) => m.setParam(acc, op.id, k, undefined), b), `p:${op.id}:keyreset`);
  const changed = ["key_color", "similarity", "blend", "spill_suppression", "auto_screen"].some(k => pr[k] !== undefined);
  return (
    <section className="keycard" aria-label="Remove the screen">
      <div className="master-head"><h4>Remove the screen</h4>{changed && <button className="linkbtn" onClick={resetAll} title="Put the colour, Intensity, Edge and the green-tint switch back to their starting values">Reset</button>}</div>
      {isBg && <div className="seg kc-mode" role="group" aria-label="Method">
        <button className={mode === "screen" ? "on" : ""} onClick={() => setMode("screen")} aria-pressed={mode === "screen"} title="The professional green / blue screen key: fine hair, uneven lighting, finds the colour by itself">Best</button>
        <button className={mode === "chroma" ? "on" : ""} onClick={() => setMode("chroma")} aria-pressed={mode === "chroma"} title="A simple key of one colour: quick, fewer settings">Simple</button>
        <button className={mode === "ai" ? "on" : ""} onClick={() => setMode("ai")} aria-pressed={mode === "ai"} title="No green screen needed: the AI finds the person">No screen (AI)</button>
      </div>}
      {mode === "ai" ? <p className="muted small">The AI finds the person by itself, so there is no colour to pick. Its settings are under <b>All settings</b>.</p> : <>
        <div className="kc-colour">
          <span className="fl">Screen colour</span>
          <span className="kc-swatch" style={{ background: auto ? "repeating-linear-gradient(45deg,#2a2a2a,#2a2a2a 4px,#3a3a3a 4px,#3a3a3a 8px)" : color }} title={auto ? "Found automatically" : color} aria-label={auto ? "Screen colour: automatic" : `Screen colour ${color}`} />
          <span className="muted small">{auto ? "automatic" : screenName(color)}</span>
          <Btn icon="eyedropper" kind={picking ? "primary" : undefined} label={picking ? "Click the video…" : "Pick colour"} onClick={picking ? onStopPick : onPick}
            title="Click this, then click the green (or blue) screen in the video. The picture switches to the original so you can see the screen." />
        </div>
        {mode === "screen" && <label className="check kc-auto"><input type="checkbox" checked={auto} onChange={e => set("auto_screen", e.target.checked ? undefined : false)} /> Find the colour automatically</label>}
        <Row label="Intensity" aria="Intensity" hint="How wide a range of the screen colour is removed. Raise it until the screen is gone; too high starts to eat the person." value={intensity} def={20} onChange={v => set("similarity", v === 20 ? undefined : intensityToSim(v))} />
        <Row label="Edge softness" aria="Edge softness" hint="How soft the border between the person and the removed screen is. Lower = sharper, higher = softer and more natural." value={soft} def={16} onChange={v => set("blend", v === 16 ? undefined : softToBlend(v))} />
        <label className="check"><input type="checkbox" checked={pr.spill_suppression !== false} onChange={e => set("spill_suppression", e.target.checked ? undefined : false)} /> Remove the green glow on hair and edges</label>
        <p className="muted small">Pick the colour, raise <b>Intensity</b> until the screen is gone, then use <b>Edge softness</b>. Use the <b>View</b> menu under the picture to check the cut-out. More controls are under <b>All settings</b>.</p>
      </>}
    </section>);
}
