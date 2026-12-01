import { describe, it, expect } from "vitest";
import * as m from "./model";

const bp = (): m.Blueprint => ({ blueprint_version: "1.0", assets: [{ id: "dino", type: "video", path: "assets/dino.mp4" }], operations: [
  { id: "k", type: "chroma_key", start: 0, end: 10 },
  { id: "r", type: "background_replacement", start: 0, end: 10, depends_on: ["k"] },
  { id: "o", type: "layer", start: 1, end: 9, parameters: { asset_id: "dino" } },
  { id: "main", type: "color_grading", start: 0, end: 10, parameters: { apply_to: "subject", contrast: 1.2, saturation: 0.8 } }] });

describe("second objects and the grades aimed at them", () => {
  it("a grade aimed at an object is that object's child", () => {
    let b = bp(); expect(m.layerGrades(b, "o")).toEqual([]);
    const r = m.addLayerGrade(b, "o"); b = r.bp;
    expect(r.id).toBe("color_grading_001");
    expect(m.layerGrades(b, "o").map(x => x.id)).toEqual(["color_grading_001"]);
    expect(m.isLayerChild(b, b.operations.find(x => x.id === r.id)!)).toBe(true);
    expect(m.isLayerChild(b, b.operations.find(x => x.id === "main")!)).toBe(false);
    const g = b.operations.find(x => x.id === r.id)!; expect([g.start, g.end]).toEqual([1, 9]);       // it covers the object's own time
  });
  it("'same grade as' is a link; 'copy' is a separate grade with the same settings", () => {
    let b = bp();
    const link = m.addLayerGrade(b, "o", { id: "main", mode: "link" }); b = link.bp;
    expect(b.operations.find(x => x.id === link.id)!.parameters).toEqual({ layer_id: "o", same_as: "main" });
    const copy = m.addLayerGrade(b, "o", { id: "main", mode: "copy" }); b = copy.bp;
    expect(b.operations.find(x => x.id === copy.id)!.parameters).toEqual({ contrast: 1.2, saturation: 0.8, layer_id: "o" });   // not apply_to, not a link
  });
  it("copying a grade that is itself a link follows the link", () => {
    let b = bp(); b = m.addLayerGrade(b, "o", { id: "main", mode: "link" }).bp;                       // color_grading_001 follows main
    const c = m.addLayerGrade(b, "o", { id: "color_grading_001", mode: "copy" });
    expect(c.bp.operations.find(x => x.id === c.id)!.parameters).toMatchObject({ contrast: 1.2, saturation: 0.8, layer_id: "o" });
  });
  it("a linked grade for the background", () => {
    const r = m.addLinkedGrade(bp(), "main", "background");
    expect(r.bp.operations.find(x => x.id === r.id)!.parameters).toEqual({ apply_to: "background", same_as: "main" });
  });
  it("making a linked grade independent keeps its settings and drops the link", () => {
    let b = m.addLayerGrade(bp(), "o", { id: "main", mode: "link" }).bp;
    b = m.setParam(b, "color_grading_001", "amount", 0.5);
    const n = m.unlinkGrade(b, "color_grading_001");
    expect(n.operations.find(x => x.id === "color_grading_001")!.parameters).toEqual({ contrast: 1.2, saturation: 0.8, layer_id: "o", amount: 0.5, apply_to: "subject" });
    expect(m.unlinkGrade(n, "color_grading_001")).toBe(n);                                              // nothing to do twice
  });
  it("deleting an object removes the grades aimed at it and nothing else", () => {
    let b = m.addLayerGrade(bp(), "o").bp; b = m.addLayerGrade(b, "o", { id: "main", mode: "link" }).bp;
    const n = m.deleteLayer(b, "o");
    expect(n.operations.map(x => x.id)).toEqual(["k", "r", "main"]);
    expect(b.operations).toHaveLength(6);                                                               // the original is untouched
  });
  it("menu names say where a grade applies", () => {
    expect(m.gradeName({ id: "a", type: "color_grading", start: 0, parameters: { apply_to: "subject" } })).toBe("Color Grading (main subject)");
    expect(m.gradeName({ id: "a", type: "color_grading", start: 0, label: "Warm", parameters: { apply_to: "background" } })).toBe("Warm (background)");
    expect(m.gradeName({ id: "a", type: "color_grading", start: 0, parameters: {} })).toBe("Color Grading (whole picture)");
  });
});
