"""Several videos on the Video track: a SEQUENCE.

A blueprint clip may name its own video with "source": "<asset id>" (a video in the Media bin). Then the Video track is a sequence of pieces of different
files. To keep every effect, analysis and export exactly as it is, the pieces are first joined into ONE video (the "timeline video"), and the engine runs
on that video as if it were the project's source, with no cuts left to apply.

* Every piece is fitted to the FIRST clip: its size (scaled to fill the frame, the overflow cropped, so there are no black bars to key), its frame rate,
  and standard video colours (BT.709). Each piece keeps its OWN sound (silence for a video without sound); the sound is joined in the same order.
* Each piece is encoded once into its own cached file (high quality, keyframe every second) and the pieces are then joined without re-encoding the picture,
  so trimming or moving one clip only redoes that clip. The sound is encoded once for the whole sequence (no gaps between pieces).
* plan() only checks the clips and works out the size and length of the timeline video (cheap: used by every validation); ensure() builds it (used by
  previews, exports and the key doctor)."""
from __future__ import annotations
import hashlib, json, os, re, subprocess, threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from . import fsutil, proc
from .blueprint import VideoInfo, ID_RE, parse_time
from .media import probe, ffmpeg_bin, MediaError
from .security import PathPolicy, PathError

VERSION = "seq2"
CRF = 12
SEQ_RE = re.compile(r"^seq_[0-9a-f]{20}$")
_PROBES: dict = {}
_LOCK = threading.Lock()


class SequenceCancelled(Exception):
    pass


@dataclass
class Piece:
    path: str
    start: float              # seconds into its own file
    frames: int               # at the sequence's frame rate
    has_audio: bool
    clip_id: str


@dataclass
class Sequence:
    pieces: list[Piece]
    width: int
    height: int
    fps: float
    path: Path                # the timeline video (built by ensure())
    segs: list[Path]
    video: VideoInfo
    crop: Any = None          # (crop, (cropped width, height), fill colour) when the frame is cropped
    infos: Any = None

    @property
    def frames(self) -> int: return sum(p.frames for p in self.pieces)


def is_multi(bp: Any) -> bool:
    """does this blueprint need the prepared timeline video: clips of several videos on the Video track, or a crop of the frame?"""
    if not isinstance(bp, dict): return False
    clips = bp.get("clips")
    return (isinstance(clips, list) and any(isinstance(c, dict) and c.get("source") for c in clips)) or bp.get("crop") is not None


def without_clips(bp: dict) -> dict:
    return {k: v for k, v in bp.items() if k not in ("clips", "crop")}


CROP_SIDES = ("top", "bottom", "left", "right")


def _even(v: float) -> int: return max(2, int(round(v / 2)) * 2)


