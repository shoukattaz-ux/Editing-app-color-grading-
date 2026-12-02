"""Several videos on the Video track: the clips are joined into one timeline video (fitted to the first clip, each with its own sound), and every
effect, preview and export works on it exactly as on a single video."""
import io, json, os, subprocess, time
import numpy as np
import pytest
from PIL import Image
from fastapi.testclient import TestClient
from evp.server import create_app
from evp.media import ffmpeg_bin, probe
from evp import sequence

H = {"x-evp-token": "tok"}


def colour_clip(path, colour, size="320x180", fps=30, seconds=2.0, audio=True):
    """a solid-colour video (so each piece is easy to recognise), with a tone or without sound"""
    args = [ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c={colour}:s={size}:r={fps}:d={seconds}"]
    if audio: args += ["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={seconds}"]
    args += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16"] + (["-c:a", "aac", "-shortest"] if audio else []) + [str(path)]
    subprocess.run(args, check=True)
    return str(path)


@pytest.fixture
def seqproj(tmp_path):
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    d = tmp_path / "in"; d.mkdir()
    red = colour_clip(d / "red.mp4", "0xd01010", "320x180", 30, 2.0, True)
    blue = colour_clip(d / "blue.mp4", "0x1020d0", "640x360", 25, 2.0, True)            # another size and frame rate
    yellow = colour_clip(d / "yellow.mp4", "0xe0d020", "320x240", 30, 1.0, False)       # another shape, and no sound
    r = c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "Seq", "source": red}); assert r.status_code == 200, r.text
    ids = {}
    for name, f in (("blue", blue), ("yellow", yellow)):
        a = c.post("/api/project/asset", headers=H, json={"path": f}).json(); ids[name] = a["path"]
    return c, ids, tmp_path


def bp(ids, ops=None, clips=None):
    return {"blueprint_version": "1.0",
            "assets": [{"id": "blue", "type": "video", "path": ids["blue"]}, {"id": "yellow", "type": "video", "path": ids["yellow"]}],
            "clips": clips if clips is not None else [{"id": "a", "start": 0, "end": 1.0}, {"id": "b", "start": 0.5, "end": 1.5, "source": "blue"}, {"id": "c", "start": 0, "source": "yellow"}],
            "operations": ops or []}


def frame(c, b, t, width=None):
    r = c.post("/api/preview/frame", headers=H, json={"blueprint": b, "t": t, **({"width": width} if width else {})}); assert r.status_code == 200, r.text
    return np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"), dtype=int)


def test_is_multi_only_when_a_clip_names_another_video():
    assert not sequence.is_multi({"clips": [{"id": "a", "start": 0, "end": 1}]})          # cuts of the project's own video: the old way, unchanged
    assert not sequence.is_multi({})
    assert sequence.is_multi({"clips": [{"id": "a", "start": 0, "end": 1}, {"id": "b", "start": 0, "source": "x"}]})


def test_validation_gives_the_timeline_length_without_building_anything(seqproj):
    c, ids, tmp = seqproj
    j = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bp(ids)}).json()
    assert j["ok"], j
    assert not list((tmp / "p").rglob("seq_*.mp4"))                                      # validating is cheap: nothing is encoded


def test_each_piece_shows_its_own_video_fitted_to_the_first(seqproj):
    c, ids, _ = seqproj
    b = bp(ids)
    a, bl, y = frame(c, b, 0.5), frame(c, b, 1.5), frame(c, b, 2.5)
    assert a.shape[:2] == (180, 320) and bl.shape[:2] == (180, 320) and y.shape[:2] == (180, 320)      # every piece in the first clip's size
    assert a[90, 160, 0] > 150 and a[90, 160, 2] < 80                                    # red (the project's video)
    assert bl[90, 160, 2] > 150 and bl[90, 160, 0] < 80                                  # blue (fitted: no black bars)
    assert bl[2, 2].sum() > 150 and bl[177, 317].sum() > 150
    assert y[90, 160, 0] > 150 and y[90, 160, 1] > 150 and y[90, 160, 2] < 100           # yellow, cropped to fill the frame
    assert y[2, 160].sum() > 300


