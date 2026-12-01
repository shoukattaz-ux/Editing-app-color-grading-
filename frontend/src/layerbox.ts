import { useEffect, useState } from "react";
import type { Api } from "./api";

export interface BoxFrac { x0: number; y0: number; x1: number; y1: number }
export interface LayerGeo { x: number; y: number; scale: number; anchor: "bottom" | "center" }

/** where a second object sits in the frame, as fractions of the frame: the same geometry as the engine (it fits the frame at scale 1, x / y move it, 'bottom' keeps its feet on y) */
export function layerBox(g: LayerGeo, assetAspect: number, frameAspect: number): BoxFrac {
  const wf = g.scale * Math.min(1, assetAspect / frameAspect), hf = g.scale * Math.min(1, frameAspect / assetAspect);
  const cx = 0.5 + g.x;
  const y1 = g.anchor === "bottom" ? 1 + g.y : 0.5 + g.y + hf / 2;
  return { x0: cx - wf / 2, x1: cx + wf / 2, y0: y1 - hf, y1 };
}
/** the fixed point when the object is resized: its bottom centre (anchor bottom) or its centre */
export const pivot = (b: BoxFrac, anchor: string): [number, number] => [(b.x0 + b.x1) / 2, anchor === "bottom" ? b.y1 : (b.y0 + b.y1) / 2];

const cache = new Map<string, number>();
/** the width / height of a picture or video (read once by the browser), null until known */
export function useAssetAspect(api: Api | null, path: string | null, kind: string | null): number | null {
  const [a, setA] = useState<number | null>(path ? cache.get(path) ?? null : null);
  useEffect(() => {
    if (!api || !path) { setA(null); return; }
    const hit = cache.get(path); if (hit) { setA(hit); return; }
    let dead = false;
    const done = (w: number, h: number) => { if (w > 0 && h > 0) { cache.set(path, w / h); if (!dead) setA(w / h); } };
    if (kind === "video") { const v = document.createElement("video"); v.preload = "metadata"; v.onloadedmetadata = () => done(v.videoWidth, v.videoHeight); v.src = api.mediaUrl(path); }
    else { const i = new Image(); i.onload = () => done(i.naturalWidth, i.naturalHeight); i.src = api.mediaUrl(path); }
    return () => { dead = true; };
  }, [api, path, kind]);
  return a;
}
