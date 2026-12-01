"""Blueprint Execution Engine - planning: ordering, dependency resolution, overlap handling."""
from __future__ import annotations
import heapq
from dataclasses import dataclass, field

from .blueprint import Blueprint, Operation, Report, VideoInfo
from .registry import OPERATIONS


@dataclass
class Plan:
    blueprint: Blueprint
    video: VideoInfo
    steps: list[Operation] = field(default_factory=list)          # execution order (enabled ops only)
    alpha_source: dict[str, str] = field(default_factory=dict)    # replacement id -> keyer id
    consumed_keyers: set[str] = field(default_factory=set)
    look_auto: dict = field(default_factory=dict)                 # studio_look id -> measured settings (filled by the engine)
    measuring: bool = False                                       # engine is measuring the composite: studio looks are skipped
    transparent_key: str | None = None                            # id of the keyer whose matte becomes the output's alpha channel (transparent export)
    look_curves: dict = field(default_factory=dict)               # studio_look id -> [r, g, b] curve points matched to its reference picture (filled by the engine)
    grade_for: dict[str, list] = field(default_factory=dict)       # replacement id -> Color Gradings applied to its subject / background only
    look_for: dict[str, Operation] = field(default_factory=dict)  # replacement id -> the studio_look that integrates the subject into it
    total_frames: int = 0
    edl: list | None = None                                       # [(src_a, src_b)] pieces on the output grid; None = uncut source
    mattes: dict = field(default_factory=dict)                    # op id -> ml.matting.MatteRef (filled by the engine)
    face_controls: dict = field(default_factory=dict)             # op id -> ml.face.ControlRef (filled by the engine)
    upscales: dict = field(default_factory=dict)                  # op id -> ml.upscale.UpscaleRef (filled by the engine)
    restorations: dict = field(default_factory=dict)              # op id -> ml.restore.RestoreRef (filled by the engine)
    light_box: dict = field(default_factory=dict)                 # replacement id -> the placed subject's bounds {x0,x1,y0,y1} as frame fractions (for colour lights; filled by the engine)
    enhance: dict = field(default_factory=dict)                   # color_grading id -> the measured shot for auto_enhance (filled by the engine)
    floor: dict = field(default_factory=dict)                     # replacement id -> {"y": floor line (fraction of the frame height), "cut": subject touches the frame bottom} (filled by the engine)
    masks: dict[str, list] = field(default_factory=dict)          # keyer id -> the garbage / keep masks that correct its matte
    layers_for: dict[str, list] = field(default_factory=dict)     # replacement id -> the second objects (layers) placed in its scene
    grade_for_layer: dict[str, list] = field(default_factory=dict)  # layer id -> the Color Gradings aimed at that second object
    head_layers: dict = field(default_factory=dict)               # layer id -> ml.head.HeadRef: the object baked to follow the head (filled by the engine)
    layer_graded: set = field(default_factory=set)                # Color Gradings aimed at a second object (applied inside the layer, not on the whole picture)

    def restore_ops(self) -> list[Operation]:
        return [o for o in self.steps if o.type == "face_restoration"]

    def upscale_ops(self) -> list[Operation]:
        return [o for o in self.steps if o.type == "ai_upscale"]

    def face_ops(self) -> list[Operation]:
        return [o for o in self.steps if o.type in ("face_tone_correction", "face_relighting", "skin_retouch")]

    def ai_keyers(self) -> list[Operation]:
        return [o for o in self.steps if (o.type == "background_removal" and o.params.get("mode") in ("ai", "screen")) or o.type == "portrait_blur"]    # ops that need a matte file

    @property
    def timeline_duration(self) -> float:
        return self.total_frames / self.blueprint.output.fps

    def describe(self) -> list[dict]:
        return [{"order": i + 1, "id": o.id, "type": o.type, "start": o.start, "end": o.end,
                 "stage": OPERATIONS[o.type].stage,
                 "alpha_source": self.alpha_source.get(o.id), "auto": self.look_auto.get(o.id),
                 "plate": getattr(self.mattes.get(o.id), "plate", None), "hair": getattr(self.mattes.get(o.id), "hair", None)} for i, o in enumerate(self.steps)]


