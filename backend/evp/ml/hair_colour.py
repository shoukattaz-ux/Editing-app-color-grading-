"""Hair colour: change the colour of a person's hair, keeping its real shine, strands and shadows.

Per frame:
  1. FIND the heads (YuNet, as for the other face tools) and cut a square around each one, so the hair is seen at a good size.
  2. SEGMENT: a small AI model (MediaPipe's selfie multi-class segmenter, Apache-2.0, run with the LiteRT / TFLite runtime) tells, for every pixel of
     the square, how likely it is hair (and not skin, clothes ...).
  3. REFINE the hair mask to the real edges of the picture with a guided filter (so single strands are kept), smooth it over time, and shape its edge
     (`edge` grows or shrinks it).
  4. RECOLOUR in the Lab colour space: the brightness pattern of the hair (strands, shine, shadows) is kept, the colour of `color` is put on it, and
     `lighten` moves the hair's brightness towards the new colour's (dark hair that becomes blonde has to get lighter, or it looks like a tint).
Two cached files are written at the output geometry, exactly like face restoration:
   layer  RGB  - the frame with the hair recoloured
   mask   gray - where (and how strongly: x strength) the layer replaces the frame
and the compiler does  out = frame + (layer - frame) x mask  in the op's range, so everything that is not hair is exactly as before.

Limits: only heads where a face is found are processed (a person seen from behind is not); a hat or hand over the hair is left alone only as far as the
model separates it; very light hair (blond, grey, white) is recoloured less precisely than dark hair; strong coloured light on the hair is kept (it is
part of the brightness pattern)."""
from __future__ import annotations
import hashlib, json, math, os, subprocess, threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from .. import edl as _edl
from .. import fsutil
from .. import proc as _proc
from ..media import ffmpeg_bin
from .face import FaceTracker
from .frames import decode
from .models import ensure_model

SIZE = 256                    # the segmenter's input
CROP = 3.6                    # the square cut around a head is this many face widths wide
LOW = 1.7                     # a second square, this many face heights lower, finds long hair that hangs down to the shoulders
HOLD = 10                     # a head that is not found for a moment keeps its last square for this many frames
CLASS_HAIR = 1                # the segmenter's classes: 0 background, 1 hair, 2 body skin, 3 face skin, 4 clothes, 5 others
NUM_THREADS = 4


class Cancelled(Exception):
    pass


class HairError(RuntimeError):
    pass


@dataclass
class HairRef:
    path: str                 # RGB layer: the frame with the hair recoloured
    mask_path: str            # gray mask (strength baked in)
    start_frame: int
    frames: int
    faces_found: int = 0      # frames where at least one head was found


# ------------------------------------------------------------------------------------------------------ the model
def runtime_available() -> tuple[bool, str]:
    try:
        from ai_edge_litert.interpreter import Interpreter  # noqa: F401
        return True, ""
    except Exception as e:
        return False, f"the LiteRT runtime is not installed ({e}). Run: pip install ai-edge-litert"


class Segmenter:
    """the AI model: a square RGB picture -> the probability (0..1, SIZE x SIZE) that each pixel is hair"""

    def __init__(self):
        ok, why = runtime_available()
        if not ok: raise HairError("Hair colour is unavailable: " + why)
        from ai_edge_litert.interpreter import Interpreter
        self.it = Interpreter(model_path=str(ensure_model("hair_seg")), num_threads=NUM_THREADS)
        self.it.allocate_tensors()
        self.i, self.o = self.it.get_input_details()[0]["index"], self.it.get_output_details()[0]["index"]

    def __call__(self, square_rgb: np.ndarray) -> np.ndarray:
        x = cv2.resize(square_rgb, (SIZE, SIZE), interpolation=cv2.INTER_AREA if square_rgb.shape[0] > SIZE else cv2.INTER_LINEAR)
        self.it.set_tensor(self.i, x.astype(np.float32)[None] / 255.0)
        self.it.invoke()
        lg = self.it.get_tensor(self.o)[0]                                                    # logits, one channel per class
        e = np.exp(lg - lg.max(axis=-1, keepdims=True))
        return (e[..., CLASS_HAIR] / e.sum(axis=-1)).astype(np.float32)


