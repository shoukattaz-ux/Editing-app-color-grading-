"""Crop of the frame (top/bottom/left/right) with the sides extended in the screen's own colour: done inside the app, the same way for the preview and the export."""
import io, subprocess, time
import numpy as np
import pytest
from PIL import Image
from fastapi.testclient import TestClient
from evp.server import create_app
from evp.media import ffmpeg_bin, probe

H = {"x-evp-token": "tok"}


@pytest.fixture
def cproj(tmp_path):
    d = tmp_path / "in"; d.mkdir()
    v = d / "bar.mp4"                                    # green 320x180 with a red strip along the top (the 'wall' to crop away)
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x2e932a:s=320x180:r=25:d=1.5,drawbox=x=0:y=0:w=320:h=24:color=red:t=fill",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12", "-c:a", "aac", "-shortest", str(v)], check=True)
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    assert c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "C", "source": str(v)}).status_code == 200
    return c, tmp_path


def frame(c, bp, t=0.5):
    r = c.post("/api/preview/frame", headers=H, json={"blueprint": bp, "t": t}); assert r.status_code == 200, r.text
    return np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"), dtype=int)


def bpc(crop, out="source"):
    return {"blueprint_version": "1.0", "output": {"resolution": out, "fps": "source"}, "crop": crop, "operations": []}


def test_cropping_the_top_removes_the_strip_and_the_frame_gets_shorter(cproj):
    c, _ = cproj
    im = frame(c, bpc({"top": 0.15}))
    assert im.shape[:2] == (152, 320)                                                  # 180 - 15 %, made even
    assert (im[:, :, 0] > 200).sum() == 0                                              # no red left


def test_without_a_crop_nothing_changes(cproj):
    c, _ = cproj
    im = frame(c, {"blueprint_version": "1.0", "operations": []})
    assert im.shape[:2] == (180, 320) and (im[:6, :, 0] > 200).all()


def test_the_sides_are_extended_in_the_screens_own_colour_to_the_output_shape(cproj):
    c, _ = cproj
    im = frame(c, bpc({"top": 0.15, "extend": True}, "600x200"))
    h, w = im.shape[:2]
    assert abs(w / h - 3) < 0.05, (w, h)
    left = im[h // 2, 3]; assert abs(left - np.array([46, 147, 42])).max() < 25, left       # green, not black bars


def test_a_chosen_fill_colour(cproj):
    c, _ = cproj
    im = frame(c, bpc({"top": 0.1, "extend": True, "fill": "#ff00ff"}, "600x200"))
    assert im[im.shape[0] // 2, 2, 0] > 200 and im[im.shape[0] // 2, 2, 2] > 200 and im[im.shape[0] // 2, 2, 1] < 60


def test_the_key_removes_the_extended_sides_too(cproj):
    c, _ = cproj
    bp = bpc({"top": 0.15, "extend": True}, "600x200")
    bp["operations"] = [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "screen"}},
                        {"id": "bg", "type": "background_replacement", "start": 0, "depends_on": ["k"], "parameters": {"color": "#ff00ff"}}]
    im = frame(c, bp)
    assert im[3, 3, 0] > 200 and im[3, 3, 2] > 200 and im[im.shape[0] // 2, 3, 1] < 60


@pytest.mark.parametrize("crop", [{"top": -0.1}, {"top": 0.6}, {"top": 0.4, "bottom": 0.4, "left": 0.5}, {"fill": "red"}, "no"])
def test_bad_crops_are_reported(cproj, crop):
    c, _ = cproj
    j = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bpc(crop)}).json()
    assert not j["ok"] and j["errors"], j


def test_export_has_the_cropped_size_and_the_sound(cproj):
    c, tmp = cproj
    r = c.post("/api/render", headers=H, json={"blueprint": bpc({"top": 0.15}), "preset": "export", "filename": "cropped", "out_dir": str(tmp)}).json()
    for _ in range(240):
        j = c.get(f"/api/jobs/{r['job']['id']}", headers=H).json()
        if j["state"] in ("done", "failed", "cancelled"): break
        time.sleep(0.25)
    assert j["state"] == "done", j
    info = probe(tmp / "cropped.mp4")
    assert (info.width, info.height) == (320, 152) and info.has_audio and abs(info.duration - 1.5) < 0.2
