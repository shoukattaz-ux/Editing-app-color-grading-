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