def crop_of(bp: Any) -> tuple[dict | None, list[tuple[str, str, str]]]:
    """the frame crop of a blueprint: {"top","bottom","left","right"} as fractions of the frame (0-0.45 each), "extend" (fill the sides up to the
    output's shape) and "fill" ("auto" = the colour at the picture's outer edge, or #rrggbb)"""
    c = bp.get("crop") if isinstance(bp, dict) else None
    if c is None: return None, []
    if not isinstance(c, dict): return None, [("INVALID_STRUCTURE", "'crop' must be an object", "crop")]
    errs, out = [], {}
    for k in CROP_SIDES:
        v = c.get(k, 0)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 0.45:
            errs.append(("INVALID_PARAMETER", f"crop.{k} must be a number from 0 to 0.45 (a fraction of the frame)", f"crop.{k}")); continue
        out[k] = float(v)
    if not errs and (out["top"] + out["bottom"] > 0.9 or out["left"] + out["right"] > 0.9):
        errs.append(("INVALID_PARAMETER", "crop removes too much: opposite sides together must stay under 0.9", "crop"))
    fill = c.get("fill", "auto")
    if not (fill == "auto" or (isinstance(fill, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", fill))):
        errs.append(("INVALID_PARAMETER", "crop.fill must be 'auto' or a colour like #2e932a", "crop.fill"))
    out["extend"] = bool(c.get("extend", False)); out["fill"] = fill
    return (None if errs else out), errs


def _output_aspect(bp: dict) -> float | None:
    r = (bp.get("output") or {}).get("resolution") if isinstance(bp.get("output"), dict) else None
    m = re.fullmatch(r"(\d+)x(\d+)", r) if isinstance(r, str) else None
    if not (m and int(m.group(2))): return None
    w, h = int(m.group(1)), int(m.group(2))
    sp = bp.get("split")
    if isinstance(sp, dict):                                  # a split screen: the edited video fills only its own part of the picture
        t = sp.get("top", 0.5)
        if isinstance(t, (int, float)) and not isinstance(t, bool) and 0.2 <= t <= 0.8: h = h - max(2, int(round(h * t / 2)) * 2)
    return w / h if h else None


_EDGE: dict = {}


def _crop_vf(crop: dict, w_in: int, h_in: int) -> str:
    cw, ch = _even(w_in * (1 - crop["left"] - crop["right"])), _even(h_in * (1 - crop["top"] - crop["bottom"]))
    return f"crop={cw}:{ch}:{int(round(w_in * crop['left']))}:{int(round(h_in * crop['top']))}"


def _edge_colour(path: str, start: float, crop: dict, info) -> str:
    """the colour at the left and right edge of the cropped picture (the green of a green screen): the sides are extended with it, and the key removes them"""
    key = (os.path.abspath(path), os.stat(path).st_mtime_ns, round(start, 3), json.dumps(crop, sort_keys=True))
    with _LOCK:
        if key in _EDGE: return _EDGE[key]
    col = "#000000"
    try:
        import numpy as np
        r = proc.run([ffmpeg_bin(), "-v", "error", "-nostdin", "-ss", f"{start:.3f}", "-i", path, "-frames:v", "1",
                      "-vf", _crop_vf(crop, info.width, info.height), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, timeout=60)
        cw, ch = _even(info.width * (1 - crop["left"] - crop["right"])), _even(info.height * (1 - crop["top"] - crop["bottom"]))
        if r.returncode == 0 and len(r.stdout) >= cw * ch * 3:
            a = np.frombuffer(r.stdout[:cw * ch * 3], np.uint8).reshape(ch, cw, 3)
            edge = np.concatenate([a[:, :6].reshape(-1, 3), a[:, -6:].reshape(-1, 3)])
            m = np.median(edge, axis=0).astype(int); col = "#%02x%02x%02x" % tuple(m)
    except Exception: pass
    with _LOCK:
        _EDGE[key] = col
        if len(_EDGE) > 64: _EDGE.pop(next(iter(_EDGE)))
    return col


def _probe(path: str):
    st = os.stat(path)
    key = (os.path.abspath(path), st.st_size, st.st_mtime_ns)
    with _LOCK:
        if key in _PROBES: return _PROBES[key]
    info = probe(path)
    with _LOCK:
        _PROBES[key] = info
        if len(_PROBES) > 256: _PROBES.pop(next(iter(_PROBES)))
    return info


def plan(bp: dict, main_source: str | None, policy: PathPolicy, base_dir: Path, cache_dir: str | Path) -> tuple["Sequence | None", list[tuple[str, str, str]]]:
    """check the clips and work out the timeline video. Returns (sequence, errors); errors are (code, message, path in the blueprint)."""
    errs: list[tuple[str, str, str]] = []
    crop, cerrs = crop_of(bp)
    if cerrs: return None, cerrs
    assets: dict[str, tuple[str, str]] = {}
    for a in bp.get("assets") or []:
        if isinstance(a, dict) and isinstance(a.get("id"), str): assets[a["id"]] = (str(a.get("type", "")), str(a.get("path", "")))
    infos, raw = [], []
    for i, c in enumerate(bp.get("clips") or ([{"id": "whole", "start": 0}] if crop else [])):
        p = f"clips[{i}]"
        if not isinstance(c, dict): errs.append(("INVALID_STRUCTURE", f"{p} must be an object", p)); continue
        cid = c.get("id")
        if not isinstance(cid, str) or not ID_RE.match(cid): errs.append(("INVALID_ID", f"{p}.id missing or invalid", p)); continue
        src = c.get("source")
        if src:
            if not isinstance(src, str) or src not in assets:
                errs.append(("UNKNOWN_ASSET", f"Clip '{cid}' uses '{src}', which is not in the project's media", f"{p}.source")); continue
            atype, apath = assets[src]
            if atype != "video": errs.append(("ASSET_TYPE_MISMATCH", f"Clip '{cid}': '{src}' is a {atype}, a clip needs a video", f"{p}.source")); continue
            try: path = str(policy.resolve(apath, base_dir))
            except PathError as e: errs.append(("UNSAFE_PATH", f"Clip '{cid}': {e}", f"{p}.source")); continue
        else:
            if not main_source: errs.append(("BAD_SOURCE", f"Clip '{cid}' uses the project's video, and the project has none", p)); continue
            path = main_source
        if not Path(path).is_file(): errs.append(("MISSING_ASSET", f"Clip '{cid}': the video is missing ({Path(path).name})", p)); continue
        try: info = _probe(path)
        except MediaError as e: errs.append(("BAD_SOURCE", f"Clip '{cid}': {e}", p)); continue
        try:
            cs = parse_time(c.get("start", 0))
            ce = info.duration if c.get("end") is None else parse_time(c["end"])
        except ValueError as e: errs.append(("INVALID_TIMESTAMP", f"Clip '{cid}': {e}", p)); continue
        if cs >= info.duration: errs.append(("TIME_OUT_OF_RANGE", f"Clip '{cid}' starts at {cs:g}s, after the end of its video ({info.duration:.3f}s)", f"{p}.start")); continue
        ce = min(ce, info.duration)
        if ce <= cs: errs.append(("INVALID_TIMESTAMP", f"Clip '{cid}': the end must be after the start", p)); continue
        infos.append(info); raw.append((cid, path, cs, ce, info))
    if errs or not raw: return None, errs or [("EMPTY_TIMELINE", "The Video track has no clips", "clips")]
    first = raw[0][4]
    fps = round(float(first.fps), 3)
    W, H = max(2, first.width // 2 * 2), max(2, first.height // 2 * 2)
    inner = None; fill = "#000000"
    if crop:
        cw, ch = _even(first.width * (1 - crop["left"] - crop["right"])), _even(first.height * (1 - crop["top"] - crop["bottom"]))
        inner = (cw, ch); W, H = cw, ch
        asp = _output_aspect(bp) if crop["extend"] else None
        if asp:
            if cw / ch < asp: W = _even(ch * asp)
            else: H = _even(cw / asp)
        if W != cw or H != ch:
            fill = crop["fill"] if crop["fill"] != "auto" else _edge_colour(raw[0][1], raw[0][2], crop, first)
    pieces = [Piece(path, cs, max(1, round((ce - cs) * fps)), info.has_audio, cid) for cid, path, cs, ce, info in raw]
    crop_key = [crop, inner, fill] if crop else None
    d = Path(cache_dir) / "sequence"
    segs, keys = [], []
    for pc in pieces:
        st = os.stat(pc.path)
        k = hashlib.sha1(json.dumps([os.path.abspath(pc.path), st.st_size, st.st_mtime_ns, round(pc.start, 6), pc.frames, W, H, fps, pc.has_audio, VERSION, crop_key]).encode()).hexdigest()[:20]
        keys.append(k); segs.append(d / f"seg_{k}.mkv")
    key = hashlib.sha1(json.dumps([keys, VERSION]).encode()).hexdigest()[:20]
    total = sum(pc.frames for pc in pieces)
    video = VideoInfo(duration=total / fps, fps=fps, width=W, height=H, has_audio=True, codec="h264", color_space="bt709", color_range="tv")
    seq = Sequence(pieces, W, H, fps, d / f"seq_{key}.mp4", segs, video)
    seq.crop = (crop, inner, fill) if crop else None
    seq.infos = [r[4] for r in raw]
    return seq, []


def _encode_piece(seq: Sequence, pc: Piece, out: Path, idx: int = 0) -> None:
    dur = pc.frames / seq.fps
    if seq.crop:
        crop, (cw, ch), fill = seq.crop
        info = seq.infos[idx]
        vf = (f"fps={seq.fps:g},{_crop_vf(crop, info.width, info.height)},scale={cw}:{ch}:force_original_aspect_ratio=decrease:flags=lanczos:out_color_matrix=bt709:out_range=tv,"
              f"pad={seq.width}:{seq.height}:(ow-iw)/2:(oh-ih)/2:color={fill.replace('#', '0x')},setsar=1,format=yuv420p")
    else:
        vf = (f"fps={seq.fps:g},scale={seq.width}:{seq.height}:force_original_aspect_ratio=increase:flags=lanczos:out_color_matrix=bt709:out_range=tv,"
              f"crop={seq.width}:{seq.height},setsar=1,format=yuv420p")
    args = [ffmpeg_bin(), "-v", "error", "-nostdin", "-y", "-ss", f"{pc.start:.6f}", "-i", pc.path]
    if pc.has_audio: amap, af = ["-map", "0:a:0"], ["-af", "aresample=48000,apad"]
    else: args += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]; amap, af = ["-map", "1:a:0"], []
    args += ["-map", "0:v:0", *amap, "-vf", vf, *af, "-frames:v", str(pc.frames), "-t", f"{dur:.6f}",
             "-c:v", "libx264", "-preset", "superfast", "-crf", str(CRF), "-g", str(max(1, round(seq.fps))), "-pix_fmt", "yuv420p",
             "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
             "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", str(out)]
    r = proc.run(args, capture_output=True, timeout=3600)
    if r.returncode != 0 or not out.is_file(): raise RuntimeError(f"could not prepare clip '{pc.clip_id}': " + r.stderr.decode(errors="replace")[-300:])


def ensure(seq: Sequence, progress: Callable[[int, int], None] | None = None, cancel: threading.Event | None = None) -> str:
    """build the timeline video (and the pieces it needs) unless it is already there; returns its path"""
    seq.path.parent.mkdir(parents=True, exist_ok=True)
    with fsutil.exclusive(seq.path):
        if seq.path.is_file(): return str(seq.path)
        for i, (pc, seg) in enumerate(zip(seq.pieces, seq.segs)):
            if cancel is not None and cancel.is_set(): raise SequenceCancelled()
            with fsutil.exclusive(seg):
                if not seg.is_file():
                    tmp = seg.with_suffix(".part.mkv")
                    try:
                        _encode_piece(seq, pc, tmp, i); fsutil.replace(tmp, seg)
                    finally:
                        fsutil.unlink(tmp)
            if progress: progress(i + 1, len(seq.pieces))
        lst = seq.path.with_suffix(".txt")
        lst.write_text("".join("file '" + str(s).replace("'", "'\\''") + "'\n" for s in seq.segs), encoding="utf-8")
        tmp = seq.path.with_suffix(".part.mp4")
        r = proc.run([ffmpeg_bin(), "-v", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", str(lst),
                      "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(tmp)],
                     capture_output=True, timeout=3600)
        try:
            if r.returncode != 0 or not tmp.is_file(): raise RuntimeError("could not join the clips: " + r.stderr.decode(errors="replace")[-300:])
            fsutil.replace(tmp, seq.path)
        finally:
            fsutil.unlink(tmp); fsutil.unlink(lst)
    return str(seq.path)
