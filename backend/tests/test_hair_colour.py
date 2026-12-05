"""Hair colour: the mask (crops, guided filter, edge shaping), the recolouring, the cached layer and its use in the render. The AI segmenter and the
face tracker are replaced by simple stand-ins, so these tests need neither the model nor the LiteRT runtime; one real-model check runs where both exist."""
import io
import numpy as np
import pytest
import cv2
from PIL import Image
from conftest import bp
from evp.engine import render_frame
from evp.ml import hair_colour as hair
from evp.ml.hair_colour import guided_filter, shape_mask, square_for, cut, paste_max, recolour, target_lab


def dark_hair_picture(h=120, w=160):
    """a dark, slightly textured 'hair' block on a mid-grey background"""
    rng = np.random.default_rng(1)
    img = np.full((h, w, 3), 140, np.uint8)
    tex = rng.integers(-12, 13, (h, w, 1))
    img[20:100, 30:130] = np.clip(np.array([38, 30, 28]) + tex[20:100, 30:130] * 2, 0, 255).astype(np.uint8)
    mask = np.zeros((h, w), np.float32); mask[20:100, 30:130] = 1.0
    return img, mask


PARAMS = {"color": "#a8321f", "strength": 1.0, "lighten": 0.7, "keep_shine": 0.7, "brightness": 0.0, "only_grey": False, "edge": 0.0}


def test_recolour_changes_only_the_masked_hair_and_gives_it_the_new_colour():
    img, mask = dark_hair_picture()
    out, mean = recolour(img, mask, dict(PARAMS), None)
    assert (out[:15] == img[:15]).all() and (out[:, :20] == img[:, :20]).all()           # nothing outside the mask moves
    px = out[60, 80].astype(int)
    assert px[0] > px[1] + 40 and px[0] > px[2] + 40                                       # red
    assert mean is not None and mean < 40


def test_recolour_keeps_the_texture_of_the_hair():
    img, mask = dark_hair_picture()
    out, _ = recolour(img, mask, dict(PARAMS), None)
    a = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)[25:95, 35:125].astype(float).ravel()
    b = cv2.cvtColor(out, cv2.COLOR_RGB2GRAY)[25:95, 35:125].astype(float).ravel()
    assert np.corrcoef(a, b)[0, 1] > 0.9                                                   # the same strands and shadows: it is a recolour, not a paint-over


def test_lighten_lets_dark_hair_become_light():
    img, mask = dark_hair_picture()
    blonde = dict(PARAMS, color="#e0bd7a", lighten=1.0)
    tint = dict(PARAMS, color="#e0bd7a", lighten=0.0)
    lum = lambda o: float(cv2.cvtColor(o, cv2.COLOR_RGB2GRAY)[25:95, 35:125].mean())
    light, tinted, orig = lum(recolour(img, mask, blonde, None)[0]), lum(recolour(img, mask, tint, None)[0]), lum(img)
    assert light > 150 and tinted < 110 and light > tinted + 50 and orig < 60            # without 'lighten' dark hair only gets a tint


def test_intensity_makes_the_colour_paler_but_keeps_the_lightness():
    img, mask = dark_hair_picture()
    full = recolour(img, mask, dict(PARAMS, color="#e0bd7a", lighten=1.0, intensity=1.0), None)[0]
    pale = recolour(img, mask, dict(PARAMS, color="#e0bd7a", lighten=1.0, intensity=0.3), None)[0]
    grey = recolour(img, mask, dict(PARAMS, color="#e0bd7a", lighten=1.0, intensity=0.0), None)[0]
    lab = lambda o: cv2.cvtColor(o[25:95, 35:125].astype(np.float32) / 255.0, cv2.COLOR_RGB2LAB).reshape(-1, 3).mean(0)
    chroma = lambda o: float(np.hypot(lab(o)[1], lab(o)[2]))
    assert chroma(full) > chroma(pale) * 2.0 and chroma(pale) > chroma(grey)             # less intense: less colour
    assert abs(lab(full)[0] - lab(pale)[0]) < 4 and abs(lab(full)[0] - lab(grey)[0]) < 4   # ... at the same lightness
    assert chroma(grey) < 6                                                                # 0 = no colour at all


