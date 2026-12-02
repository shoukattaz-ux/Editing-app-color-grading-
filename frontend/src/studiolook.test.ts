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

describe("auto studio look", () => {
  const F = 25;
  const key: m.Op = { id: "k", type: "background_removal", start: 0, parameters: { mode: "screen" } };
  const sync = (next: m.Blueprint, prev: m.Blueprint | null, dur = 6) => m.syncAutoLooks(next, prev, spec, dur, dur, F);
  const looks = (b: m.Blueprint) => b.operations.filter(o => o.type === "studio_look");
  const prevOf = (ops: m.Op[]) => bp(ops);

  it("a background over green-screen footage gets its own look, for the time it covers", () => {
    const b = sync(bp([key, bg("b1", 0, 2, "sea")]), null, 1);                      // a 2 s background over 1 s of footage
    const l = looks(b)[0];
    expect([l.start, l.end, l.depends_on]).toEqual([0, 1, ["b1"]]);
    expect(l.label).toBe("Auto look · sunset sea");
    expect(l.parameters ?? {}).toEqual({});                                          // the normal settings
  });
  it("nothing is added without a key (no green screen to light)", () => {
    expect(looks(sync(bp([bg("b1", 0, 2, "sea")]), null))).toHaveLength(0);
  });
  it("adding the key later gives the existing backgrounds their looks", () => {
    const before = bp([bg("b1", 0, 2, "sea")]);
    expect(looks(sync(bp([key, bg("b1", 0, 2, "sea")]), before))).toHaveLength(1);
  });
  it("one look for a background that lies under several clips", () => {
    expect(looks(sync(bp([key, bg("b1", 0, 6, "sea")]), prevOf([key])))).toHaveLength(1);
    expect(looks(sync(bp([key, bg("b1", 0, 6, "sea")]), prevOf([key])))[0].end).toBe(6);
  });
  it("a different background under another clip gets that background's own look (normal settings)", () => {
    const one = sync(bp([key, bg("b1", 0, 3, "sea")]), prevOf([key]));
    one.operations.find(o => o.type === "studio_look")!.parameters = { ambient_match: 0.9 };              // the user tuned the first one
    const two = sync({ ...one, operations: [...one.operations, bg("b2", 3, 6)] }, one);
    const l2 = looks(two).find(l => l.depends_on![0] === "b2")!;
    expect([l2.start, l2.end]).toEqual([3, 6]);
    expect(l2.parameters ?? {}).toEqual({});                                         // not a copy: it is another background
  });
  it("the same background cut in two keeps the same look settings on both parts", () => {
    const one = sync(bp([key, bg("b1", 0, 6, "sea")]), prevOf([key]));
    one.operations.find(o => o.type === "studio_look")!.parameters = { ambient_match: 0.9, light_wrap: 0.4 };
    const cut = { ...one, operations: one.operations.map(o => o.id === "b1" ? { ...o, end: 3 } : o).concat(bg("b1b", 3, 6, "sea")) };
    const synced = sync(cut, one);
    const ls = looks(synced);
    expect(ls).toHaveLength(2);
    expect(ls.map(l => [l.start, l.end]).sort()).toEqual([[0, 3], [3, 6]]);
    expect(ls.every(l => l.parameters?.ambient_match === 0.9 && l.parameters?.light_wrap === 0.4)).toBe(true);
  });
  it("trimming or moving a background moves its look with it", () => {
    const one = sync(bp([key, bg("b1", 0, 4, "sea")]), prevOf([key]));
    const trimmed = { ...one, operations: one.operations.map(o => o.id === "b1" ? { ...o, start: 1, end: 5 } : o) };
    expect(looks(sync(trimmed, one)).map(l => [l.start, l.end])).toEqual([[1, 5]]);
  });
  it("a look you made yourself is never touched", () => {
    const manual: m.Op = { id: "mine", type: "studio_look", start: 0, end: 2, depends_on: ["b1"], label: "My look", parameters: { vignette: 0.5 } };
    const next = bp([key, bg("b1", 0, 4, "sea"), manual]);
    const out = sync(next, prevOf([key, bg("b1", 0, 3, "sea"), manual]));
    expect(looks(out)).toHaveLength(1);
    expect(looks(out)[0]).toEqual(manual);
  });
  it("deleting the background removes its auto look", () => {
    const one = sync(bp([key, bg("b1", 0, 4, "sea"), bg("b2", 4, 6)]), prevOf([key]));
    expect(looks(one)).toHaveLength(2);
    const gone = { ...one, operations: one.operations.filter(o => o.id !== "b2") };
    expect(looks(sync(gone, one)).map(l => l.depends_on![0])).toEqual(["b1"]);
  });
  it("a look you delete or turn off does not come back until the backgrounds change", () => {
    const one = sync(bp([key, bg("b1", 0, 4, "sea")]), prevOf([key]));
    const deleted = { ...one, operations: one.operations.filter(o => o.type !== "studio_look") };
    expect(looks(sync(deleted, one))).toHaveLength(0);                               // nothing about the backgrounds changed
    const off = { ...one, operations: one.operations.map(o => o.type === "studio_look" ? { ...o, enabled: false } : o) };
    expect(looks(sync(off, one)).map(l => l.enabled)).toEqual([false]);
    const moved = { ...deleted, operations: deleted.operations.map(o => o.id === "b1" ? { ...o, end: 3 } : o) };
    expect(looks(sync(moved, one))).toHaveLength(1);                                 // the background changed: the look is made again
  });
  it("a background with no footage above it (starts after the end) gets no look; a turned-off background neither", () => {
    expect(looks(sync(bp([key, bg("b1", 9, 12, "sea")]), null))).toHaveLength(0);
    expect(looks(sync(bp([key, { ...bg("b1", 0, 4, "sea"), enabled: false }]), null))).toHaveLength(0);
  });
  it("nothing changes when nothing about the backgrounds changed", () => {
    const one = sync(bp([key, bg("b1", 0, 4, "sea")]), prevOf([key]));
    const tuned = { ...one, operations: one.operations.map(o => o.type === "studio_look" ? { ...o, parameters: { glow: 1 } } : o) };
    expect(sync(tuned, one)).toBe(tuned);
  });
  it("one look per background, so the engine never sees two for the same background", () => {
    const out = sync(bp([key, bg("b1", 0, 3, "sea"), bg("b2", 3, 6, "sea")]), null);
    expect(looks(out).map(l => m.lookBackground(out, l, 6)).sort()).toEqual(["b1", "b2"]);
  });
});
