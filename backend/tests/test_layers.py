"""Second objects (layers): a video or picture on a green screen, keyed by the app, placed in the scene behind or in front of the main subject."""
import io
import subprocess
import numpy as np
import pytest
from PIL import Image
from conftest import bp
from evp.engine import render_frame
from evp.media import ffmpeg_bin

KEY = {"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma", "spill_suppression": False}}
BG = {"id": "r", "type": "background_replacement", "start": 0, "parameters": {"color": "#303030"}, "depends_on": ["k"]}
CX, CY = 196, 90                       # the main subject (the skin-toned disc, radius 45) at t = 1 s (see test_lightpattern)


@pytest.fixture(scope="module")
def objects(media):
    """a RED 60x60 square on a pure green screen, as a picture (320x180) and as a short video"""
    d = media["dir"]
    png = d / "red.png"
    img = np.zeros((180, 320, 3), np.uint8); img[:, :] = (0, 255, 0); img[60:120, 130:190] = (255, 0, 0)
    Image.fromarray(img).save(png)
    mp4 = d / "red.mp4"
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-loop", "1", "-i", str(png), "-t", "1", "-r", "30", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12", str(mp4)], check=True)
    return {"png": str(png), "mp4": str(mp4)}


def layer(id="o", asset="obj", **p):
    p.setdefault("order", "front")                           # the main subject (a disc) sits in the middle of the frame: in front, the object is never hidden by it
    return {"id": id, "type": "layer", "start": 0, "depends_on": ["r"], "parameters": {"asset_id": asset, **p}}


def frame(prep, media, objects, ops, t=1.0, kind="png"):
    assets = [{"id": "obj", "type": "image" if kind == "png" else "video", "path": objects[kind]}]
    p = prep(bp(ops=ops, assets=assets))
    assert p.plan, [e.message for e in p.report.errors]
    return np.asarray(Image.open(io.BytesIO(render_frame(p.plan, media["video"], t, None, str(media["dir"])))).convert("RGB"), dtype=float), p


def is_red(px): return px[0] > 180 and px[1] < 90 and px[2] < 90


def find_red(a):
    m = (a[..., 0] > 180) & (a[..., 1] < 90) & (a[..., 2] < 90)
    ys, xs = np.where(m)
    return (xs.min(), xs.max(), ys.min(), ys.max(), int(m.sum())) if len(xs) else None


def test_a_picture_on_a_green_screen_is_keyed_and_placed(prep, media, objects):
    a, p = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center")])
    box = find_red(a)
    assert box is not None, "the object is not in the picture"
    x0, x1, y0, y1, n = box
    assert abs((x0 + x1) / 2 - 160) < 6 and abs((y0 + y1) / 2 - 90) < 6                     # centred
    assert 15 < (x1 - x0) < 40                                                                # half size: the 60 px square of a 320 px picture at scale 0.5 = about 30 px
    assert not ((a[..., 1] > 200) & (a[..., 0] < 80) & (a[..., 2] < 80)).any()                # no green is left anywhere: the screen was removed
    assert all(w.code != "LAYER_NEEDS_BACKGROUND" for w in p.report.warnings)


def test_a_video_on_a_green_screen_works_too(prep, media, objects):
    a, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center")], kind="mp4")
    assert find_red(a) is not None and find_red(a)[4] > 300


def test_x_y_scale_rotation_flip_and_opacity(prep, media, objects):
    base, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center")])
    mid = lambda b: ((b[0] + b[1]) / 2, (b[2] + b[3]) / 2)
    cx, cy = mid(find_red(base))
    moved, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", x=0.25, y=-0.2)])
    mx, my = mid(find_red(moved))
    assert abs((mx - cx) - 0.25 * 320) < 4 and abs((my - cy) - (-0.2 * 180)) < 4
    big, _ = frame(prep, media, objects, [KEY, BG, layer(scale=1.0, anchor="center")])
    assert find_red(big)[4] > 3 * find_red(base)[4]                                           # twice the size = about four times the area
    rot, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", rotation=45)])
    rb = find_red(rot); assert (rb[1] - rb[0]) > 1.25 * (find_red(base)[1] - find_red(base)[0])     # a square turned 45 degrees is wider
    half, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", opacity=0.5, x=-0.3)])    # left of the main subject: over the plain grey background
    px = half[int(cy), int(cx - 0.3 * 320)]
    assert 120 < px[0] < 180 and px[1] < 60                                                   # red mixed with the grey (48) background: about 150


def test_bottom_anchor_puts_the_feet_on_the_floor(prep, media, objects):
    a, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5)])
    # the whole picture is placed with its bottom on the frame's bottom: the red square sits above that
    assert find_red(a)[3] < 180 and find_red(a)[3] > 120