def test_brightness_and_strength():
    img, mask = dark_hair_picture()
    lum = lambda o: float(cv2.cvtColor(o, cv2.COLOR_RGB2GRAY)[25:95, 35:125].mean())
    base = lum(recolour(img, mask, dict(PARAMS, lighten=0.0), None)[0])
    assert lum(recolour(img, mask, dict(PARAMS, lighten=0.0, brightness=0.5), None)[0]) > base + 10
    assert lum(recolour(img, mask, dict(PARAMS, lighten=0.0, brightness=-0.5), None)[0]) <= base


def test_only_grey_leaves_dark_hair_alone_and_colours_grey_strands():
    img, mask = dark_hair_picture()
    out, _ = recolour(img, mask, dict(PARAMS, only_grey=True), None)
    assert np.abs(out.astype(int) - img.astype(int)).max() <= 3                            # dark brown hair has nothing grey in it
    grey = img.copy(); grey[20:100, 30:130] = (170, 170, 170)
    out2, _ = recolour(grey, mask, dict(PARAMS, only_grey=True, color="#3a2a20", lighten=1.0), None)
    assert out2[60, 80].astype(int).sum() < 170 * 3 - 150                                  # grey hair is darkened to the new colour


def test_the_hair_brightness_is_steady_over_time():
    img, mask = dark_hair_picture()
    _, m1 = recolour(img, mask, dict(PARAMS), None)
    brighter = np.clip(img.astype(int) + 25, 0, 255).astype(np.uint8)
    _, m2 = recolour(brighter, mask, dict(PARAMS), m1)
    _, m_fresh = recolour(brighter, mask, dict(PARAMS), None)
    assert m1 < m2 < m_fresh                                                               # moves towards the new average slowly: no flicker


def test_guided_filter_snaps_a_soft_mask_to_the_real_edge():
    guide = np.zeros((80, 80), np.float32); guide[:, 40:] = 1.0
    soft = cv2.GaussianBlur(guide, (0, 0), 6)                                              # a blurry mask of that edge
    out = guided_filter(guide, soft, 4, 1e-3)
    assert (out[40, 43] - out[40, 37]) > 1.15 * (soft[40, 43] - soft[40, 37])                # near the edge the blurry mask is pulled back onto the real edge (steeper)
    assert abs(float(guided_filter(np.full((20, 20), 0.5, np.float32), np.full((20, 20), 0.3, np.float32), 3, 1e-3).mean()) - 0.3) < 0.02


def test_shape_mask_grows_and_shrinks():
    m = np.linspace(0, 1, 101, dtype=np.float32)
    base, grow, shrink = shape_mask(m, 0.0), shape_mask(m, 1.0), shape_mask(m, -1.0)
    assert base[0] == 0 and base[-1] == 1 and abs(base[50] - 0.5) < 0.02
    assert grow.sum() > base.sum() > shrink.sum()
    assert (np.diff(base) >= 0).all()


def test_squares_around_a_head_may_leave_the_picture():
    x0, y0, s = square_for((100, 50, 40, 50), 320, 180)
    assert s == int(round(hair.CROP * 50)) and x0 + s // 2 == 120
    assert square_for((100, 50, 40, 50), 320, 180, low=True)[1] > y0 + 50                  # the low square is lower
    img = np.arange(30 * 40 * 3, dtype=np.uint8).reshape(30, 40, 3)
    sq = cut(img, -10, -10, 25)
    assert sq.shape == (25, 25, 3)                                                         # the part outside the picture is filled in from its edge
    dst = np.zeros((20, 30), np.float32); part = np.ones((10, 10), np.float32)
    paste_max(dst, part, 25, 15)
    assert dst.sum() == 5 * 5                                                             # only the 5 x 5 inside is kept
    paste_max(dst, part, -50, -50)


class Trk:                                                   # a stand-in for the face tracker: one face where the test footage has its person
    def __init__(self, *a, **k): pass
    def update(self, bgr):
        t = type("T", (), {})(); t.missed = 0; t.box = np.array([151.0, 45.0, 90.0, 90.0])
        return [(t, 1.0)]


def fake_segmenter(top_fraction=0.4):
    """hair = the top part of every square, whatever the picture is"""
    def seg(sq):
        p = np.zeros((hair.SIZE, hair.SIZE), np.float32); p[:int(hair.SIZE * top_fraction)] = 1.0
        return p
    return seg


