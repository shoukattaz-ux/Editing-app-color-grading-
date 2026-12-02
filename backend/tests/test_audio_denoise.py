"""Noise Removal on the sound: measured on a synthetic soundtrack (a tone that switches on and off, plus white noise and 50 Hz mains hum),
so 'how much noise went' and 'how much of the wanted sound stayed' are numbers, not impressions."""
import re, subprocess, time
import numpy as np
import pytest
from fastapi.testclient import TestClient
from evp.server import create_app
from evp.media import ffmpeg_bin

H = {"x-evp-token": "tok"}
SR = 48000
NOISY = "0.3*sin(2*PI*300*t)*gt(sin(2*PI*t)\\,0)+0.2*sin(2*PI*50*t)+(random(0)-0.5)*0.12"        # tone in the first half of every second


@pytest.fixture(scope="module")
def noisy(tmp_path_factory):
    d = tmp_path_factory.mktemp("noisy")
    out = d / "talk.mp4"
    subprocess.run([ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=25:d=4",
                    "-f", "lavfi", "-i", f"aevalsrc=exprs='{NOISY}':s={SR}:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k",
                    "-shortest", str(out)], check=True)
    return out


def pcm(path):
    r = subprocess.run([ffmpeg_bin(), "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"], capture_output=True, check=True)
    return np.frombuffer(r.stdout, np.int16).astype(float) / 32768


def rms_db(x): return 20 * np.log10(np.sqrt((x ** 2).mean()) + 1e-9)


def band_db(x, f0, bw=6):
    sp = np.abs(np.fft.rfft(x * np.hanning(len(x)))); fr = np.fft.rfftfreq(len(x), 1 / SR)
    return 20 * np.log10(sp[(fr > f0 - bw) & (fr < f0 + bw)].max() + 1e-9)


QUIET = [(1.6, 1.9), (2.6, 2.9)]                         # noise (and hum) only: the tone is off
TONE = [(1.1, 1.4), (2.1, 2.4)]                          # the tone is on
seg = lambda x, a, b: x[int(a * SR):int(b * SR)]


def render(tmp_path, noisy, params, start=0, end=None):
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    assert c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "N", "source": str(noisy)}).status_code == 200
    op = {"id": "dn", "type": "audio_denoise", "start": start, "parameters": params}
    if end is not None: op["end"] = end
    bp = {"blueprint_version": "1.0", "operations": [op]}
    v = c.post("/api/blueprint/validate", headers=H, json={"blueprint": bp}).json()
    assert v["ok"], v["errors"]
    r = c.post("/api/render", headers=H, json={"blueprint": bp, "preset": "export", "filename": "clean", "out_dir": str(tmp_path)}).json()
    for _ in range(400):
        j = c.get(f"/api/jobs/{r['job']['id']}", headers=H).json()
        if j["state"] in ("done", "failed", "cancelled"): break
        time.sleep(0.2)
    assert j["state"] == "done", j
    return tmp_path / "clean.mp4", c


def test_standard_removes_noise_and_hum_and_keeps_the_wanted_sound(tmp_path, noisy):
    out, _ = render(tmp_path, noisy, {"method": "standard", "strength": 1.0, "remove_hum": "50"})
    a, b = pcm(noisy), pcm(out)
    quiet_before = np.mean([rms_db(seg(a, *w)) for w in QUIET]); quiet_after = np.mean([rms_db(seg(b, *w)) for w in QUIET])
    assert quiet_after < quiet_before - 10, (quiet_before, quiet_after)                     # noise and hum where nobody 'talks': at least 10 dB down
    assert band_db(seg(b, 1.0, 3.0), 50) < band_db(seg(a, 1.0, 3.0), 50) - 15               # the hum: at least 15 dB down
    tone_before = np.mean([band_db(seg(a, *w), 300) for w in TONE]); tone_after = np.mean([band_db(seg(b, *w), 300) for w in TONE])
    assert tone_after > tone_before - 3, (tone_before, tone_after)                          # the wanted sound stays (within 3 dB)


def test_voice_ai_removes_the_noise_between_words(tmp_path, noisy):
    from evp.ml.models import ensure_model, ModelError
    try: ensure_model("rnnoise_sh")
    except (ModelError, OSError) as e: pytest.skip(f"the voice noise model cannot be downloaded here: {e}")
    out, _ = render(tmp_path, noisy, {"method": "voice", "strength": 1.0})
    a, b = pcm(noisy), pcm(out)
    quiet_before = np.mean([rms_db(seg(a, *w)) for w in QUIET]); quiet_after = np.mean([rms_db(seg(b, *w)) for w in QUIET])
    assert quiet_after < quiet_before - 12, (quiet_before, quiet_after)


def test_nothing_on_changes_nothing(tmp_path, noisy):
    out, _ = render(tmp_path, noisy, {"method": "standard", "strength": 0.0, "remove_rumble": False})
    a, b = pcm(noisy), pcm(out)
    n = min(len(a), len(b))
    assert abs(rms_db(a[:n]) - rms_db(b[:n])) < 0.5


def test_only_inside_its_range(tmp_path, noisy):
    out, _ = render(tmp_path, noisy, {"method": "standard", "strength": 1.0, "remove_hum": "50"}, start=2.0, end=4.0)
    a, b = pcm(noisy), pcm(out)
    assert abs(rms_db(seg(b, 1.6, 1.9)) - rms_db(seg(a, 1.6, 1.9))) < 1.5                  # before the effect: as it was
    assert rms_db(seg(b, 2.6, 2.9)) < rms_db(seg(a, 2.6, 2.9)) - 10                         # inside it: cleaned


def test_even_volume_reaches_the_online_standard(tmp_path, noisy):
    out, _ = render(tmp_path, noisy, {"method": "standard", "strength": 0.5, "even_volume": True})
    r = subprocess.run([ffmpeg_bin(), "-hide_banner", "-nostats", "-i", str(out), "-vn", "-af", "ebur128", "-f", "null", "-"], capture_output=True, text=True)
    i = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr)[-1])
    assert abs(i - (-16)) < 2.5, i
    sr = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", str(out)], capture_output=True, text=True).stdout.strip()
    assert sr in ("48000", "44100"), sr                                                     # not left at loudnorm's internal 192 kHz


def test_the_ai_model_download_is_announced(tmp_path, noisy, monkeypatch):
    import evp.ml.models as models
    monkeypatch.setattr(models, "is_installed", lambda n: False)
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "N", "source": str(noisy)})
    v = c.post("/api/blueprint/validate", headers=H, json={"blueprint": {"blueprint_version": "1.0", "operations": [{"id": "dn", "type": "audio_denoise", "start": 0, "parameters": {}}]}}).json()
    assert v["ok"] and "MODEL_DOWNLOAD" in [w["code"] for w in v["warnings"]]