def test_behind_the_subject_and_in_front_of_it(prep, media, objects):
    over = dict(scale=0.5, anchor="center", x=(CX - 160) / 320.0, y=(CY - 90) / 180.0)         # exactly over the main subject
    behind, _ = frame(prep, media, objects, [KEY, BG, layer(order="behind", **over)])
    front, _ = frame(prep, media, objects, [KEY, BG, layer(order="front", **over)])
    assert find_red(behind) is None or find_red(behind)[4] < 100                                # hidden by the subject
    assert find_red(front)[4] > 500                                                              # on top of it


def test_the_object_appears_at_its_own_start(prep, media, objects):
    ly = layer(scale=0.5, anchor="center"); ly["start"] = 2.0
    before, _ = frame(prep, media, objects, [KEY, BG, ly], t=1.0)
    after, _ = frame(prep, media, objects, [KEY, BG, ly], t=2.5)
    assert find_red(before) is None and find_red(after) is not None


def test_key_off_keeps_the_picture_as_it_is(prep, media, objects):
    a, _ = frame(prep, media, objects, [KEY, BG, layer(scale=1.0, anchor="center", key=False)])
    assert a[20, 40, 1] > 200 and a[20, 40, 0] < 80                                            # the green of the picture is still there


def test_a_layer_without_a_background_says_so(prep, media, objects):
    ops = [KEY, {"id": "o", "type": "layer", "start": 0, "parameters": {"asset_id": "obj"}}]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert any(w.code == "LAYER_NEEDS_BACKGROUND" for w in p.report.warnings)


def test_the_asset_must_be_a_picture_or_video(prep, media, objects, tmp_path):
    p = prep(bp(ops=[KEY, BG, layer(asset="lut")], assets=[{"id": "lut", "type": "lut", "path": media["lut"]}]))
    assert any(e.code == "ASSET_TYPE_MISMATCH" for e in p.report.errors)


# ----------------------------------------------------------------------------------------------- grading a second object on its own
def grade(id, **p): return {"id": id, "type": "color_grading", "start": 0, "parameters": p}


def red_px(a, x=-0.3): return a[90, int(160 + x * 320)]


def test_a_grade_aimed_at_the_object_changes_only_the_object(prep, media, objects):
    ly = layer(scale=0.5, anchor="center", x=-0.3)
    plain, _ = frame(prep, media, objects, [KEY, BG, ly])
    graded, p = frame(prep, media, objects, [KEY, BG, ly, grade("g", layer_id="o", saturation=0.0, exposure=0.6)])
    r0, r1 = red_px(plain), red_px(graded)
    assert abs(r1[0] - r1[1]) < 25 and abs(r0[0] - r0[1]) > 100                           # the red square turned (nearly) grey: its saturation was taken out
    assert np.abs(plain[:, 200:] - graded[:, 200:]).max() < 2                               # the main subject and the background are untouched (right half of the frame)
    assert np.abs(plain[:30] - graded[:30]).max() < 2
    assert p.plan.grade_for_layer.get("o")


def test_a_grade_for_the_main_subject_does_not_touch_the_object(prep, media, objects):
    ly = layer(scale=0.5, anchor="center", x=-0.3)
    plain, _ = frame(prep, media, objects, [KEY, BG, ly])
    graded, _ = frame(prep, media, objects, [KEY, BG, ly, grade("g", apply_to="subject", saturation=0.0)])
    assert np.abs(red_px(plain) - red_px(graded)).max() < 3                                  # the object keeps its colour
    assert np.abs(plain[90, 200] - graded[90, 200]).max() > 20                                # the main subject (the disc) lost its colour


def test_the_object_and_the_background_can_have_different_grades(prep, media, objects):
    ly = layer(scale=0.5, anchor="center", x=-0.3)
    a, _ = frame(prep, media, objects, [KEY, BG, ly, grade("go", layer_id="o", exposure=0.5), grade("gb", apply_to="background", exposure=-0.5)])
    plain, _ = frame(prep, media, objects, [KEY, BG, ly])
    assert red_px(a)[0] >= red_px(plain)[0] and a[10, 10].sum() < plain[10, 10].sum() - 20      # the object brighter (or capped), the background darker


def test_same_as_gives_one_grade_to_several_parts(prep, media, objects):
    ly = layer(scale=0.5, anchor="center", x=-0.3)
    ops = [KEY, BG, ly, grade("main", apply_to="subject", saturation=0.0, contrast=1.2), grade("copy", layer_id="o", same_as="main")]
    a, p = frame(prep, media, objects, ops)
    b = [o for o in p.plan.steps if o.id == "copy"][0]
    assert b.params["saturation"] == 0.0 and b.params["contrast"] == 1.2 and b.params["layer_id"] == "o"   # the linked grade has A's settings and keeps its own target
    assert abs(red_px(a)[0] - red_px(a)[1]) < 25                                              # and the object is desaturated like the subject
    # changing the main grade changes the object's grade too (it is linked, not a copy)
    ops2 = [KEY, BG, ly, grade("main", apply_to="subject", saturation=1.0), grade("copy", layer_id="o", same_as="main")]
    c, _ = frame(prep, media, objects, ops2)
    assert abs(red_px(c)[0] - red_px(c)[1]) > 100