# ------------------------------------------------------------------------------------------------------ the mask
def guided_filter(guide: np.ndarray, src: np.ndarray, radius: int, eps: float) -> np.ndarray:
    """edge-preserving smoothing of `src` that follows the edges of `guide` (both float32, one channel, 0..1): a soft mask snaps to the real strands"""
    k = (2 * radius + 1, 2 * radius + 1)
    mean = lambda a: cv2.boxFilter(a, -1, k, borderType=cv2.BORDER_REPLICATE)
    mi, mp = mean(guide), mean(src)
    cov = mean(guide * src) - mi * mp
    var = mean(guide * guide) - mi * mi
    a = cov / (var + eps)
    b = mp - a * mi
    return mean(a) * guide + mean(b)


def shape_mask(m: np.ndarray, edge: float) -> np.ndarray:
    """a soft step on the mask: crisp but not hard edges. edge > 0 grows the hair area, edge < 0 shrinks it"""
    thr = 0.5 - 0.22 * float(edge)
    return np.clip((m - (thr - 0.22)) / 0.44, 0.0, 1.0).astype(np.float32)


def square_for(box, w: int, h: int, low: bool = False) -> tuple[int, int, int]:
    """the square (x0, y0, side) cut around a head from its face box: a bit above the face centre, since hair is mostly above it.
    `low`: the same size, lower down, for hair that hangs below the head"""
    x, y, bw, bh = [float(v) for v in box]
    s = max(32, int(round(CROP * max(bw, bh))))
    return int(round(x + bw / 2 - s / 2)), int(round(y + bh * (0.30 + (LOW if low else 0.0)) - s / 2)), s


def cut(img: np.ndarray, x0: int, y0: int, s: int) -> np.ndarray:
    h, w = img.shape[:2]
    pad = max(0, -x0, -y0, x0 + s - w, y0 + s - h)
    if pad:
        img = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_REPLICATE)
        x0, y0 = x0 + pad, y0 + pad
    return img[y0:y0 + s, x0:x0 + s]


def paste_max(dst: np.ndarray, part: np.ndarray, x0: int, y0: int) -> None:
    """dst = max(dst, part placed at (x0, y0)); the parts outside dst are dropped"""
    H, W = dst.shape[:2]; s = part.shape[0]
    xa, ya, xb, yb = max(0, x0), max(0, y0), min(W, x0 + s), min(H, y0 + s)
    if xb <= xa or yb <= ya: return
    dst[ya:yb, xa:xb] = np.maximum(dst[ya:yb, xa:xb], part[ya - y0:yb - y0, xa - x0:xb - x0])


def hanging_hair(top: np.ndarray, low: np.ndarray, above_y: int) -> np.ndarray:
    """the hair of a head, from the square around it and the lower square: only what is joined to hair found ABOVE the face's centre line `above_y`
    (the top of the head). Long hair hangs from there, so it is kept; a shoulder, a neck or an arm that the model mistakes for hair is not joined
    to the top of the head and is dropped."""
    union = np.maximum(top, low)
    n, lab = cv2.connectedComponents((union > 0.5).astype(np.uint8), connectivity=8)
    seed = top > 0.5
    seed[max(0, above_y):] = False
    touching = np.unique(lab[seed]); touching = touching[touching > 0]
    joined = np.isin(lab, touching).astype(np.uint8)
    joined = cv2.dilate(joined, np.ones((9, 9), np.uint8)).astype(np.float32)               # a little room for the soft edge
    return union * joined


