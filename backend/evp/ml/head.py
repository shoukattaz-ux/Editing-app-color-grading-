"""Follow the head: a second object (a wig, a hat, glasses...) that is fixed to a person's head and moves with it.

1. TRACK: the largest face of every frame is found (YuNet, the same detector as the face tools). A head pose is read from its landmarks:
   the middle of the eyes (a stable point), the distance between the eyes (the size) and the tilt of the eye line (the roll). Missing frames are
   filled in by interpolation and the whole track is smoothed, so the object does not jitter. Poses are cached per frame.
2. BAKE: the object (already keyed by FFmpeg, exactly like any other object) is moved, sized and turned for every frame so that it keeps the same
   place relative to the head as at the moment the user fixed it ("follow_at"), then written to a lossless transparent file that the render uses.

It follows the head in the picture plane (position, size, tilt). It does not follow turning the head left / right or nodding (that needs a 3D head model)."""
from __future__ import annotations
import hashlib, json, math, os, threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from .. import fsutil
from .frames import decode, Writer
from .face import FaceTracker

WARM = 2                       # frames decoded before a run, only to let the tracker settle
LOCK = threading.Lock()


class Cancelled(Exception):
    pass


@dataclass
class Pose:
    cx: float                  # middle of the eyes, pixels of the (output sized) frame
    cy: float
    ied: float                 # distance between the eyes, pixels
    roll: float                # tilt of the eye line in degrees, clockwise positive (picture coordinates, y down)

    def to_list(self): return [self.cx, self.cy, self.ied, self.roll]


def pose_of(track) -> Pose:
    (lx, ly), (rx, ry) = track.lm[0], track.lm[1]
    return Pose((lx + rx) / 2, (ly + ry) / 2, max(1.0, math.hypot(rx - lx, ry - ly)), math.degrees(math.atan2(ry - ly, rx - lx)))


# ------------------------------------------------------------------------------------------------------ the cache of raw poses
def _key(source: str, W: int, H: int, fps: float, edl) -> str:
    st = os.stat(source)
    d = [os.path.abspath(source), st.st_size, st.st_mtime_ns, W, H, round(fps, 4), edl, "hd1"]
    return hashlib.sha1(json.dumps(d, default=str).encode()).hexdigest()[:16]


def _file(cache_dir: str, key: str) -> Path:
    return Path(cache_dir) / "head" / f"poses_{key}.json"


def _load(cache_dir: str, key: str) -> dict:
    try: return {int(k): v for k, v in json.loads(_file(cache_dir, key).read_text(encoding="utf-8")).items()}
    except Exception: return {}


def _save(cache_dir: str, key: str, d: dict) -> None:
    f = _file(cache_dir, key); f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps({str(k): v for k, v in d.items()}), encoding="utf-8")
    fsutil.replace(tmp, f)


def raw_poses(source: str, W: int, H: int, fps: float, frames: range, cache_dir: str, edl=None, progress: Callable[[int, int], None] | None = None,
              cancel: threading.Event | None = None, tracker_factory=None) -> dict[int, list | None]:
    """the raw (unsmoothed) pose of the head in each timeline frame of `frames` (None = no face found); frames done before are not repeated"""
    key = _key(source, W, H, fps, edl)
    with LOCK:
        have = _load(cache_dir, key)
    missing = [f for f in frames if f not in have]
    if missing:
        runs, a = [], missing[0]
        for p, q in zip(missing, missing[1:] + [None]):
            if q is None or q != p + 1: runs.append((a, p)); a = q
        done = 0
        for a, b in runs:
            first = max(0, a - WARM)
            tr = (tracker_factory or (lambda: FaceTracker(W, H, 0.6, hold=2, smooth=0.5)))()
            prev: Pose | None = None
            for i, rgb in enumerate(decode(source, W, H, fps, first, b - first + 1, edl)):
                if cancel is not None and cancel.is_set(): raise Cancelled()
                f = first + i
                found = tr.update(rgb[:, :, ::-1].copy())
                vis = [t for t, _v in found if t.missed == 0]
                pick = None
                if vis:                                                                                 # the largest face; with several, the one nearest to the previous head
                    if prev is None or len(vis) == 1: pick = max(vis, key=lambda t: t.box[2] * t.box[3])
                    else: pick = min(vis, key=lambda t: math.hypot(pose_of(t).cx - prev.cx, pose_of(t).cy - prev.cy))
                if pick is not None: prev = pose_of(pick)
                if f >= a:
                    have[f] = prev.to_list() if pick is not None else None
                    done += 1
                    if progress: progress(done, len(missing))
        with LOCK:
            merged = _load(cache_dir, key); merged.update({f: have[f] for f in missing if f in have}); _save(cache_dir, key, merged)
    return {f: have.get(f) for f in frames}


