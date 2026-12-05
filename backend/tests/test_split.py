"""Split screen: another clip / picture fills one part of the picture, the edited video the rest; same result in the preview and the export."""
import io, subprocess
import numpy as np
import pytest
from PIL import Image
from fastapi.testclient import TestClient
from evp.server import create_app
from evp.media import ffmpeg_bin, probe

H = {"x-evp-token": "tok"}


@pytest.fixture
def sproj(tmp_path):
    d = tmp_path / "in"; d.mkdir()
    v = d / "bar.mp4"                                    # 320x180, blue
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x2020d0:s=320x180:r=25:d=1.5", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12", "-c:a", "aac", "-shortest", str(v)], check=True)
    top = d / "top.png"                                  # 200x100 red, with a white left half to see which part stays when it is cut to fit
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=200x100,drawbox=x=0:y=0:w=60:h=100:color=white:t=fill", "-frames:v", "1", str(top)], check=True)
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    assert c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "S", "source": str(v)}).status_code == 200
    a = c.post("/api/project/asset", headers=H, json={"path": str(top)}).json()["path"]
    return c, a


def bps(asset, split, out="320x360", **kw):        # two 320x180 parts: the 320x180 video fits its part exactly
    return {"blueprint_version": "1.0", "output": {"resolution": out, "fps": "source", **kw}, "assets": [{"id": "top", "type": "image", "path": asset}],
            "split": {"asset_id": "top", **split}, "operations": []}


def frame(c, bp, t=0.5):
    r = c.post("/api/preview/frame", headers=H, json={"blueprint": bp, "t": t}); assert r.status_code == 200, r.text
    return np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"), dtype=int)


def test_the_extra_clip_fills_the_top_and_the_video_the_rest(sproj):
    c, a = sproj
    im = frame(c, bps(a, {"top": 0.5}))
    assert im.shape[:2] == (360, 320)                                    # the full output size
    top, bot = im[:180], im[180:]
    assert (top[:, :, 0] > 200).mean() > 0.95                            # red (or white) everywhere in the top half: the picture fills it
    assert bot[:, :, 2].mean() > 150 and bot[:, :, 0].mean() < 100       # the blue video below


def test_clip_at_bottom_swaps_the_parts(sproj):
    c, a = sproj
    im = frame(c, bps(a, {"top": 0.4, "clip_at": "bottom"}))
    n = 360 - int(round(360 * 0.4 / 2)) * 2                              # height of the video's part: 216
    assert im[:n, :, 2].mean() > 150                                     # blue on top now
    assert (im[n + 4:, :, 0] > 200).mean() > 0.95                        # the picture at the bottom


def test_offset_chooses_which_part_of_the_clip_stays(sproj):
    c, a = sproj
    left = frame(c, bps(a, {"top": 0.5, "offset_x": -1.0, "zoom": 2.0}))[:180]
    right = frame(c, bps(a, {"top": 0.5, "offset_x": 1.0, "zoom": 2.0}))[:180]
    assert (left[:, :, 1] > 200).mean() > 0.2                            # the white (green channel high) left part is kept
    assert (right[:, :, 1] > 200).mean() < 0.02                          # ... and cut away on the other side
    assert (left.mean() - right.mean()) > 20


def test_divider_line_is_drawn_between_the_parts(sproj):
    c, a = sproj
    im = frame(c, bps(a, {"top": 0.5, "line_color": "#00ff00", "line_width": 6}))
    band = im[176:184]
    assert (band[:, :, 1] > 200).any() and (band[:, :, 0] < 60).any()


def test_the_proxy_size_keeps_the_same_layout(sproj):
    c, a = sproj
    r = c.post("/api/preview/frame", headers=H, json={"blueprint": bps(a, {"top": 0.5}), "t": 0.5, "width": 160}); assert r.status_code == 200
    im = np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"), dtype=int)
    assert im.shape[:2] == (180, 160) and (im[:88, :, 0] > 200).mean() > 0.95


def test_export_has_the_full_size_and_the_sound(sproj, tmp_path):
    c, a = sproj
    r = c.post("/api/render", headers=H, json={"blueprint": bps(a, {"top": 0.5}), "preset": "export", "filename": "split", "out_dir": str(tmp_path)}); assert r.status_code == 200, r.text
    import time
    jid = r.json()["job"]["id"]
    for _ in range(300):
        j = c.get(f"/api/jobs/{jid}", headers=H).json()
        if j["state"] in ("done", "failed", "cancelled"): break
        time.sleep(0.2)
    assert j["state"] == "done", j
    info = probe(j["output"])
    assert (info.width, info.height) == (320, 360) and info.has_audio


@pytest.mark.parametrize("split,code", [
    ({"asset_id": "nope"}, "UNKNOWN_ASSET"), ({"top": 0.95}, "INVALID_PARAMETER"), ({"clip_at": "left"}, "INVALID_PARAMETER"),
    ({"line_color": "red"}, "INVALID_PARAMETER"), ({"zoom": 0.5}, "INVALID_PARAMETER")])
def test_bad_split_settings_are_errors(sproj, split, code):
    c, a = sproj
    bp = bps(a, split)
    bp["split"] = {**{"asset_id": "top"}, **split}
    r = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bp}).json()
    assert not r["ok"] and code in {e["code"] for e in r["errors"]}


def test_a_split_screen_cannot_be_exported_with_transparency(sproj):
    c, a = sproj
    bp = bps(a, {"top": 0.5}, format="mov", codec="prores4444")
    bp["operations"] = [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "screen"}}]
    r = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bp}).json()
    assert "SPLIT_WITH_TRANSPARENT" in {e["code"] for e in r["errors"]}


def test_crop_extension_uses_the_shape_of_the_videos_own_part():
    from evp.sequence import _output_aspect
    assert abs(_output_aspect({"output": {"resolution": "1080x1920"}}) - 1080 / 1920) < 1e-6
    assert abs(_output_aspect({"output": {"resolution": "1080x1920"}, "split": {"top": 0.5}}) - 1080 / 960) < 1e-6