def test_the_frame_colourer_makes_a_layer_and_a_mask(media, monkeypatch):
    monkeypatch.setattr(hair, "LOW", 0.0)                                                 # one square only (the stand-in segmenter calls the top of every square hair)
    from evp.ml.frames import decode
    prm = dict(PARAMS, max_faces=3, detection_confidence=0.6)
    hc = hair.HairColourer(320, 180, prm, fake_segmenter(), Trk)
    rgb = next(decode(media["video"], 320, 180, 25, 25, 1, None))
    layer, mask = hc(rgb)
    assert layer.shape == rgb.shape and mask.shape == (180, 320) and mask.dtype == np.uint8
    assert mask.max() == 255 and hc.frames_with_faces == 1
    inside = mask > 200
    assert inside.any() and not inside[150:].any()                                         # the hair is the top of the square, not the bottom of the frame
    assert (layer[mask == 0] == rgb[mask == 0]).all()                                      # where the mask is 0 the layer is the original
    _, m0 = hair.HairColourer(320, 180, dict(prm, strength=0.0), fake_segmenter(), Trk)(rgb)
    assert m0.max() == 0                                                                   # strength 0 = nothing replaced


def test_priming_frames_run_the_tracker_only(media):
    from evp.ml.frames import decode
    hc = hair.HairColourer(320, 180, dict(PARAMS), lambda sq: (_ for _ in ()).throw(AssertionError("the network must not run")), Trk)
    rgb = next(decode(media["video"], 320, 180, 25, 5, 1, None))
    layer, mask = hc(rgb, prime_only=True)
    assert mask.max() == 0 and (layer == rgb).all()


def test_a_head_lost_for_a_moment_keeps_its_hair_for_a_few_frames(media, monkeypatch):
    monkeypatch.setattr(hair, "LOW", 0.0)
    from evp.ml.frames import decode
    class Blink(Trk):
        n = 0
        def update(self, bgr):
            Blink.n += 1
            return [] if Blink.n > 1 else super().update(bgr)
    hc = hair.HairColourer(320, 180, dict(PARAMS, max_faces=3), fake_segmenter(), Blink)
    rgb = next(decode(media["video"], 320, 180, 25, 25, 1, None))
    assert hc(rgb)[1].max() == 255
    assert hc(rgb)[1].max() > 0                                                            # lost for one frame: still coloured
    for _ in range(hair.HOLD + 8): m = hc(rgb)[1]
    assert m.max() == 0                                                                    # lost for good: no hair is coloured any more


def op_blueprint(media, **params):
    return bp(ops=[{"id": "h", "type": "hair_colour", "start": 0, "parameters": {"color": "#a8321f", "lighten": 0.7, "strength": 1.0, **params}}])


def test_the_render_uses_the_cached_layer(prep, media, tmp_path, monkeypatch):
    monkeypatch.setattr(hair, "LOW", 0.0)
    monkeypatch.setattr(hair, "Segmenter", lambda: fake_segmenter())
    monkeypatch.setattr(hair, "FaceTracker", Trk)
    monkeypatch.setattr("evp.ml.models.is_installed", lambda n: True)
    p = prep(op_blueprint(media))
    assert p.plan, [e.message for e in p.report.errors]
    base = prep(bp(ops=[]))
    img = lambda plan: np.asarray(Image.open(io.BytesIO(render_frame(plan, media["video"], 1.0, None, str(tmp_path)))).convert("RGB"), dtype=int)
    a, b = img(p.plan), img(base.plan)
    diff = np.abs(a - b).sum(axis=2)
    assert diff[:60].max() > 60                                                            # the top of the head changed
    assert diff[150:].max() <= 6                                                           # the bottom of the frame did not
    assert list((tmp_path / "hair").glob("hc_*_mask.mkv"))
    assert p.plan.hair_colours["h"].faces_found >= 1