def grow_thin_strands(rgb: np.ndarray, hair: np.ndarray, amount: float, faces=()) -> np.ndarray:
    """thin curls the AI model misses: pixels that are closer to the hair's own colour than to the screen's, and are joined (strand by strand) to hair the model
    did find, are added. Skin (much lighter), the screen (its own colour), the inside of the face (eyes, brows) and anything not joined to the hair stay out. amount 0 = unchanged."""
    if amount <= 0: return hair
    core = hair > 0.7
    if int(core.sum()) < 300: return hair
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    med = np.median(lab[core], axis=0)
    r, g, b = (rgb[..., i].astype(np.int16) for i in range(3))
    screen = (g > r + 40) & (g > b + 40)
    if int(screen.sum()) < 500: return hair                                          # no screen to tell strands from: nothing to add safely
    smed = np.median(lab[screen], axis=0)
    d_hair = np.linalg.norm(lab - med, axis=2); d_screen = np.linalg.norm(lab - smed, axis=2)
    tol = 14.0 + 46.0 * min(1.0, amount)
    cand = (d_hair <= tol) & (d_hair < d_screen) & (lab[..., 0] <= med[0] + 34.0)
    H_, W_ = hair.shape
    if len(faces):
        fx, fy, fw, fh = [float(v) for v in faces[0][:4]]                            # the biggest head: the one whose hair this is
        band = np.zeros((H_, W_), bool)                                              # only near this head: another person's neck or hair is out
        band[:, max(0, int(fx + fw / 2 - 1.25 * fw)):max(0, int(fx + fw / 2 + 1.25 * fw))] = True
        cand &= band
    for b in faces:                                                                  # eyes, brows and lashes are as dark as hair: never inside the face itself
        x, y, w, h = [float(v) for v in b[:4]]
        cand[max(0, int(y + 0.05 * h)):max(0, int(y + 0.98 * h)), max(0, int(x + 0.06 * w)):max(0, int(x + 0.94 * w))] = False
    thick = cv2.morphologyEx(cand.astype(np.uint8), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)))
    cand &= ~((thick > 0) & ~core)                                                   # strands are thin: a wide area (a dress, a hand, a mass of someone else's hair) is not a strand
    cand = cv2.dilate(cand.astype(np.uint8), np.ones((3, 3), np.uint8))               # strands are 1-3 px wide: close the gaps compression leaves in them
    reach = cand.astype(np.uint8) | core.astype(np.uint8)
    n, lab_cc = cv2.connectedComponents(reach, connectivity=8)
    touching = np.unique(lab_cc[core]); touching = touching[touching > 0]
    grown = (np.isin(lab_cc, touching) & (cand > 0)).astype(np.float32)
    grown = cv2.GaussianBlur(grown, (0, 0), 0.8)
    return np.maximum(hair, grown * float(min(1.0, 0.5 + amount)))


def remove_skin(rgb: np.ndarray, hair: np.ndarray, faces) -> np.ndarray:
    """a hand, a neck or a chest that touches the hair is never hair: pixels that are clearly the colour of the skin (the head's own skin, taken from its
    face) and lighter than the hair are taken out of the hair mask, which also frees the places other people's hands and necks overlap."""
    if not len(faces): return hair
    fx, fy, fw, fh = [float(v) for v in faces[0][:4]]
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    ys, xs = slice(max(0, int(fy + 0.35 * fh)), max(1, int(fy + 0.75 * fh))), slice(max(0, int(fx + 0.3 * fw)), max(1, int(fx + 0.7 * fw)))   # cheeks and nose: skin only
    skin = np.median(lab[ys, xs].reshape(-1, 3), axis=0)
    core = hair > 0.7
    if int(core.sum()) < 300: return hair
    med = np.median(lab[core], axis=0)
    d_skin = np.linalg.norm(lab - skin, axis=2); d_hair = np.linalg.norm(lab - med, axis=2)
    is_skin = ((d_skin < 0.6 * d_hair) & (lab[..., 0] > med[0] + 12.0)).astype(np.uint8)
    is_skin = cv2.morphologyEx(is_skin, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))      # only WIDE skin areas (a hand, a neck): light golden curls are thin
    is_skin = cv2.dilate(is_skin, np.ones((5, 5), np.uint8)) > 0
    out = np.where(is_skin, 0.0, hair).astype(np.float32)
    band = np.zeros(hair.shape, np.float32)                                         # and only near this head: another person's hair is not this hair
    band[:, max(0, int(fx + fw / 2 - 1.25 * fw)):max(0, int(fx + fw / 2 + 1.25 * fw))] = 1.0
    return out * band