def test_a_linked_grade_keeps_its_own_amount(prep, media, objects):
    ops = [KEY, BG, layer(scale=0.5, anchor="center", x=-0.3), grade("main", apply_to="subject", saturation=0.0), grade("copy", layer_id="o", same_as="main", amount=0.5)]
    a, p = frame(prep, media, objects, ops)
    assert [o for o in p.plan.steps if o.id == "copy"][0].params["amount"] == 0.5


@pytest.mark.parametrize("bad", ["nothing", "self", "layer"])
def test_wrong_links_and_targets_are_refused(prep, media, objects, bad):
    ly = layer(scale=0.5)
    cg = {"nothing": grade("c", same_as="nope"), "self": grade("c", same_as="c"), "layer": grade("c", layer_id="r")}[bad]       # 'r' is the background, not a Second Object
    p = prep(bp(ops=[KEY, BG, ly, cg], assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert p.report.errors and p.plan is None


def test_two_grades_pointing_at_each_other_are_refused(prep, media, objects):
    ops = [KEY, BG, layer(scale=0.5), grade("a", same_as="b"), grade("b", same_as="a")]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert any(e.code == "INVALID_SAME_AS" for e in p.report.errors)


def test_a_grade_for_a_switched_off_object_does_nothing(prep, media, objects):
    ly = layer(scale=0.5, anchor="center", x=-0.3); ly["enabled"] = False
    a, p = frame(prep, media, objects, [KEY, BG, ly, grade("g", layer_id="o", exposure=-1.0)])
    plain, _ = frame(prep, media, objects, [KEY, BG])
    assert np.abs(a - plain).max() < 2                                                         # no object, and its grade did not darken the picture


def test_a_whole_export_shows_the_object_from_its_own_start_and_loops_a_video(prep, media, objects, tmp_path):
    from evp.compiler import RenderOptions
    from evp.engine import Job
    ly = layer(scale=0.5, anchor="center", x=-0.3); ly["start"] = 1.0
    p = prep(bp(ops=[KEY, BG, ly], assets=[{"id": "obj", "type": "video", "path": objects["mp4"]}]))      # the object video is 1 s long: it must loop to fill the 2 s it is on screen
    assert p.plan
    out = str(tmp_path / "o.mp4")
    j = Job(p.plan, media["video"], out, RenderOptions(encoder="cpu"), str(tmp_path / "w")); j.run()
    assert j.state == "done", j.error

    def at(t):
        raw = subprocess.run([ffmpeg_bin(), "-v", "error", "-ss", str(t), "-i", out, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"], capture_output=True, check=True).stdout
        return np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=float)
    assert find_red(at(0.5)) is None                                      # before the object's start: not there
    assert find_red(at(1.3)) is not None and find_red(at(2.4)) is not None    # shown, and still shown after the 1 s video would have ended (it loops)


# ----------------------------------------------------------------------------------------------- shadow, scene light and motion
def test_the_object_casts_a_soft_shadow(prep, media, objects):
    plain, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", x=-0.3)])
    shadowed, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", x=-0.3, shadow=0.8, shadow_blur=3, shadow_dx=0.06, shadow_dy=0.06)])
    d = (plain.sum(2) - shadowed.sum(2))
    assert d.max() > 40                                                                       # somewhere the background got darker: the shadow
    ys, xs = np.where(d > 30)
    box = find_red(shadowed)
    assert xs.mean() > (box[0] + box[1]) / 2 and ys.mean() > (box[2] + box[3]) / 2              # it falls to the right and down (dx, dy > 0)
    assert find_red(plain)[4] == find_red(shadowed)[4]                                         # the object itself is not changed by its own shadow


def test_the_scenes_colour_falls_on_the_object(prep, media, objects):
    blue_bg = dict(BG, parameters={"color": "#2040ff"})
    plain, _ = frame(prep, media, objects, [KEY, blue_bg, layer(scale=0.5, anchor="center", x=-0.3, key=False)])
    lit, _ = frame(prep, media, objects, [KEY, blue_bg, layer(scale=0.5, anchor="center", x=-0.3, key=False, ambient_match=1.0)])
    a, b = plain[90, 64], lit[90, 64]                                                          # the middle of the red square (the unkeyed picture sits left of the middle)
    assert a[0] > 200 and b[0] < a[0] - 40                                                     # the red is dimmed by the blue scene's colour


def test_motion_x_y_and_opacity_match_the_static_look_at_every_time(prep, media, objects):
    """the oracle of the animation tests: an animated frame equals a static render with the interpolated values"""
    from evp.keyframes import Keyframe, value_at
    kfs = {"x": [{"time": 0, "value": -0.3}, {"time": 2, "value": 0.2}], "y": [{"time": 0, "value": 0.1}, {"time": 2, "value": -0.1}],
           "opacity": [{"time": 0, "value": 0.3}, {"time": 2, "value": 1.0}]}
    anim_op = layer(scale=0.5, anchor="center"); anim_op["start"] = 0; anim_op["keyframes"] = kfs
    for t in (0.4, 1.0, 1.7):
        interp = {n: value_at([Keyframe(float(k["time"]), float(k["value"]), "linear") for k in v], t) for n, v in kfs.items()}
        a, _ = frame(prep, media, objects, [KEY, BG, anim_op], t=t)
        s, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.5, anchor="center", **interp)], t=t)
        assert np.abs(a - s).max() <= 12, (t, np.abs(a - s).max())              # opacity goes through a 0-255 alpha plane: a couple of levels, never a shape / position error
    base, _ = frame(prep, media, objects, [KEY, BG], t=0.2)
    base2, _ = frame(prep, media, objects, [KEY, BG], t=1.8)
    a0, _ = frame(prep, media, objects, [KEY, BG, anim_op], t=0.2)
    a1, _ = frame(prep, media, objects, [KEY, BG, anim_op], t=1.8)
    cx = lambda f, b0: np.where(np.abs(f - b0).max(2) > 25)[1].mean()                   # where the object is: the pixels that differ from the scene without it
    assert cx(a1, base2) > cx(a0, base) + 60                                              # it really moved to the right between the keyframes