def test_the_layer_is_cached_and_depends_on_the_settings(prep, media, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(hair, "Segmenter", lambda: (calls.append(1), fake_segmenter())[1])
    monkeypatch.setattr(hair, "FaceTracker", Trk)
    monkeypatch.setattr("evp.ml.models.is_installed", lambda n: True)
    for color in ("#a8321f", "#a8321f", "#2b5bff"):
        p = prep(op_blueprint(media, color=color))
        render_frame(p.plan, media["video"], 1.0, None, str(tmp_path))
    assert len(calls) == 2                                                                 # the same settings reuse the cache; a new colour makes a new one


def test_hair_colour_is_listed_and_validated(prep, media, monkeypatch):
    monkeypatch.setattr("evp.ml.models.is_installed", lambda n: False)
    p = prep(op_blueprint(media))
    codes = [w.code for w in p.report.warnings] + [e.code for e in p.report.errors]
    assert "MODEL_DOWNLOAD" in codes or "MODEL_RUNTIME_MISSING" in codes                    # the model is not here: the user is told, not surprised later
    assert not prep(bp(ops=[{"id": "h", "type": "hair_colour", "start": 0, "parameters": {"strength": 2.0}}])).plan                  # out of range
    assert not prep(bp(ops=[{"id": "h", "type": "hair_colour", "start": 0, "parameters": {"color": "not a colour"}}])).plan


@pytest.mark.skipif(not (hair.runtime_available()[0] and __import__("evp.ml.models", fromlist=["x"]).is_installed("hair_seg")), reason="the hair model or the LiteRT runtime is not here")
def test_the_real_segmenter_runs_and_answers_a_probability_map():
    seg = hair.Segmenter()
    sq = np.full((300, 300, 3), (30, 160, 40), np.uint8)
    p = seg(sq)
    assert p.shape == (hair.SIZE, hair.SIZE) and p.dtype == np.float32 and 0.0 <= p.min() and p.max() <= 1.0
    assert p.mean() < 0.5                                                                  # a plain green square is mostly not hair


def test_a_head_at_the_right_side_of_a_wide_frame_is_coloured(monkeypatch):
    """regression: the frame-sized hair map was pasted as if it were a square, which cut away everything right of x = frame height"""
    monkeypatch.setattr(hair, "LOW", 0.0)
    class Right(Trk):
        def update(self, bgr):
            t = type("T", (), {})(); t.missed = 0; t.box = np.array([480.0, 40.0, 60.0, 70.0])
            return [(t, 1.0)]
    rgb = np.full((180, 640, 3), 40, np.uint8)
    layer, mask = hair.HairColourer(640, 180, dict(PARAMS, max_faces=3), fake_segmenter(), Right)(rgb)
    assert mask[:, 400:].max() == 255 and mask[:, :200].max() == 0


def test_hair_not_joined_to_the_top_of_the_head_is_dropped():
    top = np.zeros((100, 100), np.float32); low = np.zeros((100, 100), np.float32)
    top[10:30, 40:60] = 1.0                       # the top of the head
    low[25:80, 40:50] = 1.0                       # long hair hanging from it (joined)
    low[60:80, 80:95] = 1.0                       # a shoulder the model took for hair (not joined)
    out = hair.hanging_hair(top, low, above_y=45)
    assert out[50, 45] > 0.9 and out[20, 50] > 0.9
    assert out[70, 88] == 0
    top2 = np.zeros((100, 100), np.float32); top2[60:80, 80:95] = 1.0                 # hair-like blob only below the face centre line, joined to nothing above it
    assert hair.hanging_hair(top2, low * 0, above_y=45).max() == 0


def test_every_frame_of_every_part_of_a_clip_is_coloured(prep, media, tmp_path, monkeypatch):
    """regression: a part of an export that starts in the middle of a clip seeks into the cached layer. Seeking half a frame early made FFmpeg's rounding drop a frame, so
    the LAST frame of the clip came out without the effect (a one-frame flash of the old hair colour) and the layer ran a frame ahead of the picture"""
    import subprocess
    from evp.compiler import compile_plan, RenderOptions
    monkeypatch.setattr(hair, "Segmenter", lambda: fake_segmenter())
    monkeypatch.setattr(hair, "FaceTracker", Trk)
    monkeypatch.setattr(hair, "LOW", 0.0)
    monkeypatch.setattr("evp.ml.models.is_installed", lambda n: True)
    from evp.media import ffmpeg_bin
    video = str(tmp_path / "gs24.mp4")                                                     # 24 fps: its frame times (41.667 ms) are not whole milliseconds, which is what made the rounding tie
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-i", str(media["video"]), "-vf", "fps=24", "-an", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12", video], check=True)
    media = {**media, "video": video}
    p = prep(op_blueprint(media, color="#ff0000", lighten=0.0, edge=0.0), video)
    assert p.plan, [e.message for e in p.report.errors]
    from evp.engine import ensure_mattes
    ensure_mattes(p.plan, media["video"], str(tmp_path))
    fps = p.plan.blueprint.output.fps
    src = cv2.VideoCapture(str(media["video"])); source = []
    while True:
        ok, im = src.read()
        if not ok: break
        source.append(im)
    total = p.plan.total_frames
    for t0, t1 in ((0.0, total / fps), (0.0, 1.0), (1.0, total / fps), (2.0, total / fps), (0.5, 1.4), (1.5, total / fps)):
        out = str(tmp_path / f"seg_{t0}_{t1}.mp4")
        c = compile_plan(p.plan, media["video"], out, RenderOptions(t_start=t0, t_end=t1, audio=False, crf=14), str(tmp_path))
        r = subprocess.run(list(c.args), capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-300:]
        cap = cv2.VideoCapture(out); frames = []
        while True:
            ok, im = cap.read()
            if not ok: break
            frames.append(im)
        f0 = round(t0 * fps)
        assert len(frames) == round(t1 * fps) - f0, (t0, t1, len(frames))
        for j, im in enumerate(frames):
            changed = int((np.abs(im[:50].astype(int) - source[f0 + j][:50].astype(int)).sum(axis=2) > 90).sum())
            assert changed > 200, f"frame {f0 + j} of the part {t0}-{t1}s has no hair colour ({changed} changed pixels)"