def drop_other_heads(hair: np.ndarray, boxes, others) -> np.ndarray:
    """the hair that is nearer (in head sizes) to another, uncoloured head than to a coloured one belongs to that other person: it is taken out"""
    H_, W_ = hair.shape
    yy, xx = np.mgrid[0:H_, 0:W_].astype(np.float32)
    def dist(b):
        x, y, w, h = [float(v) for v in b[:4]]
        return np.hypot(xx - (x + w / 2), (yy - (y + h / 2)) * 0.8) / max(8.0, 0.9 * max(w, h))
    px, py, pw, ph = [float(v) for v in boxes[0][:4]]
    others = [b for b in others if abs((b[0] + b[2] / 2) - (px + pw / 2)) > 1.1 * pw]    # a 'face' inside the coloured head's own hair zone is a false find, not a person
    if not others: return hair
    mine = np.min([dist(b) for b in boxes], axis=0)
    theirs = np.min([dist(b) for b in others], axis=0)
    keep = (mine <= theirs * 1.15).astype(np.float32)
    cx = px + pw / 2
    for b in others:                                                                       # the hair of the coloured head does not reach past ~1 head width towards another person
        if b[0] + b[2] / 2 > cx: keep[:, int(cx + 1.0 * pw):] = 0.0
        else: keep[:, :max(0, int(cx - 1.0 * pw))] = 0.0
    return hair * cv2.GaussianBlur(keep, (0, 0), 3)


