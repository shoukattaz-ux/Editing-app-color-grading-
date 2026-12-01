"""Following the head: pose maths, smoothing, the cache, the baked object and the planner's honest warnings."""
import io, math
import numpy as np
import pytest
from PIL import Image
from conftest import bp
from evp.ml import head
from evp.ml.head import Pose, follow_matrix, smooth_track, subject_map


class Trk:                                                   # a stand-in for the face tracker: eyes at a known place that moves right 2 px per frame
    def __init__(self, face=True): self.face = face; self.i = 0
    def update(self, bgr):
        i = self.i; self.i += 1
        if not self.face: return []
        t = type("T", (), {})(); t.missed = 0; t.box = (0, 0, 80, 100)
        x = 100 + 2 * i
        t.lm = [(x - 20, 60), (x + 20, 60)]
        return [(t, 1.0)]


def test_pose_of_reads_the_eyes():
    t = type("T", (), {"lm": [(80, 60), (120, 60)]})()
    p = head.pose_of(t)
    assert (p.cx, p.cy, p.ied, round(p.roll, 6)) == (100, 60, 40, 0)
    t.lm = [(80, 60), (120, 100)]
    assert head.pose_of(t).roll == pytest.approx(45)


def test_follow_matrix_identity_translation_scale_and_roll():
    ref = Pose(100, 100, 40, 0)
    M = follow_matrix((200, 100), 1.0, 0, (100, 50), ref, ref)
    assert np.allclose(M @ [100, 50, 1], [100, 50])                    # unchanged head: the object's centre stays
    M = follow_matrix((200, 100), 1.0, 0, (100, 50), ref, Pose(130, 110, 40, 0))
    assert np.allclose(M @ [100, 50, 1], [130, 60])                    # the head moved by (30, 10): so did the object
    M = follow_matrix((200, 100), 1.0, 0, (100, 50), ref, Pose(100, 100, 80, 0))
    assert np.allclose(M @ [100, 50, 1], [100, 0])                     # twice as big: its offset from the head doubles (50 above -> 100 above)
    assert M[0, 0] == pytest.approx(2)
    M = follow_matrix((200, 100), 1.0, 0, (100, 50), ref, Pose(100, 100, 40, 90))
    assert np.allclose(M @ [100, 50, 1], [150, 100], atol=1e-6)       # head turned 90 deg clockwise: the object that was above is now to the right


def test_smoothing_fills_gaps_and_is_window_independent():
    raw = {f: [100 + 2 * f, 60, 40, 0] for f in range(40)}
    for f in (10, 11, 12): raw[f] = None
    s = smooth_track(raw, range(40), 0)
    assert s[11].cx == pytest.approx(122)                                # a gap is bridged by a straight line
    assert smooth_track({f: None for f in range(5)}, range(5), 1)[2] is None
    jitter = {f: [100 + (3 if f % 2 else -3), 60, 40, 0] for f in range(40)}
    assert abs(smooth_track(jitter, range(40), 3)[20].cx - 100) < 1.0   # jitter is smoothed away


def test_subject_map_is_identity_without_a_place():
    assert subject_map({}, 640, 360) == (1.0, 0.0, 0.0) or subject_map({}, 640, 360)[0] == 1.0


def test_poses_are_cached_and_use_the_tracker_once(media, tmp_path):
    n = []
    def factory():
        n.append(1); return Trk()
    v = media["video"]
    a = head.head_poses(v, 320, 180, 30, range(5, 8), str(tmp_path), 0.0, None, None, None, factory)
    b = head.head_poses(v, 320, 180, 30, range(5, 8), str(tmp_path), 0.0, None, None, None, factory)
    assert len(n) == 1 and a == b                                       # the second call came from the cache
    assert a[7].cx - a[5].cx > 0                                         # the head moves right


def test_planner_warns_that_motion_keyframes_are_ignored(prep, media):
    ops = [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma"}},
           {"id": "r", "type": "background_replacement", "start": 0, "parameters": {"color": "#303030"}, "depends_on": ["k"]},
           {"id": "o", "type": "layer", "start": 0, "depends_on": ["r"], "parameters": {"asset_id": "obj", "key": False, "follow_head": True},
            "keyframes": {"x": [{"time": 0, "value": 0}, {"time": 1, "value": 0.2}]}}]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": str(media["dir"] / "obj.png")}]))
    Image.new("RGBA", (40, 40), (255, 0, 0, 255)).save(media["dir"] / "obj.png")
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": str(media["dir"] / "obj.png")}]))
    assert "FOLLOW_HEAD_IGNORES_MOTION" in [w.code for w in p.report.warnings]


def test_baked_object_moves_with_the_head_and_keeps_its_transparency(prep, media, tmp_path, monkeypatch):
    from evp.engine import render_frame
    monkeypatch.setattr(head, "FaceTracker", lambda *a, **k: Trk())
    png = media["dir"] / "dot.png"
    img = np.zeros((60, 60, 4), np.uint8); img[20:40, 20:40] = (255, 0, 0, 255)   # a red square in the middle, transparent around it
    Image.fromarray(img).save(png)
    ops = [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma"}},
           {"id": "r", "type": "background_replacement", "start": 0, "parameters": {"color": "#303030"}, "depends_on": ["k"]},
           {"id": "o", "type": "layer", "start": 0, "depends_on": ["r"],
            "parameters": {"asset_id": "obj", "key": False, "scale": 0.3, "anchor": "center", "order": "front", "x": -0.25, "y": 0, "follow_head": True, "follow_at": 0.0, "follow_smooth": 0.0}}]
    p = prep(bp(ops=ops, assets=[{"id": "obj", "type": "image", "path": str(png)}]))
    assert p.plan, [e.message for e in p.report.errors]
    n = p.plan.blueprint.output
    head.raw_poses(media["video"], n.width, n.height, n.fps, range(0, 40), str(tmp_path), p.plan.edl, None, None, lambda: Trk())   # one run, so x = 100 + 2 * frame
    def red_x(t):
        im = np.asarray(Image.open(io.BytesIO(render_frame(p.plan, media["video"], t, None, str(tmp_path)))).convert("RGB"), dtype=int)
        m = (im[..., 0] > 180) & (im[..., 1] < 80) & (im[..., 2] < 80)
        assert m.sum() > 30
        return np.where(m)[1].mean()
    x0, x1 = red_x(0.0), red_x(1.0)
    assert x1 - x0 == pytest.approx(2 * 30, abs=6)                      # the tracked head moved 2 px per frame, 30 frames
