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
    ied: float                 # size of the head: the distance between the eyes, pixels, as it would be facing the camera (foreshortening taken out)
    roll: float                # tilt of the eye line in degrees, clockwise positive (picture coordinates, y down)
    yaw: float = 0.0           # the head turned left / right, degrees, positive = the face turns towards the right of the picture (rough: from 5 landmarks)
    pitch: float = 0.0         # the head nodding, degrees, positive = the face tilts up
    hx: float | None = None    # where the middle of the skull is in the picture (it stays put when the head turns; the eyes do not)
    hy: float | None = None

    def anchor(self) -> tuple[float, float]:
        return (self.cx, self.cy) if self.hx is None else (self.hx, self.hy)

    def to_list(self): return [self.cx, self.cy, self.ied, self.roll, self.yaw, self.pitch,
                               self.cx if self.hx is None else self.hx, self.cy if self.hy is None else self.hy]


# a generic head, in millimetres, with the nose tip at the origin: x to the right, y down, z away from the camera (the eyes are behind the nose tip).
# The five points are the ones the face detector gives: the two eyes, the nose tip and the two mouth corners (the picture's left side first).
HEAD_MODEL = np.array([[-32, -42, 30], [32, -42, 30], [0, 0, 0], [-25, 34, 22], [25, 34, 22]], np.float64)
SKULL_CENTRE = np.array([[0.0, -42.0, 92.0]], np.float64)
FOCAL = 1.0                    # the camera's focal length in widths of the picture (unknown: a typical phone / webcam)
MAX_YAW = 80.0


def _angles(R: np.ndarray) -> tuple[float, float]:
    """yaw and pitch (degrees) of a head rotation, with the signs defined by what you see: yaw > 0 = the nose moves to the right of the picture, pitch > 0 = the nose moves up"""
    yaw = math.degrees(math.atan2(-R[0, 2], R[2, 2]))
    pitch = math.degrees(math.atan2(R[1, 2], math.hypot(R[0, 2], R[2, 2])))
    return yaw, pitch


def pnp_pose(lm: np.ndarray, W: int, H: int) -> tuple[float, float, float, float, float] | None:
    """(yaw, pitch, skull_x, skull_y, size) of a head from its 5 landmarks, or None when the fit is not trustworthy. `size` is the distance between the eyes
    in pixels as it would be facing the camera (from the fitted distance of the skull, so a turned head keeps its size)"""
    f = FOCAL * W
    K = np.array([[f, 0, W / 2], [0, f, H / 2], [0, 0, 1]], np.float64)
    pts = np.asarray(lm, np.float64).reshape(5, 2)
    ied = max(1.0, float(np.hypot(*(pts[1] - pts[0]))))
    tz0 = f * 64.0 / ied
    mid = (pts[0] + pts[1]) / 2
    t0 = np.array([[(mid[0] - W / 2) * tz0 / f], [(mid[1] - H / 2) * tz0 / f], [tz0 + 30]], np.float64)
    best = None
    for yaw0 in (0.0, 50.0, -50.0):                                                                  # start from facing the camera, then from each side: a bad start can end in a wrong fit
        a0 = math.radians(yaw0)
        rv0 = cv2.Rodrigues(np.array([[math.cos(a0), 0, math.sin(a0)], [0, 1, 0], [-math.sin(a0), 0, math.cos(a0)]]))[0]
        ok, rv_, tv_ = cv2.solvePnP(HEAD_MODEL, pts, K, None, rv0, t0.copy(), True, cv2.SOLVEPNP_ITERATIVE)
        if not ok or tv_[2, 0] <= 0: continue
        pj, _ = cv2.projectPoints(HEAD_MODEL, rv_, tv_, K, None)
        err = float(np.sqrt(((pj.reshape(5, 2) - pts) ** 2).sum(1).mean()))
        if best is None or err < best[0] - 1e-6 or (abs(err - best[0]) <= 1e-6 and yaw0 == 0.0): best = (err, rv_, tv_)
        if yaw0 == 0.0 and err < 0.02 * ied: break                                                   # a good fit from the usual start: done
    if best is None or best[0] > 0.18 * ied: return None                                             # does not explain the landmarks: do not trust it
    _, rv, tv = best
    yaw, pitch = _angles(cv2.Rodrigues(rv)[0])
    sk, _ = cv2.projectPoints(SKULL_CENTRE, rv, tv, K, None)
    zs = float((cv2.Rodrigues(rv)[0] @ SKULL_CENTRE.reshape(3) + tv.reshape(3))[2])               # how far the middle of the skull is from the camera
    size = f * 64.0 / max(1.0, zs - (SKULL_CENTRE[0, 2] - HEAD_MODEL[0, 2]))                       # ... and so the distance between the eyes facing the camera
    size = max(0.7 * ied, min(1.5 * ied, size)) if abs(yaw) < 25 else max(0.8 * ied, min(2.2 * ied, size))
    return max(-MAX_YAW, min(MAX_YAW, yaw)), max(-60.0, min(60.0, pitch)), float(sk[0, 0, 0]), float(sk[0, 0, 1]), size