def hair_probability(rgb: np.ndarray, box, segment: Callable[[np.ndarray], np.ndarray], low: bool = False) -> tuple[np.ndarray, int, int, int]:
    """the refined hair probability of the square around a head, at the square's own size, and the square (x0, y0, side)"""
    x0, y0, s = square_for(box, rgb.shape[1], rgb.shape[0], low)
    sq = cut(rgb, x0, y0, s)
    p = cv2.resize(segment(sq), (s, s), interpolation=cv2.INTER_LINEAR)
    guide = cv2.cvtColor(sq, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    r = max(2, int(round(0.012 * s)))
    return np.clip(guided_filter(guide, p, r, 2e-3), 0.0, 1.0), x0, y0, s


# ------------------------------------------------------------------------------------------------------ the colour
def hex_rgb(c: str) -> tuple[float, float, float]:
    c = c.lstrip("#")
    return tuple(int(c[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def target_lab(color: str) -> tuple[float, float, float]:
    px = np.array([[hex_rgb(color)]], np.float32)
    l, a, b = cv2.cvtColor(px, cv2.COLOR_RGB2LAB)[0, 0]
    return float(l), float(a), float(b)


def _smooth(lo: float, hi: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - lo) / (hi - lo), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def recolour(rgb: np.ndarray, mask: np.ndarray, p: dict, mean_l: float | None) -> tuple[np.ndarray, float | None]:
    """the frame with the hair (where mask > 0) in the new colour. `mean_l` is the hair's average brightness so far (kept steady over time); the new
    average is returned. Only the box round the mask is processed."""
    ys, xs = np.nonzero(mask > 0.02)
    if len(ys) == 0: return rgb, mean_l
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    roi = rgb[y0:y1, x0:x1].astype(np.float32) / 255.0
    m = mask[y0:y1, x0:x1]
    lab = cv2.cvtColor(roi, cv2.COLOR_RGB2LAB)
    L, A, B = lab[..., 0], lab[..., 1], lab[..., 2]
    w = np.clip(m, 0, 1)
    now = float((L * w).sum() / max(1e-3, w.sum()))
    mean_l = now if mean_l is None else 0.85 * mean_l + 0.15 * now                      # steady from frame to frame: no flicker of the hair's overall brightness
    lt, at, bt = target_lab(p["color"])
    want = mean_l + (max(4.0, lt) - mean_l) * float(p["lighten"])                           # how bright the hair should be on average
    d = want - mean_l
    k = L / 100.0
    lo = L + d * ((1.0 - k * k) if d >= 0 else np.sqrt(np.clip(k, 0, 1)))                   # dark parts rise the most, the shine stays: the same strands, shadows and highlights on a lighter (or darker) base
    gain = 1.0 + 2.6 * max(0.0, d) / 60.0                                                   # dark hair carries little contrast: lifted, its strands would look like a smooth cap, so the fine detail is boosted
    if gain > 1.01:
        detail = L - cv2.GaussianBlur(L, (0, 0), 2.0)
        lo = lo + detail * (gain - 1.0) * (1.0 - k)
    lo = np.clip(lo + 30.0 * float(p["brightness"]), 0.0, 100.0)
    cf = np.clip(np.sqrt(lo / max(lt, 25.0)), 0.0, 1.15)                                    # very dark hair carries little colour
    cf = cf * (1.0 - 0.85 * float(p["keep_shine"]) * _smooth(72.0, 97.0, lo))                 # the shine stays white-ish
    A2, B2 = at * cf * float(p.get("intensity", 1.0)), bt * cf * float(p.get("intensity", 1.0))
    if p["only_grey"]:                                                                      # only grey / white strands: low colour and not dark
        grey = (1.0 - _smooth(6.0, 16.0, np.hypot(A, B))) * _smooth(30.0, 60.0, L)
        lo, A2, B2 = L + (lo - L) * grey, A + (A2 - A) * grey, B + (B2 - B) * grey
    out = cv2.cvtColor(np.dstack([lo, A2, B2]).astype(np.float32), cv2.COLOR_LAB2RGB)
    res = rgb.copy()
    res[y0:y1, x0:x1] = np.clip(out * 255.0 + 0.5, 0, 255).astype(np.uint8)
    return res, mean_l


# ------------------------------------------------------------------------------------------------------ the whole frame, and the whole clip
class HairColourer:
    def __init__(self, W: int, H: int, params: dict, segment=None, tracker_factory=None):
        self.W, self.H, self.p = W, H, params
        self.segment = segment or Segmenter()
        self.tracker = (tracker_factory or (lambda: FaceTracker(W, H, float(params.get("detection_confidence", 0.6)), hold=HOLD, smooth=0.6)))()
        self.prev_mask: np.ndarray | None = None
        self.mean_l: float | None = None
        self.frames_with_faces = 0
        self.last_boxes: list = []
        self.lost = 0

    def __call__(self, rgb: np.ndarray, prime_only: bool = False) -> tuple[np.ndarray, np.ndarray]:
        found = [t for t, _v in self.tracker.update(rgb[:, :, ::-1].copy()) if t.missed == 0]
        if prime_only: return rgb, np.zeros((self.H, self.W), np.uint8)
        found.sort(key=lambda t: -float(t.box[2] * t.box[3]))
        boxes = [t.box.copy() for t in found[:int(self.p.get("max_faces", 3))]]
        others = [t.box.copy() for t in found[int(self.p.get("max_faces", 3)):]]            # heads that are NOT coloured: their hair must not be taken for the coloured head's
        if boxes: self.last_boxes, self.lost = boxes, 0
        else:
            self.lost += 1
            if self.lost > HOLD: self.last_boxes = []
            boxes = self.last_boxes                                                          # a head not found for a moment: its last square
        hair = np.zeros((self.H, self.W), np.float32)
        for b in boxes:
            top = np.zeros((self.H, self.W), np.float32); low = np.zeros((self.H, self.W), np.float32)
            for part, lo in ((top, False), (low, True)):
                pr, x0, y0, s = hair_probability(rgb, b, self.segment, lo)
                paste_max(part, pr, x0, y0)
            np.maximum(hair, hanging_hair(top, low, int(b[1] + b[3] * 0.5)), out=hair)
        if boxes: self.frames_with_faces += 1
        if boxes: hair = grow_thin_strands(rgb, hair, float(self.p.get("thin_strands", 0.0)), boxes)
        if boxes and float(self.p.get("thin_strands", 0.0)) > 0: hair = remove_skin(rgb, hair, boxes)
        if others and boxes: hair = drop_other_heads(hair, boxes, others)
        if self.prev_mask is not None: hair = 0.7 * hair + 0.3 * self.prev_mask               # light smoothing over time (the model's edge jitters a little)
        self.prev_mask = hair
        mask = shape_mask(hair, float(self.p.get("edge", 0.0)))
        layer, self.mean_l = recolour(rgb, mask, self.p, self.mean_l)
        return layer, (np.clip(mask * float(self.p["strength"]), 0, 1) * 255 + 0.5).astype(np.uint8)


def hair_key(source: str, op, W, H, fps, start_frame, frames, edl=None) -> str:
    st = os.stat(source)
    d = [os.path.abspath(source), st.st_size, st.st_mtime_ns, W, H, round(fps, 4), start_frame, frames, sorted(op.params.items()), "hc1", _edl.key(edl)]
    return hashlib.sha1(json.dumps(d, default=str).encode()).hexdigest()[:20]


def _paths(cache_dir: str, key: str) -> tuple[Path, Path]:
    d = Path(cache_dir) / "hair"
    return d / f"hc_{key}.mkv", d / f"hc_{key}_mask.mkv"


def generate_hair(source: str, op, W: int, H: int, fps: float, start_frame: int, frames: int, cache_dir: str,
                  progress: Callable[[int, int], None] | None = None, cancel: threading.Event | None = None,
                  warmup: int = 0, edl: list | None = None, segment=None, tracker_factory=None) -> HairRef:
    out, mout = _paths(cache_dir, hair_key(source, op, W, H, fps, start_frame, frames, edl))
    with fsutil.exclusive(out):                                   # the same result requested twice at once: the second waits and reuses it
        if out.is_file() and mout.is_file():
            sd = json.loads(out.with_suffix(".json").read_text(encoding="utf-8")) if out.with_suffix(".json").is_file() else {}
            return HairRef(str(out), str(mout), start_frame, frames, sd.get("faces", 0))
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp, mtmp = out.with_suffix(".part.mkv"), mout.with_suffix(".part.mkv")
        hc = HairColourer(W, H, op.params, segment, tracker_factory)
        enc = _proc.Popen([ffmpeg_bin(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", f"{fps:g}", "-i", "-",
                           "-c:v", "libx264rgb", "-crf", "8", "-preset", "veryfast", str(tmp)], stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        menc = _proc.Popen([ffmpeg_bin(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}", "-r", f"{fps:g}", "-i", "-",
                            "-c:v", "ffv1", "-pix_fmt", "gray", str(mtmp)], stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        first = max(0, start_frame - warmup)
        warm = start_frame - first
        n = 0
        try:
            for rgb in decode(source, W, H, fps, first, frames + warm, edl):
                if cancel is not None and cancel.is_set(): raise Cancelled()
                layer, mask = hc(rgb, prime_only=n < warm)
                if n < warm: n += 1; continue                      # priming frames for the head tracker (previews only): no network run
                enc.stdin.write(np.ascontiguousarray(layer).tobytes()); menc.stdin.write(mask.tobytes())
                n += 1
                if progress: progress(n - warm, frames)
            for e in (enc, menc):
                e.stdin.close()
                if e.wait() != 0: raise RuntimeError("hair colour encode failed: " + e.stderr.read().decode(errors="replace")[-300:])
            if n - warm <= 0: raise RuntimeError("hair colour decoded no frames in this range")
            fsutil.replace(tmp, out); fsutil.replace(mtmp, mout)
            out.with_suffix(".json").write_text(json.dumps({"faces": hc.frames_with_faces}), encoding="utf-8")
            return HairRef(str(out), str(mout), start_frame, n - warm, hc.frames_with_faces)
        except BaseException:
            for e in (enc, menc):
                try: e.kill()
                except Exception: pass
            fsutil.unlink(tmp); fsutil.unlink(mtmp)
            raise