def test_export_joins_pieces_with_their_sound(seqproj):
    c, ids, tmp = seqproj
    r = c.post("/api/render", headers=H, json={"blueprint": bp(ids), "preset": "export", "filename": "joined", "out_dir": str(tmp)}).json()
    jid = r["job"]["id"]
    for _ in range(240):
        j = c.get(f"/api/jobs/{jid}", headers=H).json()
        if j["state"] in ("done", "failed", "cancelled"): break
        time.sleep(0.25)
    assert j["state"] == "done", j
    out = tmp / "joined.mp4"
    info = probe(out)
    assert abs(info.duration - 3.0) < 0.1 and info.fps == 30 and (info.width, info.height) == (320, 180) and info.has_audio
    # sound: a tone in the first two pieces, silence in the yellow piece (it has none)
    pcm = subprocess.run([ffmpeg_bin(), "-v", "error", "-i", str(out), "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], capture_output=True).stdout
    s = np.frombuffer(pcm, np.int16).astype(float)
    loud = lambda t0, t1: float(np.sqrt((s[int(t0 * 8000):int(t1 * 8000)] ** 2).mean()))
    assert loud(0.2, 0.8) > 1000 and loud(1.2, 1.8) > 1000 and loud(2.2, 2.8) < 50


def test_one_key_over_the_whole_track_removes_the_screen_of_every_piece(seqproj, tmp_path):
    from evp.samples import make_greenscreen
    c, ids, tmp = seqproj
    g1 = make_greenscreen(tmp / "in" / "g1.mp4", 1.5, size="320x180")
    g2 = make_greenscreen(tmp / "in" / "g2.mp4", 1.5, size="640x360", fps=25)
    for name, f in (("g1", g1), ("g2", g2)):
        c.post("/api/project/asset", headers=H, json={"path": f})
    b = {"blueprint_version": "1.0",
         "assets": [{"id": "g1", "type": "video", "path": "assets/g1.mp4"}, {"id": "g2", "type": "video", "path": "assets/g2.mp4"}],
         "clips": [{"id": "x", "start": 0, "end": 1.0, "source": "g1"}, {"id": "y", "start": 0, "end": 1.0, "source": "g2"}],
         "operations": [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma"}},           # no end: the whole track
                        {"id": "bg", "type": "background_replacement", "start": 0, "depends_on": ["k"], "parameters": {"color": "#ff00ff"}}]}
    for t in (0.5, 1.5):
        im = frame(c, b, t)
        corner = im[5, 5]
        assert corner[0] > 200 and corner[1] < 60 and corner[2] > 200, (t, corner)        # the green is gone in both pieces: the background shows


def test_pieces_are_cached_and_only_a_changed_clip_is_redone(seqproj):
    c, ids, tmp = seqproj
    b = bp(ids)
    frame(c, b, 0.5)
    segs = sorted((tmp / "p").rglob("seg_*.mkv"))
    assert len(segs) == 3
    stamps = {s.name: s.stat().st_mtime_ns for s in segs}
    frame(c, b, 0.6)                                                                      # nothing changed: nothing is encoded again
    assert {s.name: s.stat().st_mtime_ns for s in sorted((tmp / "p").rglob("seg_*.mkv"))} == stamps
    b2 = bp(ids, clips=[{"id": "a", "start": 0, "end": 1.0}, {"id": "b", "start": 0.4, "end": 1.5, "source": "blue"}, {"id": "c", "start": 0, "source": "yellow"}])
    frame(c, b2, 0.5)
    now = {s.name for s in (tmp / "p").rglob("seg_*.mkv")}
    assert len(now - set(stamps)) == 1                                                   # only the trimmed clip got a new piece


@pytest.mark.parametrize("clips,code", [
    ([{"id": "a", "start": 0, "end": 1}, {"id": "b", "start": 0, "source": "nope"}], "UNKNOWN_ASSET"),
    ([{"id": "a", "start": 0, "end": 1}, {"id": "b", "start": 5, "source": "blue"}], "TIME_OUT_OF_RANGE"),
    ([{"id": "a", "start": 0, "end": 1}, {"id": "b", "start": 1.0, "end": 0.5, "source": "blue"}], "INVALID_TIMESTAMP"),
])
def test_bad_clips_are_reported(seqproj, clips, code):
    c, ids, _ = seqproj
    j = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bp(ids, clips=clips)}).json()
    assert not j["ok"] and code in [e["code"] for e in j["errors"]], j


def test_a_picture_cannot_be_a_clip(seqproj, media):
    c, ids, _ = seqproj
    c.post("/api/project/asset", headers=H, json={"path": media["bg"]})
    b = bp(ids, clips=[{"id": "a", "start": 0, "end": 1}, {"id": "b", "start": 0, "source": "pic"}])
    b["assets"].append({"id": "pic", "type": "image", "path": "assets/bg.png"})
    j = c.post("/api/blueprint/validate", headers=H, json={"blueprint": b}).json()
    assert not j["ok"] and "ASSET_TYPE_MISMATCH" in [e["code"] for e in j["errors"]]


def test_the_joined_video_is_served_for_the_original_view(seqproj):
    c, ids, _ = seqproj
    r = c.post("/api/sequence", headers=H, json={"blueprint": bp(ids)}).json()
    assert r["multi"] and abs(r["duration"] - 3.0) < 0.05
    v = c.get("/api/media/sequence", headers=H, params={"key": r["key"]})
    assert v.status_code == 200 and len(v.content) > 1000
    assert c.get("/api/media/sequence", headers=H, params={"key": "../../etc/passwd"}).status_code == 422
    assert c.post("/api/sequence", headers=H, json={"blueprint": {"blueprint_version": "1.0", "operations": []}}).json() == {"multi": False}


def test_one_studio_look_per_background_binds_to_each_and_lights_each_clip(seqproj):
    """two clips, two backgrounds, two linked studio looks (what 'Add a Studio Look for this background' makes): each look integrates the subject into its
    own background, with no conflict, and the planner says which background each look takes its light from"""
    c, ids, _ = seqproj
    b = bp(ids, ops=[{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma"}},
                     {"id": "bg1", "type": "background_replacement", "start": 0, "end": 1.5, "depends_on": ["k"], "parameters": {"color": "#ff8000"}},
                     {"id": "bg2", "type": "background_replacement", "start": 1.5, "end": 3.0, "depends_on": ["k"], "parameters": {"color": "#2040ff"}},
                     {"id": "l1", "type": "studio_look", "start": 0, "end": 1.5, "depends_on": ["bg1"], "parameters": {"ambient_match": 0.8}},
                     {"id": "l2", "type": "studio_look", "start": 1.5, "end": 3.0, "depends_on": ["bg2"], "parameters": {"ambient_match": 0.8}}])
    j = c.post("/api/blueprint/validate", headers=H, json={"blueprint": b}).json()
    assert j["ok"], j["errors"]
    codes = [w["code"] for w in j["warnings"]]
    assert "OVERLAP_CONFLICT" not in codes and "STUDIO_RANGE_DIFFERS" not in codes and "STUDIO_NO_BACKGROUND" not in codes, codes
    assert frame(c, b, 0.5).shape and frame(c, b, 2.5).shape                               # both render
