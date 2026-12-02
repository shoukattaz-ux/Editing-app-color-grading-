import { describe, expect, it } from "vitest";
import * as m from "./model";

const spec = { type: "studio_look", title: "Studio Look", category: "Color", track: "effects", description: "", supported: true, unsupported_reason: "", provides_alpha: false, parameters: {} } as unknown as m.OpSpec;
const bg = (id: string, start: number, end?: number, asset?: string): m.Op => ({ id, type: "background_replacement", start, ...(end !== undefined ? { end } : {}), parameters: asset ? { asset_id: asset } : { color: "#000000" } });
const bp = (ops: m.Op[]): m.Blueprint => ({ blueprint_version: "1.0", assets: [{ id: "sea", type: "video", path: "assets/sunset sea.mp4" }], operations: ops });

describe("a Studio Look for a background", () => {
  it("takes the background's times and is linked to it", () => {
    const r = m.addStudioLookFor(bp([bg("b1", 0, 3, "sea"), bg("b2", 3, 6)]), spec, "b2", 6);
    const look = r.bp.operations.find(o => o.id === r.id)!;
    expect([look.start, look.end, look.depends_on]).toEqual([3, 6, ["b2"]]);
    expect(m.lookBackground(r.bp, look, 6)).toBe("b2");
  });
  it("is named after the background's file", () => {
    const r = m.addStudioLookFor(bp([bg("b1", 0, 3, "sea")]), spec, "b1", 6);
    expect(r.bp.operations.find(o => o.id === r.id)!.label).toBe("Studio look · sunset sea");
  });
  it("a background without an end gives a look without an end", () => {
    const r = m.addStudioLookFor(bp([bg("b1", 1)]), spec, "b1", 6);
    expect(r.bp.operations.find(o => o.id === r.id)!.end).toBeUndefined();
  });
  it("never adds a second look for the same background (the engine would refuse it)", () => {
    const one = m.addStudioLookFor(bp([bg("b1", 0, 3)]), spec, "b1", 6);
    const two = m.addStudioLookFor(one.bp, spec, "b1", 6);
    expect(two.id).toBeUndefined(); expect(two.existing).toBe(one.id); expect(two.bp).toBe(one.bp);
  });
  it("an unlinked look that already covers the background counts as its look", () => {
    const b0 = bp([bg("b1", 0, 3), { id: "look", type: "studio_look", start: 0, end: 3 }]);
    expect(m.addStudioLookFor(b0, spec, "b1", 6).existing).toBe("look");
  });
  it("one look for every background that has none", () => {
    const b0 = bp([bg("b1", 0, 3), bg("b2", 3, 6), bg("b3", 6, 9)]);
    const first = m.addStudioLookFor(b0, spec, "b2", 9);
    const all = m.addStudioLooksForAll(first.bp, spec, 9);
    expect(all.ids.length).toBe(2);
    const looks = all.bp.operations.filter(o => o.type === "studio_look");
    expect(looks.map(l => m.lookBackground(all.bp, l, 9)).sort()).toEqual(["b1", "b2", "b3"]);
  });
});

describe("what a background clip shows", () => {
  it("names the picture, or says it is a solid colour", () => {
    const b = bp([bg("b1", 0, 3, "sea"), bg("b2", 3, 6)]);
    expect(m.backgroundContent(b, b.operations[0])).toBe("sunset sea");
    expect(m.backgroundContent(b, b.operations[1])).toBe("solid colour #000000");
  });
});
