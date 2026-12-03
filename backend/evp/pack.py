"""One-file projects (.evpack): the video, the pictures/videos/LUTs the effects use, and the whole timeline of effects in a single file.

pack()   writes a project into one .evpack (a zip): manifest.json, project.json (the editable timeline), source/<video>, assets/<files>.
         Paths inside are relative, so the file works on any computer. The caches (previews, analyses) are not included: they are rebuilt.
unpack() makes a NEW project folder from an .evpack and returns it, ready to open: nothing already on the disk is overwritten.

An .evpack is treated as untrusted (it may come from anyone): only the exact layout above is accepted, names are single plain file names (no folders, no
'..', no absolute paths), the size is limited, and only the timeline, the name and the view state are read from project.json.
"""
from __future__ import annotations
import json, os, re, shutil, time, zipfile
from pathlib import Path

from .project import Project, ProjectError, safe_name

EXT = ".evpack"
FORMAT = "evpack"
VERSION = 1
MAX_TOTAL = 40 * 1024 ** 3                    # a project with an hour of 4K can be big; more than this is not a project
MAX_JSON = 20 * 1024 ** 2
_NAME_RE = re.compile(r"^[A-Za-z0-9 _.\-()]{1,120}$")


class PackError(ProjectError):
    pass


def _plain(name: str) -> str:
    """a file name that is safe as a single entry in a folder"""
    n = re.sub(r"[^A-Za-z0-9 _.\-()]", "_", Path(name).name).strip(" .")[:120]
    return n or "file"


def _unique(used: set[str], name: str) -> str:
    stem, suf = os.path.splitext(name)
    out, i = name, 1
    while out.lower() in used:
        i += 1; out = f"{stem}_{i}{suf}"
    used.add(out.lower())
    return out


def _resolve(p: Project, path: str) -> Path:
    c = Path(path)
    return c if c.is_absolute() else p.root / c


def pack(p: Project, out: str | Path) -> dict:
    """write the project (as it is NOW, saved or not) into one file; returns {"path", "size", "files", "missing"}"""
    out = Path(out)
    if out.suffix.lower() != EXT: out = out.with_name(out.name + EXT)
    out.parent.mkdir(parents=True, exist_ok=True)
    data = json.loads(json.dumps(p.data))
    bp = data.get("blueprint") or {}
    used_a: set[str] = set(); files: list[tuple[Path, str]] = []; missing: list[str] = []
    for a in bp.get("assets") or []:
        if not isinstance(a, dict) or not isinstance(a.get("path"), str) or not a["path"]: continue
        src = _resolve(p, a["path"])
        if not src.is_file(): missing.append(a["path"]); continue
        arc = _unique(used_a, _plain(src.name))
        files.append((src, "assets/" + arc)); a["path"] = "assets/" + arc
    src_path = (data.get("source") or {}).get("path")
    source_arc = None
    if src_path:
        sp = _resolve(p, src_path)
        if sp.is_file():
            source_arc = "source/" + _plain(sp.name); files.append((sp, source_arc))
        else: missing.append(src_path)
    keep = {"name": data.get("name") or "Project", "blueprint": bp, "ui": data.get("ui") or {}, "source": {"path": source_arc}}
    if data.get("photo"): keep["photo_note"] = "a photo project: its picture is stored as the one-second clip in source/"
    manifest = {"format": FORMAT, "version": VERSION, "name": keep["name"], "created": time.time(), "files": len(files)}
    tmp = out.with_name(out.name + ".part")
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED, allowZip64=True) as z:      # video is already compressed: storing is fast and not larger
            z.writestr("manifest.json", json.dumps(manifest, indent=2))
            z.writestr("project.json", json.dumps(keep, indent=2), compress_type=zipfile.ZIP_DEFLATED)
            for f, arc in files: z.write(f, arc)
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    return {"path": str(out), "size": out.stat().st_size, "files": len(files), "missing": missing}


def _check(z: zipfile.ZipFile) -> tuple[dict, list[zipfile.ZipInfo]]:
    infos = z.infolist()
    total, seen = 0, set()
    for i in infos:
        n = i.filename
        if i.is_dir(): raise PackError(f"Not a valid project file: it contains a folder entry ({n!r})")
        if "\\" in n or n.startswith("/") or ".." in n.split("/") or ":" in n: raise PackError(f"Not a safe project file: unsafe name {n!r}")
        parts = n.split("/")
        ok = (n in ("manifest.json", "project.json")) or (len(parts) == 2 and parts[0] in ("assets", "source") and bool(_NAME_RE.match(parts[1])))
        if not ok: raise PackError(f"Not a valid project file: unexpected entry {n!r}")
        if n.lower() in seen: raise PackError(f"Not a valid project file: {n!r} appears twice")
        seen.add(n.lower()); total += i.file_size
        if n in ("manifest.json", "project.json") and i.file_size > MAX_JSON: raise PackError(f"{n} is too large")
    if total > MAX_TOTAL: raise PackError("The project file is too large")
    if "manifest.json" not in seen or "project.json" not in seen: raise PackError("Not a project file: manifest.json / project.json missing")
    try: man = json.loads(z.read("manifest.json"))
    except (json.JSONDecodeError, UnicodeDecodeError): raise PackError("Not a project file: manifest.json is damaged")
    if not isinstance(man, dict) or man.get("format") != FORMAT: raise PackError("Not an editing-app project file")
    if int(man.get("version", 0)) > VERSION: raise PackError("This project file was made by a newer version of the app")
    return man, infos


def _extract(z: zipfile.ZipFile, info: zipfile.ZipInfo, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with z.open(info) as r, open(dest, "xb") as w:           # 'x': never overwrites
        shutil.copyfileobj(r, w, 1024 * 1024)


def unpack(pack_file: str | Path, parent: str | Path, name: str | None = None) -> Project:
    """a new project folder from an .evpack; the name is made unique, so nothing on the disk is replaced"""
    pf = Path(pack_file)
    if not pf.is_file(): raise PackError(f"File not found: {pf}")
    try: z = zipfile.ZipFile(pf)
    except zipfile.BadZipFile: raise PackError("This is not a project file (it is not readable as one)")
    with z:
        _man, infos = _check(z)
        try: d = json.loads(z.read("project.json"))
        except (json.JSONDecodeError, UnicodeDecodeError): raise PackError("project.json inside the file is damaged")
        if not isinstance(d, dict) or not isinstance(d.get("blueprint"), dict): raise PackError("project.json has no timeline")
        base = safe_name(name or str(d.get("name") or pf.stem))
        nm, n = base, 1
        parent = Path(parent)
        while (parent / (safe_name(nm) + ".evproj")).exists() and n < 500:
            n += 1; nm = f"{base} {n}"
        proj = Project.create(parent, nm)
        try:
            by = {i.filename: i for i in infos}
            for i in infos:
                if i.filename.startswith("assets/"): _extract(z, i, proj.root / i.filename)
                elif i.filename.startswith("source/"): _extract(z, i, proj.root / i.filename)
            bp = d["blueprint"]
            src = (d.get("source") or {}).get("path")
            proj.data["blueprint"] = bp
            if isinstance(d.get("ui"), dict): proj.data["ui"] = d["ui"]
            proj.data["name"] = nm
            if isinstance(src, str) and src in by: proj.data["source"] = {"path": str((proj.root / src).resolve())}
            proj.save(snapshot=False)
        except Exception:
            shutil.rmtree(proj.root, ignore_errors=True)
            raise
    return proj