def test_thin_strands_joined_to_the_hair_are_caught_but_the_face_and_the_screen_are_not():
    """a thin strand the model missed (same colour as the hair, joined to it) takes the colour with thin_strands; eyes inside the face box and the screen do not"""
    import cv2
    from evp.ml.hair_colour import grow_thin_strands
    rgb = np.zeros((200, 200, 3), np.uint8); rgb[:] = (30, 160, 60)                    # a green screen
    rgb[20:60, 60:140] = (110, 55, 30)                                                   # the hair the model found
    cv2.line(rgb, (138, 59), (150, 180), (110, 55, 30), 2)                               # a thin strand hanging from it that the model missed
    rgb[80:130, 60:140] = (225, 170, 150)                                                # a face
    rgb[95:100, 75:90] = (40, 25, 20)                                                    # an eye, dark like hair
    hair = np.zeros((200, 200), np.float32); hair[20:60, 60:140] = 1.0
    face = (60, 75, 80, 60)
    assert grow_thin_strands(rgb, hair, 0.0, [face]) is hair                             # off = unchanged
    out = grow_thin_strands(rgb, hair, 0.8, [face])
    assert out[150, 148] > 0.5                                                           # the strand is now hair
    assert out[97, 80] < 0.1                                                             # the eye is not
    assert out[170, 20] < 0.1 and out[150, 170] < 0.1                                    # the screen is not


def test_hair_of_another_head_is_dropped_but_own_hair_stays():
    from evp.ml.hair_colour import drop_other_heads
    hair = np.ones((400, 800), np.float32)
    mine = [np.array([100., 100., 100., 120.])]
    other = [np.array([650., 100., 60., 80.])]
    out = drop_other_heads(hair, mine, other)
    assert out[200, 150] > 0.9                 # own hair
    assert out[200, 700] < 0.1                 # next to the other person
    assert drop_other_heads(hair, mine, [np.array([130., 100., 60., 80.])]).min() == 1.0   # a false 'face' inside own hair zone changes nothing


def test_despeckle_keeps_a_thin_tip_joined_through_soft_pixels():
    from evp.ml.matting import clean_matte
    a = np.zeros((200, 200), np.float32)
    a[20:120, 80:140] = 1.0                    # solid
    a[120:180, 108:110] = 0.3                  # a thin soft strand hanging from it
    out = clean_matte(a, 0.0, True)
    assert out[170, 109] > 0.1


def test_screen_key_strand_boost_lifts_a_thin_faint_strand_but_not_a_wide_edge():
    from evp.ml.screenkey import ScreenKeyer
    from evp.registry import OPERATIONS
    f = np.zeros((240, 240, 3), np.uint8); f[:] = (30, 140, 75)                 # green screen
    f[60:200, 80:160] = (180, 120, 90)                                          # a wide solid subject
    f[200:235, 118:120] = (95, 110, 70)                                         # a thin strand hanging from it, half mixed with the screen
    spec = OPERATIONS["background_removal"]
    def key(hd):
        p = {k: v.default for k, v in spec.params.items()}; p.update(mode="screen", strand_boost=hd, temporal_smooth=0.0)
        return ScreenKeyer(p)(f, need_fg=False)[0]
    a0, a1 = key(0.0), key(1.0)
    assert a1[220, 118:120].max() > a0[220, 118:120].max() + 0.1                  # the strand is lifted
    assert abs(float(a1[130, 120]) - float(a0[130, 120])) < 0.01                 # the solid subject is not changed
