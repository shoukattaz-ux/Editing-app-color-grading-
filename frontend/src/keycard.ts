/** The simple key card: one Intensity slider and one Edge slider (0..100) stand for the engine's similarity and blend, and the eyedropper reads a colour off the picture. */

/** Intensity 0..100 <-> similarity (how wide a range of the screen colour is removed). The engine's default 0.12 is 20. */
export const simToIntensity = (s: number) => Math.round(Math.min(100, Math.max(0, ((s - 0.02) / 0.5) * 100)));
export const intensityToSim = (i: number) => +Math.min(1, Math.max(0.01, 0.02 + (Math.min(100, Math.max(0, i)) / 100) * 0.5)).toFixed(4);
/** Edge softness 0..100 <-> blend (the soft transition between removed and kept). The engine's default 0.08 is 16. */
export const blendToSoft = (b: number) => Math.round(Math.min(100, Math.max(0, (b / 0.5) * 100)));
export const softToBlend = (s: number) => +Math.min(0.5, Math.max(0, (Math.min(100, Math.max(0, s)) / 100) * 0.5)).toFixed(4);

export const toHex = (r: number, g: number, b: number) => "#" + [r, g, b].map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");

/** The colour at (fx, fy) (fractions of the picture, 0..1) read from RGBA pixel data: the median of a small square, so one noisy pixel does not decide it. */
export function sampleHex(data: ArrayLike<number>, w: number, h: number, fx: number, fy: number, radius = 2): string {
  const cx = Math.min(w - 1, Math.max(0, Math.round(fx * (w - 1)))), cy = Math.min(h - 1, Math.max(0, Math.round(fy * (h - 1))));
  const ch: number[][] = [[], [], []];
  for (let y = Math.max(0, cy - radius); y <= Math.min(h - 1, cy + radius); y++)
    for (let x = Math.max(0, cx - radius); x <= Math.min(w - 1, cx + radius); x++) { const i = (y * w + x) * 4; for (let k = 0; k < 3; k++) ch[k].push(data[i + k]); }
  const med = (a: number[]) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
  return toHex(med(ch[0]), med(ch[1]), med(ch[2]));
}

/** Where a pointer is on a picture: fractions 0..1 inside the picture's rectangle, or null outside it. `rect` is the picture's box in the same coordinates as x, y. */
export function pointInPicture(x: number, y: number, rect: { left: number; top: number; width: number; height: number }): { fx: number; fy: number } | null {
  if (!rect.width || !rect.height) return null;
  const fx = (x - rect.left) / rect.width, fy = (y - rect.top) / rect.height;
  return fx < 0 || fx > 1 || fy < 0 || fy > 1 ? null : { fx, fy };
}

/** a readable name for a screen colour: green, blue or the hex */
export function screenName(hex: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex); if (!m) return hex;
  const [r, g, b] = [m[1], m[2], m[3]].map(v => parseInt(v, 16));
  if (g > r + 30 && g > b + 30) return "green"; if (b > r + 30 && b > g + 30) return "blue";
  return hex;
}