def _overlap(a: Operation, b: Operation) -> bool:
    return a.start_frame < b.end_frame and b.start_frame < a.end_frame


def build_plan(bp: Blueprint, video: VideoInfo, rep: Report) -> Plan | None:
    """Resolve dependencies and ordering. Appends to `rep`; returns None if errors prevent execution."""
    plan = Plan(bp, video, total_frames=round(video.duration * bp.output.fps))
    if bp.clips:
        from . import edl
        plan.edl = [(c.start_frame, c.end_frame) for c in bp.clips]
        plan.total_frames = edl.total_frames(plan.edl)
    ops = [o for o in bp.operations if o.enabled]
    byid = {o.id: o for o in ops}
    index = {o.id: i for i, o in enumerate(bp.operations)}

    # --- bind background replacements to an alpha source
    for r in ops:
        if r.type != "background_replacement":
            continue
        cands: list[Operation] = []
        declared = [byid[d] for d in r.depends_on if d in byid and OPERATIONS[byid[d].type].provides_alpha]
        pool = declared or [k for k in ops if OPERATIONS[k.type].provides_alpha]
        for k in pool:
            if k.start_frame <= r.start_frame and k.end_frame >= r.end_frame:
                cands.append(k)
        if not cands:
            rep.err("MISSING_ALPHA_SOURCE",
                    f"'{r.id}' needs a covering chroma_key/background_removal "
                    f"({r.start:g}-{r.end:g}s) but none is enabled" +
                    (" among its dependencies" if declared else ""), r.id)
            continue
        k = sorted(cands, key=lambda c: (c.end_frame - c.start_frame, index[c.id]))[0]
        plan.alpha_source[r.id] = k.id
        plan.consumed_keyers.add(k.id)
        # implicit dependency so the ordering honours it
        if k.id not in r.depends_on:
            r.depends_on = r.depends_on + [k.id]

    # --- garbage / keep masks: bind to the key(s) they correct
    for mk in (o for o in ops if o.type == "matte_mask"):
        declared = [byid[d] for d in mk.depends_on if d in byid and OPERATIONS[byid[d].type].provides_alpha]
        pool = declared or [k for k in ops if OPERATIONS[k.type].provides_alpha and _overlap(k, mk)]
        if mk.params["shape"] == "polygon" and not mk.params.get("polygon"):
            rep.warn("MASK_EMPTY", f"'{mk.id}': shape is polygon but no points are set; the mask does nothing", mk.id)
        if not pool:
            rep.warn("MASK_NO_KEY", f"'{mk.id}': there is no chroma key / background removal at this time for the mask to correct; it does nothing", mk.id)
            continue
        for k in pool: plan.masks.setdefault(k.id, []).append(mk)

    # --- grades that use another grade's settings (so one grade can drive the main subject and a second object)
    done: set[str] = set()

    def resolve_same_as(cg: Operation, trail: tuple = ()) -> bool:
        if cg.id in done or not cg.params.get("same_as"): return True
        ref = byid.get(cg.params["same_as"])
        if ref is None or ref.type != "color_grading" or ref.id == cg.id or ref.id in trail or len(trail) > 6:
            rep.err("INVALID_SAME_AS", f"'{cg.id}': 'same_as' must be the id of another enabled Color Grading (and not form a loop)", cg.id)
            return False
        if not resolve_same_as(ref, trail + (cg.id,)): return False
        own = {k: cg.params[k] for k in ("amount", "apply_to", "layer_id", "same_as")}
        cg.params = {**ref.params, **own}
        done.add(cg.id)
        return True
    for cg in (o for o in ops if o.type == "color_grading" and o.params.get("same_as")): resolve_same_as(cg)

    # --- cinema bars on a tall video would hide most of the picture: they are skipped there, and said so
    from .cinema import letterbox_skipped
    for cg in (o for o in ops if o.type == "color_grading" and o.params.get("letterbox", "none") != "none"):
        if letterbox_skipped(cg.params["letterbox"], plan.blueprint.output.width, plan.blueprint.output.height):
            rep.warn("LETTERBOX_SKIPPED", f"'{cg.id}': {cg.params['letterbox']}:1 cinema bars would hide most of this tall / square picture, so they are not drawn. Use them on landscape (16:9) video.", cg.id)

    # --- Color Gradings for the SUBJECT only / the BACKGROUND only: applied inside the composite of the background they overlap
    all_ids = {o.id: o for o in bp.operations}
    for cg in (o for o in ops if o.type == "color_grading" and o.params.get("layer_id")):          # grades for ONE second object
        ly = all_ids.get(cg.params["layer_id"])
        if ly is None or ly.type != "layer":
            rep.err("UNKNOWN_LAYER", f"'{cg.id}': layer_id '{cg.params['layer_id']}' is not a Second Object of this project", cg.id)
        elif ly.enabled:
            plan.grade_for_layer.setdefault(ly.id, []).append(cg)
            plan.layer_graded.add(cg.id)
        else:
            plan.layer_graded.add(cg.id)                      # the object is switched off: its grade has nothing to act on
    for cg in (o for o in ops if o.type == "color_grading" and not o.params.get("layer_id") and o.params.get("apply_to", "both") in ("subject", "background")):
        reps = [r for r in ops if r.type == "background_replacement" and _overlap(r, cg)]
        if not reps:
            rep.warn("GRADE_NEEDS_BACKGROUND", f"'{cg.id}': 'apply to {cg.params['apply_to']} only' needs a background replacement (a removed background) to tell the subject from the background; it is applied to the whole picture", cg.id)
            continue
        for r in reps:
            plan.grade_for.setdefault(r.id, []).append(cg)
        if not any(r.start_frame <= cg.start_frame and r.end_frame >= cg.end_frame for r in reps):
            rep.warn("GRADE_RANGE_DIFFERS", f"'{cg.id}': the {cg.params['apply_to']} is only graded where the background replacement runs", cg.id)

    # --- second objects (layers): placed inside the scene of the background replacement they overlap
    for ly in (o for o in ops if o.type == "layer"):
        if ly.params.get("follow_head") and any(n in ly.keyframes for n in ("x", "y", "scale", "rotation")):
            rep.warn("FOLLOW_HEAD_IGNORES_MOTION", f"'{ly.id}' follows the head, so its x / y / scale / rotation keyframes are ignored (opacity keyframes still work).", ly.id)
        reps = [r for r in ops if r.type == "background_replacement" and _overlap(r, ly)]
        if not reps:
            rep.warn("LAYER_NEEDS_BACKGROUND", f"'{ly.id}': a second object is placed in the scene of a background replacement, and none runs at this time, so the object is not shown.", ly.id)
            continue
        for r in reps: plan.layers_for.setdefault(r.id, []).append(ly)
        if not any(r.start_frame <= ly.start_frame and r.end_frame >= ly.end_frame for r in reps):
            rep.warn("LAYER_RANGE_DIFFERS", f"'{ly.id}' is only shown where the background replacement runs", ly.id)

    # --- studio looks: bind to the background replacement they integrate the subject into (if any)
    for lk in (o for o in ops if o.type == "studio_look"):
        reps = [byid[d] for d in lk.depends_on if d in byid and byid[d].type == "background_replacement"] or \
               [r for r in ops if r.type == "background_replacement"]
        reps = [r for r in reps if _overlap(r, lk)]
        if not reps:
            if lk.params.get("camera_match", 0) > 0 or lk.params.get("light_pattern", 0) > 0 or lk.params.get("colour_light", 0) > 0 or any(lk.params.get(k) for k in ("match_softness", "subject_grain", "background_grain", "match_blacks")):
                rep.warn("CAMERA_MATCH_NO_BACKGROUND", f"'{lk.id}': camera match and the light pattern work on the SUBJECT in front of a background, so they need a background_replacement; they do nothing without one (fringe still works)", lk.id)
            rep.warn("STUDIO_NO_BACKGROUND", f"'{lk.id}' has no background_replacement to integrate the subject into; only its global grade (contrast, tint, glow, vignette, clarity, grain) is applied", lk.id)
            continue
        r = sorted(reps, key=lambda c: (not (c.start_frame <= lk.start_frame and c.end_frame >= lk.end_frame), index[c.id]))[0]
        if r.id in plan.look_for:
            rep.err("OVERLAP_CONFLICT", f"Studio looks '{plan.look_for[r.id].id}' and '{lk.id}' both integrate into background '{r.id}'; use one", lk.id)
            continue
        plan.look_for[r.id] = lk
        if (r.start_frame, r.end_frame) != (lk.start_frame, lk.end_frame):
            rep.warn("STUDIO_RANGE_DIFFERS", f"'{lk.id}': subject integration (ambient_match, light_wrap, depth) follows background '{r.id}' ({r.start:g}-{r.end:g}s); "
                     f"the global grade follows the look's own range ({lk.start:g}-{lk.end:g}s)", lk.id)
        if r.id not in lk.depends_on:
            lk.depends_on = lk.depends_on + [r.id]

    # --- transparent export: the keyer's matte becomes the alpha channel instead of being composited on a background
    if bp.output.codec in ("prores4444", "vp9_alpha"):
        free = [k for k in ops if OPERATIONS[k.type].provides_alpha and k.id not in plan.consumed_keyers]
        if any(o.type == "background_replacement" for o in ops):
            rep.err("TRANSPARENT_WITH_BACKGROUND", "A transparent export cannot also replace the background: remove the background_replacement or choose an opaque codec (h264/h265/prores).")
        elif len(free) != 1:
            rep.err("TRANSPARENT_NEEDS_ONE_KEY", f"A transparent export needs exactly one chroma_key or background_removal (found {len(free)}): its matte becomes the alpha channel.")
        else:
            k = free[0]
            if k.start_frame > 0 or k.end_frame < plan.total_frames:
                rep.err("TRANSPARENT_FULL_RANGE", f"'{k.id}' must cover the whole video for a transparent export (it covers {k.start:g}-{k.end:g}s).", k.id)
            else:
                plan.transparent_key = k.id

    # --- overlap conflicts
    repl = [o for o in ops if o.type == "background_replacement"]
    for i, a in enumerate(repl):
        for b in repl[i + 1:]:
            if _overlap(a, b):
                rep.err("OVERLAP_CONFLICT", f"Background replacements '{a.id}' and '{b.id}' overlap in time; only one background can be active", a.id)
    ups = [o for o in ops if o.type == "ai_upscale"]
    for i, a in enumerate(ups):
        for b in ups[i + 1:]:
            if _overlap(a, b):
                rep.err("OVERLAP_CONFLICT", f"AI upscale operations '{a.id}' and '{b.id}' overlap; use one per time range", a.id)
    keyers = [o for o in ops if OPERATIONS[o.type].provides_alpha]
    for i, a in enumerate(keyers):
        for b in keyers[i + 1:]:
            if _overlap(a, b):
                rep.warn("OVERLAP_STACKED", f"Keying operations '{a.id}' and '{b.id}' overlap; they are applied one after another (second keys the result of the first)", a.id)
    def _target(o: Operation) -> str:                              # a grade for the subject, the background or one object does not stack with a grade for another part
        return (f"layer:{o.params.get('layer_id')}" if o.params.get("layer_id") else o.params.get("apply_to", "both")) if o.type == "color_grading" else ""
    for t in ("color_grading", "video_enhancement", "studio_look"):
        same = [o for o in ops if o.type == t]
        for i, a in enumerate(same):
            for b in same[i + 1:]:
                if _overlap(a, b) and _target(a) == _target(b):
                    rep.warn("OVERLAP_STACKED", f"{t} operations '{a.id}' and '{b.id}' overlap; their effects are cumulative", a.id)
    for o in ops:
        if o.type == "background_replacement" and o.params.get("asset_id") and o.params["fit"] == "cover":
            ext = lambda n: [k.value for k in o.keyframes[n]] if n in o.keyframes else [o.params[n]]
            z = min(ext("scale")); off = max(abs(v) for n in ("offset_x", "offset_y") for v in ext(n))
            if z < 1 + 2 * off - 1e-9:
                rep.warn("BG_EDGE_VISIBLE", f"Background '{o.id}': with scale {z:g} and an offset up to {off:g} of the frame, the background image may not cover the frame "
                         f"and the background colour can show at the edges. Use scale >= {1 + 2 * off:g}" + (" (at every keyframe)" if o.keyframes else "") + ".", o.id)
        if o.type == "background_replacement":
            sc, sx, sy = o.params["subject_scale"], o.params["subject_x"], o.params["subject_y"]
            side = sc < 1 or (sc - 1) / 2 < abs(sx) - 1e-9
            bottom = (o.params["subject_anchor"] == "bottom" and (sc < 1 or sy < -(sc - 1) - 1e-9)) or \
                     (o.params["subject_anchor"] == "center" and (sc < 1 or abs(sy) > (sc - 1) / 2 + 1e-9))
            if side or bottom:
                rep.warn("SUBJECT_EDGE_VISIBLE", f"Background '{o.id}': with subject_scale {sc:g}, subject_x {sx:g}, subject_y {sy:g} the footage's own frame edge becomes visible "
                         f"({'left/right' if side else 'bottom'}) where the person touches it (shoulders, torso). Use subject_scale >= {1 + 2 * abs(sx):g} or reframe.", o.id)
        if o.type == "background_removal" and o.params.get("clean_plate_asset_id") and o.params.get("mode") != "screen":
            rep.warn("CLEAN_PLATE_IGNORED", f"'{o.id}': a clean plate is only used by mode 'screen'; it is ignored in mode '{o.params.get('mode')}'", o.id)
        if o.type == "chroma_key" or o.type == "background_removal":
            kc = o.params["key_color"]
            if o.params.get("mode", "chroma") == "chroma" and o.params["spill_suppression"] and _dominant(kc) is None:
                rep.warn("SPILL_UNSUPPORTED_COLOR", f"Spill suppression only supports green/blue-dominant key colours ({kc}); it is skipped", o.id)

    if rep.errors:
        return None

    # --- ordering: Kahn with priority (stage, start, blueprint order); dependencies always win
    indeg = {o.id: 0 for o in ops}
    out_edges: dict[str, list[str]] = {o.id: [] for o in ops}
    for o in ops:
        for d in o.depends_on:
            if d in byid:
                indeg[o.id] += 1
                out_edges[d].append(o.id)
    heap = [(OPERATIONS[o.type].stage, o.start_frame, index[o.id], o.id) for o in ops if indeg[o.id] == 0]
    heapq.heapify(heap)
    while heap:
        _, _, _, oid = heapq.heappop(heap)
        o = byid[oid]
        plan.steps.append(o)
        for n in out_edges[oid]:
            indeg[n] -= 1
            if indeg[n] == 0:
                m = byid[n]
                heapq.heappush(heap, (OPERATIONS[m.type].stage, m.start_frame, index[m.id], m.id))
    if len(plan.steps) != len(ops):
        rep.err("DEPENDENCY_CYCLE", "Operations form a dependency cycle")
        return None
    return plan


def _dominant(hexcol: str) -> str | None:
    r, g, b = (int(hexcol[i:i + 2], 16) for i in (1, 3, 5))
    if g > r * 1.2 and g > b * 1.2: return "green"
    if b > r * 1.2 and b > g * 1.2: return "blue"
    return None