def pose_of(track, W: int | None = None, H: int | None = None) -> Pose:
    lm = np.asarray(track.lm, np.float64)
    (lx, ly), (rx, ry) = lm[0], lm[1]
    ied = max(1.0, math.hypot(rx - lx, ry - ly))
    p = Pose((lx + rx) / 2, (ly + ry) / 2, ied, math.degrees(math.atan2(ry - ly, rx - lx)))
    if W is not None and H is not None and len(lm) >= 5:
        r = pnp_pose(lm, W, H)
        if r is not None:
            p.yaw, p.pitch, p.hx, p.hy, p.ied = r                                                          # a turned head looks narrower: its size is taken from the fit
    return p


# ------------------------------------------------------------------------------------------------------ the cache of raw poses
def _key(source: str, W: int, H: int, fps: float, edl) -> str:
    st = os.stat(source)
    d = [os.path.abspath(source), st.st_size, st.st_mtime_ns, W, H, round(fps, 4), edl, "hd2"]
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
                    else: pick = min(vis, key=lambda t: math.hypot(pose_of(t, W, H).cx - prev.cx, pose_of(t, W, H).cy - prev.cy))
                if pick is not None: prev = pose_of(pick, W, H)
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
    arr = np.array([(list(raw[f]) + [0, 0, raw[f][0], raw[f][1]][len(raw[f]) - 4:]) if len(raw[f]) < 8 else raw[f] for f in idx], np.float64)   # (older caches had 4 numbers)
    roll = np.degrees(np.unwrap(np.radians(arr[:, 3])))
    ch = [arr[:, 0], arr[:, 1], np.log(arr[:, 2]), roll, arr[:, 4], arr[:, 5], arr[:, 6], arr[:, 7]]
    fr = np.arange(frames.start, frames.stop)
    full = [np.interp(fr, idx, c) for c in ch]                                                           # gaps: linear; before the first / after the last: held
    if sigma > 0.05:
        half = int(math.ceil(3 * sigma)); k = np.exp(-0.5 * (np.arange(-half, half + 1) / sigma) ** 2); k /= k.sum()
        full = [np.convolve(np.pad(c, half, mode="edge"), k, mode="valid") for c in full]
    return {int(f): Pose(float(full[0][i]), float(full[1][i]), float(math.exp(full[2][i])), float(full[3][i]), float(full[4][i]), float(full[5][i]), float(full[6][i]), float(full[7][i]))
            for i, f in enumerate(fr)}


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
    (ax0, ay0), (ax1, ay1) = ref.anchor(), cur.anchor()                                                   # the middle of the skull: it stays put when the head turns
    dx, dy = centre0[0] - ax0, centre0[1] - ay0
    cx = ax1 + s * (c * dx - sn * dy)                                                                   # the object's centre turns and scales about the head
    cy = ay1 + s * (sn * dx + c * dy)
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


# ------------------------------------------------------------------------------------------------------ making it look natural
def _up(roll_deg: float) -> tuple[float, float]:
    """the direction 'up the head' in the picture (y down) for a head tilted `roll_deg` clockwise"""
    t = math.radians(roll_deg); return math.sin(t), -math.cos(t)


def _head_pt(pose: Pose, u: float, v: float) -> tuple[float, float]:
    """a point given in head units (u along the eye line to the right, v up from the eyes, both in eye distances) -> picture pixels"""
    t = math.radians(pose.roll); ex, ey = math.cos(t), math.sin(t); ux, uy = _up(pose.roll)
    return pose.cx + pose.ied * (u * ex + v * ux), pose.cy + pose.ied * (u * ey + v * uy)