# ------------------------------------------------------------------------------------------------------ smoothing
def smooth_track(raw: dict[int, list | None], frames: range, sigma: float) -> dict[int, Pose | None]:
    """fill the frames without a face by interpolating between the neighbours, then smooth with a Gaussian of `sigma` frames.
    Returns None for every frame if no face was found at all."""
    idx = [f for f in frames if raw.get(f) is not None]
    if not idx: return {f: None for f in frames}
    arr = np.array([raw[f] for f in idx], np.float64)
    roll = np.degrees(np.unwrap(np.radians(arr[:, 3])))
    ch = [arr[:, 0], arr[:, 1], np.log(arr[:, 2]), roll]
    fr = np.arange(frames.start, frames.stop)
    full = [np.interp(fr, idx, c) for c in ch]                                                           # gaps: linear; before the first / after the last: held
    if sigma > 0.05:
        half = int(math.ceil(3 * sigma)); k = np.exp(-0.5 * (np.arange(-half, half + 1) / sigma) ** 2); k /= k.sum()
        full = [np.convolve(np.pad(c, half, mode="edge"), k, mode="valid") for c in full]
    return {int(f): Pose(float(full[0][i]), float(full[1][i]), float(math.exp(full[2][i])), float(full[3][i])) for i, f in enumerate(fr)}


def head_poses(source: str, W: int, H: int, fps: float, frames: range, cache_dir: str, smooth: float, edl=None, progress=None, cancel=None,
               tracker_factory=None) -> dict[int, Pose | None]:
    """smoothed poses for `frames` (a window around them is tracked too, so the smoothing is the same for a single frame and for the whole clip)"""
    sigma = 0.5 + 4.0 * float(smooth)
    pad = int(math.ceil(3 * sigma))
    lo, hi = max(0, frames.start - pad), frames.stop + pad
    r = raw_poses(source, W, H, fps, range(lo, hi), cache_dir, edl, progress, cancel, tracker_factory)
    sm = smooth_track(r, range(lo, hi), sigma)
    return {f: sm[f] for f in frames}


