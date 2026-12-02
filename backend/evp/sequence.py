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

VERSION = "seq1"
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

    @property
    def frames(self) -> int: return sum(p.frames for p in self.pieces)


def is_multi(bp: Any) -> bool:
    """does this blueprint put more than the project's own video on the Video track?"""
    clips = bp.get("clips") if isinstance(bp, dict) else None
    return isinstance(clips, list) and any(isinstance(c, dict) and c.get("source") for c in clips)


def without_clips(bp: dict) -> dict:
    return {k: v for k, v in bp.items() if k != "clips"}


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
    assets: dict[str, tuple[str, str]] = {}
    for a in bp.get("assets") or []:
        if isinstance(a, dict) and isinstance(a.get("id"), str): assets[a["id"]] = (str(a.get("type", "")), str(a.get("path", "")))
    infos, raw = [], []
    for i, c in enumerate(bp.get("clips") or []):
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
    W, H, fps = max(2, first.width // 2 * 2), max(2, first.height // 2 * 2), round(float(first.fps), 3)
    pieces = [Piece(path, cs, max(1, round((ce - cs) * fps)), info.has_audio, cid) for cid, path, cs, ce, info in raw]
    d = Path(cache_dir) / "sequence"
    segs, keys = [], []
    for pc in pieces:
        st = os.stat(pc.path)
        k = hashlib.sha1(json.dumps([os.path.abspath(pc.path), st.st_size, st.st_mtime_ns, round(pc.start, 6), pc.frames, W, H, fps, pc.has_audio, VERSION]).encode()).hexdigest()[:20]
        keys.append(k); segs.append(d / f"seg_{k}.mkv")
    key = hashlib.sha1(json.dumps([keys, VERSION]).encode()).hexdigest()[:20]
    total = sum(pc.frames for pc in pieces)
    video = VideoInfo(duration=total / fps, fps=fps, width=W, height=H, has_audio=True, codec="h264", color_space="bt709", color_range="tv")
    return Sequence(pieces, W, H, fps, d / f"seq_{key}.mp4", segs, video), []


def _encode_piece(seq: Sequence, pc: Piece, out: Path) -> None:
    dur = pc.frames / seq.fps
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
                        _encode_piece(seq, pc, tmp); fsutil.replace(tmp, seg)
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