def test_motion_scale_and_rotation_follow_the_keyframes(prep, media, objects):
    op = layer(scale=0.5, anchor="center"); op["start"] = 0
    op["keyframes"] = {"scale": [{"time": 0, "value": 0.3}, {"time": 2, "value": 0.9}], "rotation": [{"time": 0, "value": 0}, {"time": 2, "value": 45}]}
    a0, _ = frame(prep, media, objects, [KEY, BG, op], t=0.1)
    a1, _ = frame(prep, media, objects, [KEY, BG, op], t=1.9)
    assert find_red(a1)[4] > 3 * find_red(a0)[4]                               # it grew
    w0, w1 = find_red(a0), find_red(a1)
    # the same size and angle as a static render at that time
    s1, _ = frame(prep, media, objects, [KEY, BG, layer(scale=0.3 + 0.6 * 1.9 / 2, anchor="center", rotation=45 * 1.9 / 2)], t=1.9)
    assert abs(find_red(s1)[4] - w1[4]) < 0.15 * w1[4]


def test_keyframes_on_an_object_are_accepted_by_the_validator(prep, media, objects):
    op = layer(scale=0.5); op["keyframes"] = {"x": [{"time": 0, "value": 0}, {"time": 1, "value": 0.2}]}
    p = prep(bp(ops=[KEY, BG, op], assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert p.plan and not p.report.errors


def test_grades_for_different_parts_do_not_warn_about_stacking(prep, media, objects):
    ly = layer(scale=0.5)
    ops = [KEY, BG, ly, grade("a", apply_to="subject"), grade("b", apply_to="background"), grade("c", layer_id="o")]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert not [w for w in p.report.warnings if w.code == "OVERLAP_STACKED"]
    ops2 = [KEY, BG, ly, grade("a", apply_to="subject"), grade("b", apply_to="subject")]                  # two grades for the SAME part really do stack
    p2 = prep(bp(ops=ops2, assets=[{"id": "obj", "type": "image", "path": objects["png"]}]))
    assert [w for w in p2.report.warnings if w.code == "OVERLAP_STACKED"]


def test_a_transparent_picture_keeps_its_transparency_when_the_key_is_off(prep, media):
    """a PNG with a transparent surround, placed with 'key' off, must not get an opaque black box"""
    png = media["dir"] / "ring.png"
    img = np.zeros((180, 320, 4), np.uint8); img[60:120, 130:190] = (255, 0, 0, 255)            # a red square, everything else transparent
    Image.fromarray(img).save(png)
    ops = [KEY, BG, layer(asset="obj", key=False, scale=0.6, anchor="center")]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": str(png)}]))
    assert p.plan, [e.message for e in p.report.errors]
    im = np.asarray(Image.open(io.BytesIO(render_frame(p.plan, media["video"], 1.0, None, str(media["dir"])))).convert("RGB"), dtype=float)
    h, w = im.shape[:2]
    assert is_red(im[h // 2, w // 2])                                                           # the square is there
    assert abs(im[h // 2 + int(h * 0.3), w // 2 + int(w * 0.3)] - np.array([48, 48, 48])).max() < 30   # the transparent surround shows the background (#303030), not black