# ------------------------------------------------------------------------------------------------------ geometry
def subject_map(place: dict, W: int, H: int) -> tuple[float, float, float]:
    """the main subject may be resized / moved by the background replacement: where a point of the (output sized) source frame ends up.
    Returns (scale, offset_x, offset_y): p_out = offset + scale * p_source"""
    sc = float(place.get("subject_scale", 1.0))
    sw, sh = max(2, int(W * sc) // 2 * 2), max(2, int(H * sc) // 2 * 2)
    ox = round((W - sw) / 2 + float(place.get("subject_x", 0.0)) * W)
    oy = round((H - sh if place.get("subject_anchor", "bottom") == "bottom" else (H - sh) / 2) + float(place.get("subject_y", 0.0)) * H)
    return sw / W, float(ox), float(oy)


def follow_matrix(sprite_wh: tuple[int, int], k: float, rot0: float, centre0: tuple[float, float], ref: Pose, cur: Pose) -> np.ndarray:
    """the 2x3 affine that places the sprite for a frame whose head is `cur`, given that at the reference moment (head `ref`) its centre was `centre0`,
    its size k (sprite pixels -> frame pixels) and its tilt rot0 (degrees, clockwise)"""
    s = cur.ied / ref.ied
    dth = cur.roll - ref.roll
    c, sn = math.cos(math.radians(dth)), math.sin(math.radians(dth))
    dx, dy = centre0[0] - ref.cx, centre0[1] - ref.cy
    cx = cur.cx + s * (c * dx - sn * dy)                                                                # the object's centre turns and scales about the head
    cy = cur.cy + s * (sn * dx + c * dy)
    th = math.radians(rot0 + dth); ct, st = math.cos(th), math.sin(th)
    kk = k * s
    w, h = sprite_wh
    # sprite pixel (u, v) -> frame: centre + R(th) * kk * ((u, v) - (w/2, h/2))
    return np.array([[kk * ct, -kk * st, cx - kk * (ct * w / 2 - st * h / 2)],
                     [kk * st, kk * ct, cy - kk * (st * w / 2 + ct * h / 2)]], np.float64)


def warp_rgba(sprite: np.ndarray, M: np.ndarray, W: int, H: int) -> np.ndarray:
    """a straight-alpha RGBA sprite warped onto a transparent W x H canvas (premultiplied while resampling, so edges stay clean)"""
    a = sprite[..., 3:4].astype(np.float32) / 255.0
    pm = np.concatenate([sprite[..., :3].astype(np.float32) * a, sprite[..., 3:4].astype(np.float32)], axis=2)
    sc = math.hypot(M[0, 0], M[1, 0])
    if sc < 0.7:                                                                 # shrinking by a lot: average first (a plain warp would alias), then place
        h0, w0 = pm.shape[:2]; w1, h1 = max(2, int(round(w0 * sc))), max(2, int(round(h0 * sc)))
        pm = cv2.resize(pm, (w1, h1), interpolation=cv2.INTER_AREA)
        M = M.copy(); M[:, 0] *= w0 / w1; M[:, 1] *= h0 / h1
    out = cv2.warpAffine(pm, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    al = np.clip(out[..., 3:4], 0, 255)
    rgb = np.where(al > 0.5, out[..., :3] / np.maximum(al, 1e-3) * 255.0, 0.0)
    return np.clip(np.concatenate([rgb, al], axis=2) + 0.5, 0, 255).astype(np.uint8)


# ------------------------------------------------------------------------------------------------------ the baked object
@dataclass
class HeadRef:
    path: str                  # rgba, lossless
    start_frame: int
    frames: int
    faces_found: int = 0       # frames where a face was found (the others were filled in from their neighbours)


def _sprite_size(iw: int, ih: int, W: int, H: int) -> tuple[int, int]:
    fit = min(W / iw, H / ih)
    return max(2, int(iw * fit / 2) * 2), max(2, int(ih * fit / 2) * 2)


def bake_key(ly, ref_pose: Pose, poses_digest: str, asset: str, place: dict, W: int, H: int, fps: float, start: int, count: int, edl) -> str:
    st = os.stat(asset)
    p = {k: v for k, v in sorted(ly.params.items())}
    d = [os.path.abspath(asset), st.st_size, st.st_mtime_ns, p, ref_pose.to_list(), poses_digest, sorted(place.items()), W, H, round(fps, 4), start, count, ly.start_frame, edl, "bk1"]
    return hashlib.sha1(json.dumps(d, default=str).encode()).hexdigest()[:20]


def bake_layer(ly, asset_path: str, asset_type: str, place: dict, W: int, H: int, fps: float, frames: range, poses: dict[int, Pose | None], ref_pose: Pose,
               out: Path, cs, progress: Callable[[int, int], None] | None = None, cancel: threading.Event | None = None) -> None:
    """write the object, moved with the head, for each timeline frame of `frames` (all at or after the object's own start)"""
    import subprocess
    from .. import proc as _proc
    from ..compiler import layer_sprite_filters
    from ..media import ffmpeg_bin, ffprobe_bin
    import json as _json
    p = ly.params
    r = _proc.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", asset_path],
                  capture_output=True, text=True, timeout=60)                                    # works for pictures as well as videos
    st = _json.loads(r.stdout)["streams"][0]
    sw, sh = _sprite_size(int(st["width"]), int(st["height"]), W, H)
    k = max(0.02, float(p["scale"]))
    sc, ox, oy = subject_map(place, W, H)
    to_out = lambda q: Pose(ox + sc * q.cx, oy + sc * q.cy, q.ied * sc, q.roll)
    ref = to_out(ref_pose)
    # the object's centre when it was fixed (before it moves with the head): from x, y, size and anchor, like the static placement
    cx0 = W / 2 + float(p["x"]) * W
    cy0 = (H + float(p["y"]) * H - sh * k / 2) if p["anchor"] == "bottom" else (H / 2 + float(p["y"]) * H)
    n0 = frames.start - ly.start_frame
    vf = ",".join(layer_sprite_filters(p, cs, W, H, fps, max(0, n0), 1.0))
    src = (["-loop", "1", "-framerate", f"{fps:g}"] if asset_type == "image" else ["-stream_loop", "-1"]) + ["-i", asset_path]
    dec = _proc.Popen([ffmpeg_bin(), "-v", "error", "-nostdin", *src, "-vf", vf, "-frames:v", str(len(frames)), "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    wr = Writer(out, W, H, fps, "rgba", "bgra")
    nbytes = sw * sh * 4
    try:
        for i, f in enumerate(frames):
            if cancel is not None and cancel.is_set(): raise Cancelled()
            buf = dec.stdout.read(nbytes)
            if len(buf) < nbytes: raise RuntimeError("the object's picture ended unexpectedly: " + dec.stderr.read().decode(errors="replace")[-200:])
            sprite = np.frombuffer(buf, np.uint8).reshape(sh, sw, 4).copy()
            if p["key"] and (p["edge_erode"] or p["edge_feather"] > 0):
                a = sprite[..., 3]
                if p["edge_erode"]: a = cv2.erode(a, np.ones((3, 3), np.uint8), iterations=int(p["edge_erode"]))
                if p["edge_feather"] > 0: a = cv2.GaussianBlur(a, (0, 0), float(p["edge_feather"]))
                sprite[..., 3] = a
            cur = poses.get(f)
            cur = to_out(cur) if cur is not None else ref                                           # no face at all: the object stays where it was fixed
            M = follow_matrix((sw, sh), k, float(p["rotation"]), (cx0, cy0), ref, cur)
            wr.write(warp_rgba(sprite, M, W, H)[..., [0, 1, 2, 3]])
            if progress: progress(i + 1, len(frames))
        dec.stdout.close(); dec.wait()
        wr.close()
    except BaseException:
        try: dec.kill()
        except Exception: pass
        wr.abort()
        raise