def _ellipse(W: int, H: int, pose: Pose, cu: float, cv_: float, au: float, av: float, soft: float = 0.12) -> np.ndarray:
    """a soft 0..1 ellipse fixed to the head (centre and semi-axes in eye distances)"""
    m = np.zeros((H, W), np.float32)
    cx, cy = _head_pt(pose, cu, cv_)
    cv2.ellipse(m, (int(round(cx)), int(round(cy))), (max(1, int(au * pose.ied)), max(1, int(av * pose.ied))), pose.roll, 0, 360, 1.0, -1, cv2.LINE_AA)
    s = soft * pose.ied
    return cv2.GaussianBlur(m, (0, 0), s) if s > 0.3 else m


def hair_keep_mask(rgb: np.ndarray, pose: Pose, amount: float, reach: float) -> np.ndarray:
    """1 = keep the subject's pixel, lower = hide it. In the zone of the head top and the sides of the face, what is not skin-coloured (and not
    much darker than the skin) is hair, found by colour: the skin's own colour is measured on the cheeks and nose of this same frame."""
    H, W = rgb.shape[:2]
    ycc = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb).astype(np.float32)
    patches = []
    for u, v in ((-0.7, -0.6), (0.7, -0.6), (0.0, -0.5)):                                         # cheeks and nose bridge: skin without hair or eyes
        cx, cy = _head_pt(pose, u, v); r = max(2, int(0.14 * pose.ied))
        x0, y0 = int(round(cx)) - r, int(round(cy)) - r
        if x0 < 0 or y0 < 0 or x0 + 2 * r > W or y0 + 2 * r > H: continue
        patches.append(ycc[y0:y0 + 2 * r, x0:x0 + 2 * r].reshape(-1, 3))
    if len(patches) < 2: return np.ones((H, W), np.float32)                                        # the skin cannot be measured (the face is at the picture's edge)
    pts = np.concatenate(patches); mu = pts.mean(0); sd = np.maximum(pts.std(0), np.array([22.0, 5.0, 5.0], np.float32))
    d = np.sqrt(((ycc[..., 1] - mu[1]) / sd[1]) ** 2 + ((ycc[..., 2] - mu[2]) / sd[2]) ** 2)
    notskin = (ycc[..., 0] < 0.5 * mu[0]) | ((d > 3.2) & (ycc[..., 0] < 0.72 * mu[0]))                       # hair: really dark, or darker and a different colour than the skin (shadowed skin, metal and bright things are not hair)
    k = max(1, int(0.04 * pose.ied) | 1)
    notskin = cv2.morphologyEx(notskin.astype(np.uint8), cv2.MORPH_OPEN, np.ones((k, k), np.uint8))            # specks of the skin are not hair
    # the zone: the top of the head (above the brows) and a strip along each side of the face; `reach` lets the strips go down to the shoulders
    zone = _ellipse(W, H, pose, 0.0, 1.9, 2.1, 2.1, 0.15)
    for sgn in (-1, 1):
        low = -1.0 - 3.0 * reach
        zone = np.maximum(zone, _ellipse(W, H, pose, sgn * 1.55, (0.8 + low) / 2, 0.8, (0.8 - low) / 2, 0.15))
    brow = np.zeros((H, W), np.float32)                                                                   # never cut into the eyes and brows: only above them in the middle
    cv2.fillPoly(brow, [np.array([_head_pt(pose, u, v) for u, v in ((-1.05, 0.55), (1.05, 0.55), (1.05, -3.5), (-1.05, -3.5))], np.int32)], 1.0)
    keep_face = cv2.GaussianBlur(brow, (0, 0), 0.08 * pose.ied)
    hide = notskin.astype(np.float32) * zone * (1 - np.clip(keep_face * (1 - _ellipse(W, H, pose, 0.0, 1.9, 1.0, 1.6, 0.1)), 0, 1))
    hide = cv2.dilate(hide, np.ones((k, k), np.uint8))
    hide = cv2.GaussianBlur(hide, (0, 0), max(0.5, 0.05 * pose.ied))
    return 1.0 - np.clip(hide * amount, 0, 1)


