import { describe, expect, it } from "vitest";
import * as m from "./model";

const F = 25;
const bp = (clips?: m.Clip[], ops: m.Op[] = []): m.Blueprint => ({ blueprint_version: "1.0", assets: [], operations: ops, ...(clips ? { clips } : {}) });
const D: m.Durations = { main: 4, of: { blue: 3, yellow: 1 } };
const op = (id: string, start: number, end?: number): m.Op => ({ id, type: "color_grading", start, ...(end !== undefined ? { end } : {}) });

describe("several videos on the Video track", () => {
  it("lays clips of different videos back to back, each clamped to its own file", () => {
    const l = m.layoutClips(bp([{ id: "a", start: 0, end: 1 }, { id: "b", start: 0.4, end: 9, source: "blue" }, { id: "c", start: 0, end: 1, source: "yellow" }]), D, F);
    expect(l.clips.map(c => [c.tStart, c.tEnd])).toEqual([[0, 1], [1, 3.6], [3.6, 4.6]]);     // blue ends at its 3 s
    expect(l.cut).toBe(true);
  });
  it("one clip of another video is not 'the whole project video'", () => {
    expect(m.layoutClips(bp([{ id: "a", start: 0, end: 3, source: "blue" }]), D, F).cut).toBe(true);
    expect(m.isMultiSource(bp([{ id: "a", start: 0, end: 4 }]))).toBe(false);
    expect(m.isMultiSource(bp([{ id: "a", start: 0, end: 4 }, { id: "b", start: 0, end: 1, source: "blue" }]))).toBe(true);
  });
  it("a plain number still works the old way", () => {
    expect(m.layoutClips(bp(), 4, F).duration).toBe(4);
    expect(m.durationOf(4)).toBe(4); expect(m.durationOf(4, "x")).toBe(Infinity); expect(m.durationOf(D, "blue")).toBe(3); expect(m.durationOf(D, "nope")).toBe(Infinity);
  });
  it("drops a new clip at the nearest clip edge and moves later effects", () => {
    const b0 = bp(undefined, [op("early", 0, 1), op("late", 3, 4)]);
    const r = m.insertClip(b0, "blue", 0, 2, 3.5, D, F);                 // dropped near the end of the 4 s video: after it
    const l = m.layoutClips(r.bp, D, F);
    expect(l.clips.map(c => c.source ?? "main")).toEqual(["main", "blue"]);
    expect(l.duration).toBe(6);
    expect(r.bp.operations.find(o => o.id === "late")!.start).toBe(3);   // an effect before the insertion point stays
    const r2 = m.insertClip(b0, "yellow", 0, 1, 0.5, D, F);              // dropped near the start: before the video, everything moves 1 s later
    expect(m.layoutClips(r2.bp, D, F).clips[0].source).toBe("yellow");
    expect(r2.bp.operations.map(o => [o.start, o.end])).toEqual([[1, 2], [4, 5]]);
  });
  it("cutting, trimming and duplicating keep the clip's video", () => {
    const b0 = bp([{ id: "a", start: 0, end: 1 }, { id: "b", start: 0, end: 3, source: "blue" }]);
    const cut = m.cutAt(b0, 2, D, F);
    expect(cut.bp.clips!.map(c => c.source ?? "main")).toEqual(["main", "blue", "blue"]);
    const t = m.trimClip(b0, "b", "end", 99, D, F);
    expect(t.clips![1].end).toBe(3);                                    // not past the end of ITS file
    const dup = m.duplicateClip(b0, "b", D, F);
    expect(dup.bp.clips!.map(c => c.source ?? "main")).toEqual(["main", "blue", "blue"]);
  });
  it("moves a clip to another place in the order", () => {
    const b0 = bp([{ id: "a", start: 0, end: 1 }, { id: "b", start: 0, end: 1, source: "blue" }, { id: "c", start: 0, end: 1, source: "yellow" }]);
    expect(m.moveClipTo(b0, "c", 0, D, F).clips!.map(c => c.id)).toEqual(["c", "a", "b"]);
    expect(m.moveClipTo(b0, "a", 9, D, F).clips!.map(c => c.id)).toEqual(["b", "c", "a"]);
    expect(m.moveClipTo(b0, "a", 0, D, F)).toBe(b0);
  });
  it("deleting the other videos leaves the old single-video project", () => {
    const b0 = bp([{ id: "a", start: 0, end: 4 }, { id: "b", start: 0, end: 1, source: "blue" }]);
    const r = m.deleteClip(b0, "b", D, F);
    expect(m.simplifyClips(r.bp, D, F).clips).toBeUndefined();
  });
});

import { setCrop, isMultiSource, emptyBlueprint } from "./model";
describe("crop of the frame", () => {
  it("adds, changes and removes the crop; nothing set means no crop key", () => {
    let b = setCrop(emptyBlueprint(), { top: 0.1 });
    expect(b.crop).toEqual({ top: 0.1 }); expect(isMultiSource(b)).toBe(true);
    b = setCrop(b, { extend: true, fill: "auto" });
    expect(b.crop).toEqual({ top: 0.1, extend: true, fill: "auto" });
    b = setCrop(b, { top: 0, extend: false });
    expect("crop" in b).toBe(false); expect(isMultiSource(b)).toBe(false);
  });
});

describe("split screen", () => {
  const base = { blueprint_version: "1.0", assets: [], operations: [] } as any;
  it("needs its clip first, then keeps the layout and takes changes", () => {
    expect(m.setSplit(base, { top: 0.4 }).split).toBeUndefined();                       // no clip yet: nothing is set
    const a = m.setSplit(base, { asset_id: "clip" });
    expect(a.split).toEqual({ top: 0.5, asset_id: "clip" });
    const b = m.setSplit(a, { top: 0.35, line_color: "#1e90ff", line_width: 6 });
    expect(b.split).toMatchObject({ asset_id: "clip", top: 0.35, line_width: 6 });
    expect(m.setSplit(b, { asset_id: "other" }).split.top).toBe(0.35);                  // a new clip keeps the layout
  });
  it("can be removed again", () => {
    const a = m.setSplit(base, { asset_id: "clip" });
    expect("split" in m.removeSplit(a)).toBe(false);
  });
});
