"""One-file projects (.evpack): everything travels in one file, opens as an editable project, and a hostile file cannot write outside its folder."""
import json, zipfile
import pytest
from fastapi.testclient import TestClient
from evp.server import create_app
from evp import pack

H = {"x-evp-token": "tok"}


@pytest.fixture
def proj(tmp_path, media):
    c = TestClient(create_app("tok", str(tmp_path / "data")))
    assert c.post("/api/project/new", headers=H, json={"parent": str(tmp_path / "p"), "name": "Pk", "source": media["video"]}).status_code == 200
    a = c.post("/api/project/asset", headers=H, json={"path": media["bg"]}).json()["path"]
    bp = {"blueprint_version": "1.0", "assets": [{"id": "room", "type": "image", "path": a}],
          "operations": [{"id": "k", "type": "background_removal", "start": 0, "parameters": {"mode": "chroma"}},
                         {"id": "bg", "type": "background_replacement", "start": 0, "depends_on": ["k"], "parameters": {"asset_id": "room"}},
                         {"id": "cg", "type": "color_grading", "start": 0, "parameters": {"contrast": 1.2}}]}
    assert c.put("/api/project/blueprint", headers=H, json={"blueprint": bp}).status_code == 200
    return c, bp, tmp_path


def test_round_trip_keeps_every_effect_and_the_files(proj, monkeypatch):
    c, bp, tmp = proj
    r = c.post("/api/project/pack", headers=H, json={"path": str(tmp / "out" / "shark")}); assert r.status_code == 200, r.text
    f = tmp / "out" / "shark.evpack"
    assert f.is_file() and r.json()["files"] == 2 and r.json()["missing"] == []
    with zipfile.ZipFile(f) as z: names = z.namelist()
    assert "manifest.json" in names and "project.json" in names and any(n.startswith("source/") for n in names) and any(n.startswith("assets/") for n in names)
    monkeypatch.setenv("EVP_PROJECTS_DIR", str(tmp / "elsewhere"))
    c2 = TestClient(create_app("tok", str(tmp / "data2")))
    j = c2.post("/api/project/unpack", headers=H, json={"path": str(f)}); assert j.status_code == 200, j.text
    st = j.json()
    ops = st["blueprint"]["operations"]
    assert [o["id"] for o in ops] == ["k", "bg", "cg"] and ops[2]["parameters"]["contrast"] == 1.2
    assert st["missing"] == {"source": None, "assets": []}                              # the video and the picture came along
    assert st["video"]["width"] > 0
    v = c2.post("/api/blueprint/validate", headers=H, json={"blueprint": st["blueprint"]}).json()
    assert v["ok"], v["errors"]
    r = c2.post("/api/preview/frame", headers=H, json={"blueprint": st["blueprint"], "t": 0.5}); assert r.status_code == 200      # and it renders


def test_unpacking_twice_makes_two_projects_and_replaces_nothing(proj, monkeypatch):
    c, _, tmp = proj
    c.post("/api/project/pack", headers=H, json={"path": str(tmp / "a.evpack")})
    monkeypatch.setenv("EVP_PROJECTS_DIR", str(tmp / "pp"))
    c2 = TestClient(create_app("tok", str(tmp / "d2")))
    r1 = c2.post("/api/project/unpack", headers=H, json={"path": str(tmp / "a.evpack")}).json()
    r2 = c2.post("/api/project/unpack", headers=H, json={"path": str(tmp / "a.evpack")}).json()
    assert r1["path"] != r2["path"]


def test_packing_never_overwrites_a_file(proj):
    c, _, tmp = proj
    assert c.post("/api/project/pack", headers=H, json={"path": str(tmp / "x.evpack")}).status_code == 200
    assert c.post("/api/project/pack", headers=H, json={"path": str(tmp / "x.evpack")}).status_code == 409


def test_a_missing_picture_is_reported_not_hidden(proj):
    c, bp, tmp = proj
    import os
    for f in (tmp / "p").rglob("assets/*"):
        if f.suffix == ".png": os.remove(f)
    r = c.post("/api/project/pack", headers=H, json={"path": str(tmp / "m.evpack")}).json()
    assert r["missing"]


def make(path, entries):
    with zipfile.ZipFile(path, "w") as z:
        for n, d in entries: z.writestr(n, d)


GOOD = json.dumps({"format": "evpack", "version": 1})
PJ = json.dumps({"name": "Evil", "blueprint": {"blueprint_version": "1.0", "assets": [], "operations": []}, "source": {"path": None}})


@pytest.mark.parametrize("bad", ["../evil.txt", "/etc/evil", "assets/../../evil", "assets/sub/x.png", "assets\\x.png", "other/x", "C:/x.png"])
def test_hostile_entries_are_refused(tmp_path, bad):
    f = tmp_path / "bad.evpack"
    make(f, [("manifest.json", GOOD), ("project.json", PJ), (bad, b"x")])
    with pytest.raises(pack.PackError): pack.unpack(f, tmp_path / "out")
    assert not (tmp_path / "evil.txt").exists() and not list((tmp_path / "out").glob("*")) if (tmp_path / "out").exists() else True


@pytest.mark.parametrize("entries", [
    [("project.json", PJ)],
    [("manifest.json", "nope"), ("project.json", PJ)],
    [("manifest.json", json.dumps({"format": "other", "version": 1})), ("project.json", PJ)],
    [("manifest.json", json.dumps({"format": "evpack", "version": 99})), ("project.json", PJ)],
    [("manifest.json", GOOD), ("project.json", "{not json")],
    [("manifest.json", GOOD), ("project.json", json.dumps({"name": "x"}))],
])
def test_broken_files_are_refused_and_leave_no_project(tmp_path, entries):
    f = tmp_path / "b.evpack"; make(f, entries)
    with pytest.raises(pack.PackError): pack.unpack(f, tmp_path / "out")
    assert not (tmp_path / "out").exists() or not list((tmp_path / "out").glob("*.evproj"))


def test_a_file_that_is_not_a_zip_is_refused(tmp_path):
    f = tmp_path / "t.evpack"; f.write_text("hello")
    with pytest.raises(pack.PackError): pack.unpack(f, tmp_path / "out")