def head_shadow_and_blend(sprite: np.ndarray, pose: Pose, shadow: float, blend: float) -> np.ndarray:
    """the placed object (straight rgba, the frame's size) with a soft shadow on the forehead and a softened lower edge over the face"""
    H, W = sprite.shape[:2]
    a = sprite[..., 3].astype(np.float32) / 255.0
    face = _ellipse(W, H, pose, 0.0, -0.3, 1.05, 1.7, 0.12)                                              # the face only: nothing is drawn on the background
    if blend > 0:
        soft = cv2.GaussianBlur(a, (0, 0), max(0.6, blend * 0.16 * pose.ied))
        a = a * (1 - face) + soft * face
    out = sprite.copy()
    if shadow > 0:
        dx, dy = -_up(pose.roll)[0] * 0.16 * pose.ied, -_up(pose.roll)[1] * 0.16 * pose.ied                 # falls down the face
        sh = cv2.warpAffine(a, np.float32([[1, 0, dx], [0, 1, dy]]), (W, H))
        sh = cv2.GaussianBlur(sh, (0, 0), 0.14 * pose.ied) * face * 0.7 * shadow
        ao = a + sh * (1 - a)
        rgb = out[..., :3].astype(np.float32) * (a / np.maximum(ao, 1e-4))[..., None]                 # the shadow is black: it darkens only where the object is not
        out = np.concatenate([np.clip(rgb + 0.5, 0, 255).astype(np.uint8), (np.clip(ao, 0, 1) * 255 + 0.5).astype(np.uint8)[..., None]], axis=2)
    else:
        out[..., 3] = (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)
    return out


# ------------------------------------------------------------------------------------------------------ views of the object for different head turns
def expand_views(views: list[tuple[float, np.ndarray]], mirror: bool) -> list[tuple[float, np.ndarray]]:
    """(yaw, picture) pairs sorted by yaw. With `mirror`, a view for one side is added mirrored for the other side unless that side has a view (within 5 degrees)."""
    out = list(views)
    if mirror:
        for y, s in views:
            if abs(y) >= 1 and not any(abs(y2 + y) <= 5 for y2, _ in views): out.append((-y, np.ascontiguousarray(s[:, ::-1])))
    return sorted(out, key=lambda v: v[0])


def pick_views(yaws: list[float], yaw: float) -> tuple[int, int, float]:
    """the two views to show for a head turn `yaw`: (index a, index b, weight of b). Beyond the outermost views, the outermost one is held."""
    if len(yaws) == 1 or yaw <= yaws[0]: return 0, 0, 0.0
    if yaw >= yaws[-1]: return len(yaws) - 1, len(yaws) - 1, 0.0
    j = next(i for i, y in enumerate(yaws) if y >= yaw)
    i = j - 1
    return i, j, (yaw - yaws[i]) / max(1e-6, yaws[j] - yaws[i])


def blend_views(a: np.ndarray, b: np.ndarray, w: float) -> np.ndarray:
    """cross-fade two straight-alpha rgba pictures of the same size (in premultiplied colour, so transparent edges do not turn dark)"""
    if w <= 0: return a
    if w >= 1: return b
    fa, fb = a.astype(np.float32), b.astype(np.float32)
    pa, pb = fa[..., :3] * fa[..., 3:] / 255.0, fb[..., :3] * fb[..., 3:] / 255.0
    al = (1 - w) * fa[..., 3:] + w * fb[..., 3:]
    rgb = ((1 - w) * pa + w * pb) / np.maximum(al / 255.0, 1e-4)
    return np.concatenate([np.clip(rgb, 0, 255), al], axis=2).round().astype(np.uint8)


def _still(path: str, vf: str, W: int, H: int) -> np.ndarray:
    """one picture through the same filters as the object (sized, keyed or kept as it is, mirrored), as straight rgba"""
    from .. import proc as _proc
    from ..media import ffmpeg_bin, ffprobe_bin
    import json as _j
    pr = _proc.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", path], capture_output=True, text=True, timeout=60)
    st = _j.loads(pr.stdout)["streams"][0]
    iw, ih = int(st["width"]), int(st["height"])
    r = _proc.run([ffmpeg_bin(), "-v", "error", "-nostdin", "-i", path, "-vf", vf, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], capture_output=True, timeout=120)
    if r.returncode != 0 or not r.stdout: raise RuntimeError("cannot read the view picture " + os.path.basename(path) + ": " + r.stderr.decode(errors="replace")[-200:])
    sw, sh = _sprite_size(iw, ih, W, H)
    if len(r.stdout) != sw * sh * 4: raise RuntimeError("unexpected size of the view picture " + os.path.basename(path))
    return np.frombuffer(r.stdout, np.uint8).reshape(sh, sw, 4).copy()



# ------------------------------------------------------------------------------------------------------ the baked object
@dataclass
class HeadRef:
    path: str                  # rgba, lossless
    start_frame: int
    frames: int
    faces_found: int = 0       # frames where a face was found (the others were filled in from their neighbours)
    hide_path: str | None = None   # gray, 255 = keep the subject's pixel, less = hide it (the person's own hair under a wig)


def _sprite_size(iw: int, ih: int, W: int, H: int) -> tuple[int, int]:
    fit = min(W / iw, H / ih)
    return max(2, int(iw * fit / 2) * 2), max(2, int(ih * fit / 2) * 2)


