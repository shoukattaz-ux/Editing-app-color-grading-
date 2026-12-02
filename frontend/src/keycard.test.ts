import { describe, expect, it } from "vitest";
import { simToIntensity, intensityToSim, blendToSoft, softToBlend, sampleHex, pointInPicture, toHex, screenName } from "./keycard";

describe("key card: the two simple sliders", () => {
  it("the engine's defaults are round numbers on the sliders", () => { expect(simToIntensity(0.12)).toBe(20); expect(blendToSoft(0.08)).toBe(16); });
  it("round trips", () => {
    for (const i of [0, 10, 20, 50, 80, 100]) expect(simToIntensity(intensityToSim(i))).toBe(i);
    for (const s of [0, 16, 40, 100]) expect(blendToSoft(softToBlend(s))).toBe(s);
  });
  it("stays inside what the engine accepts", () => {
    expect(intensityToSim(-5)).toBe(0.02); expect(intensityToSim(0)).toBeGreaterThanOrEqual(0.01); expect(intensityToSim(100)).toBeLessThanOrEqual(1);
    expect(softToBlend(100)).toBeLessThanOrEqual(0.5); expect(softToBlend(-3)).toBe(0);
  });
  it("more intensity removes a wider range", () => { expect(intensityToSim(60)).toBeGreaterThan(intensityToSim(20)); });
});

describe("key card: the eyedropper", () => {
  const img = (w: number, h: number, f: (x: number, y: number) => [number, number, number]) => { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = f(x, y); const i = (y * w + x) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; } return d; };
  it("reads the colour under the pointer", () => { expect(sampleHex(img(10, 10, () => [0, 255, 0]), 10, 10, 0.5, 0.5)).toBe("#00ff00"); });
  it("ignores one noisy pixel", () => {
    const d = img(10, 10, () => [10, 200, 30]); const i = (5 * 10 + 5) * 4; d[i] = 255; d[i + 1] = 0; d[i + 2] = 0;
    expect(sampleHex(d, 10, 10, 5 / 9, 5 / 9)).toBe("#0ac81e");
  });
  it("works at the edges of the picture", () => { expect(sampleHex(img(4, 4, (x) => [x * 10, 0, 0]), 4, 4, 0, 0)).toMatch(/^#[0-9a-f]{6}$/); expect(sampleHex(img(4, 4, () => [1, 2, 3]), 4, 4, 1, 1)).toBe("#010203"); });
  it("maps a pointer into the picture and rejects the black bars", () => {
    const rect = { left: 100, top: 20, width: 400, height: 200 };
    expect(pointInPicture(300, 120, rect)).toEqual({ fx: 0.5, fy: 0.5 });
    expect(pointInPicture(50, 120, rect)).toBeNull(); expect(pointInPicture(300, 10, rect)).toBeNull(); expect(pointInPicture(1, 1, { left: 0, top: 0, width: 0, height: 0 })).toBeNull();
  });
  it("names the screen colour", () => { expect(screenName("#00ff00")).toBe("green"); expect(screenName("#1020e0")).toBe("blue"); expect(screenName("#808080")).toBe("#808080"); expect(toHex(300, -4, 15.4)).toBe("#ff000f"); });
});