def bake_key(ly, ref_pose: Pose, poses_digest: str, asset: str, place: dict, W: int, H: int, fps: float, start: int, count: int, edl, source: str = "", others: list[str] | None = None) -> str:
    st = os.stat(asset)
    ss = os.stat(source) if source else None
    p = {k: v for k, v in sorted(ly.params.items())}
    d = [os.path.abspath(asset), st.st_size, st.st_mtime_ns, p, ref_pose.to_list(), poses_digest, sorted(place.items()), W, H, round(fps, 4), start, count, ly.start_frame, edl, source and [os.path.abspath(source), ss.st_size, ss.st_mtime_ns],
         [[os.path.abspath(o), os.stat(o).st_size, os.stat(o).st_mtime_ns] for o in (others or [])], "bk3"]
    return hashlib.sha1(json.dumps(d, default=str).encode()).hexdigest()[:20]


def bake_layer(ly, asset_path: str, asset_type: str, place: dict, W: int, H: int, fps: float, frames: range, poses: dict[int, Pose | None], ref_pose: Pose,
               out: Path, cs, progress: Callable[[int, int], None] | None = None, cancel: threading.Event | None = None,
               source: str | None = None, edl=None, hide_out: Path | None = None, views: list[tuple[float, str]] | None = None) -> None:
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
    stills = None                                                                                   # pictures of the object for different head turns
    if views and asset_type == "image":
        vfs = ",".join(layer_sprite_filters(p, cs, W, H, fps, 0, 1.0))
        pics = [(0.0, _still(asset_path, vfs, W, H))] + [(float(y), _still(pa, vfs, W, H)) for y, pa in views]
        pics = [(y, s if s.shape[:2] == (sh, sw) else cv2.resize(s, (sw, sh), interpolation=cv2.INTER_AREA)) for y, s in pics]
        stills = expand_views(pics, bool(p.get("views_mirror", True)))
        dec = None
    else:
        src = (["-loop", "1", "-framerate", f"{fps:g}"] if asset_type == "image" else ["-stream_loop", "-1"]) + ["-i", asset_path]
        dec = _proc.Popen([ffmpeg_bin(), "-v", "error", "-nostdin", *src, "-vf", vf, "-frames:v", str(len(frames)), "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    wr = Writer(out, W, H, fps, "rgba", "bgra")
    amount, reach = float(p.get("hide_hair", 0.0)), float(p.get("hide_hair_reach", 0.4))
    hw = Writer(hide_out, W, H, fps, "gray", "gray") if (hide_out is not None and amount > 0 and source) else None
    src_frames = decode(source, W, H, fps, frames.start, len(frames), edl) if hw is not None else None
    shadow, blend = float(p.get("head_shadow", 0.0)), float(p.get("hairline_blend", 0.0))
    nbytes = sw * sh * 4
    try:
        for i, f in enumerate(frames):
            if cancel is not None and cancel.is_set(): raise Cancelled()
            if stills is not None:                                                                  # the view for this frame's head turn (relative to the turn when the object was fixed)
                pr_ = poses.get(f)
                ia, ib, wb = pick_views([y for y, _ in stills], (pr_.yaw - ref_pose.yaw) if pr_ is not None else 0.0)
                sprite = blend_views(stills[ia][1], stills[ib][1], wb).copy()
            else:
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
            placed = warp_rgba(sprite, M, W, H)
            if shadow > 0 or blend > 0: placed = head_shadow_and_blend(placed, cur, shadow, blend)
            wr.write(placed)
            if hw is not None:
                rgb = next(src_frames)
                raw = poses.get(f)
                if raw is None: keep = np.ones((H, W), np.float32)
                else:
                    keep = hair_keep_mask(rgb, raw, amount, reach)                                      # in the source picture ...
                    if (sc, ox, oy) != (1.0, 0.0, 0.0): keep = cv2.warpAffine(keep, np.float32([[sc, 0, ox], [0, sc, oy]]), (W, H), borderMode=cv2.BORDER_CONSTANT, borderValue=1.0)   # ... then where the subject is placed
                hw.write((keep * 255 + 0.5).astype(np.uint8))
            if progress: progress(i + 1, len(frames))
        if dec is not None: dec.stdout.close(); dec.wait()
        wr.close()
        if hw is not None: hw.close()
    except BaseException:
        try:
            if dec is not None: dec.kill()
        except Exception: pass
        wr.abort()
        if hw is not None: hw.abort()
        raise
