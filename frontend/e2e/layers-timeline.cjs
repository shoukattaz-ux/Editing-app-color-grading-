// End-to-end: second objects (layers): the Objects track, grades aimed at an object shown under its clip, expand / collapse, right-click menus, link / copy / independent.
const { chromium } = require("playwright");
const { spawn, execFileSync } = require("child_process");
const http = require("http"), fs = require("fs"), path = require("path"), os = require("os");
const ROOT = path.resolve(__dirname, "..", ".."), DIST = path.join(ROOT, "frontend", "dist"), BACKEND = path.join(ROOT, "backend");
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra ? "  (" + extra + ")" : ""}`); if (!ok) failures++; };
const startBackend = (dataDir) => new Promise((resolve, reject) => {
  const proc = spawn(process.env.EVP_PYTHON || "python3", ["-m", "evp.server", "--data-dir", dataDir], { cwd: BACKEND });
  let buf = ""; proc.stdout.on("data", d => { buf += d; const nl = buf.indexOf("\n"); if (nl >= 0) { try { resolve({ proc, ...JSON.parse(buf.slice(0, nl)) }); } catch (e) { reject(e); } } });
  proc.on("exit", c => reject(new Error("backend exited " + c))); setTimeout(() => reject(new Error("backend did not start")), 20000);
});
const serveDist = () => { const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const srv = http.createServer((q, r) => { const f = path.join(DIST, q.url.split("?")[0] === "/" ? "index.html" : q.url.split("?")[0]); fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" }); r.end(d); } }); });
  return new Promise(res => srv.listen(0, "127.0.0.1", () => res(srv))); };

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-lay-")), shot = path.join(work, "gs.mp4"), obj = path.join(work, "dino.png");
  execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; make_greenscreen(${JSON.stringify(shot)}, 2, size="640x360")`]);
  execFileSync(process.env.EVP_FFMPEG || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x00ff00:s=320x180,drawbox=x=110:y=50:w=100:h=90:color=red:t=fill", "-frames:v", "1", obj]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const bpNow = async () => (await (await fetch(`${base}/api/project`, { headers: H })).json()).blueprint;
  const ops = async () => (await bpNow()).operations;
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', shot); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    const a = await (await fetch(`${base}/api/project/asset`, { method: "POST", headers: H, body: JSON.stringify({ path: obj }) })).json();
    const bpj = { blueprint_version: "1.0", assets: [{ id: "dino", type: "image", path: a.path }], operations: [
      { id: "k", type: "background_removal", start: 0, parameters: { mode: "chroma", spill_suppression: false } },
      { id: "r", type: "background_replacement", start: 0, depends_on: ["k"], parameters: { color: "#303030" } },
      { id: "o", type: "layer", start: 0, depends_on: ["r"], parameters: { asset_id: "dino", scale: 0.4, x: -0.3 } },
      { id: "main", type: "color_grading", start: 0, parameters: { apply_to: "subject", contrast: 1.2 } }] };
    await page.click("button[aria-label=Blueprint]"); await page.fill("textarea.bp-text", JSON.stringify(bpj)); await page.click(".side >> text=Execute Blueprint");
    await page.waitForSelector(".timeline .clip.layerclip", { timeout: 20000 });
    check(await page.locator(".tl-label", { hasText: "Objects" }).count() === 1, "the timeline has an Objects track");
    check(await page.locator(".timeline .clip.layerclip").count() === 1, "the second object is a clip on it");
    // 1) a grade for the object: right-click > Add a colour grade to this object
    await page.click(".timeline .clip.layerclip", { button: "right" });
    await page.click(".ctxmenu >> text=Add a colour grade to this object"); await page.waitForTimeout(900);
    let g = (await ops()).filter(o => o.type === "color_grading" && o.parameters && o.parameters.layer_id === "o");
    check(g.length === 1, "right-click > 'Add a colour grade to this object' adds a grade aimed at it", String(g.length));
    check(await page.locator(".timeline .clip.child").count() === 1, "the grade is shown as a child clip under the object (the track expanded)");
    check(await page.locator(".timeline .clip.op:not(.child):not(.layerclip)", { hasText: "Colour grade" }).count() === 0, "it is not also in the Effects track");
    // 2) collapse / expand
    await page.click(".timeline .clip.layerclip", { button: "right" }); await page.click(".ctxmenu >> text=Collapse effects"); await page.waitForTimeout(300);
    check(await page.locator(".timeline .clip.child").count() === 0, "'Collapse effects' hides the child clips");
    check(/\+1/.test(await page.locator(".timeline .clip.layerclip").innerText()), "a collapsed object shows how many effects it has (+1)");
    await page.click(".timeline .clip.layerclip .clip-exp"); await page.waitForTimeout(300);
    check(await page.locator(".timeline .clip.child").count() === 1, "the little arrow on the clip expands them again");
    // 3) same grade as the main subject's grade (a link)
    await page.click(".timeline .clip.layerclip", { button: "right" });
    await page.click(".ctxmenu >> text=Same grade as: Color Grading (main subject)"); await page.waitForTimeout(900);
    g = (await ops()).filter(o => o.type === "color_grading" && o.parameters && o.parameters.same_as === "main");
    check(g.length === 1 && g[0].parameters.layer_id === "o", "'Same grade as: ... (main subject)' adds a linked grade for the object", JSON.stringify(g.map(x => x.parameters)));
    check(await page.locator(".timeline .clip.child").count() === 2, "both grades are shown under the object");
    // 4) from the main grade: also apply to the object / the background
    await page.click(".timeline .clip.op:not(.child):has-text('Color Grading')", { button: "right" });
    const menu = await page.locator(".ctxmenu").innerText();
    check(/Also apply to: the background/.test(menu) && /Also apply to: /.test(menu), "the main grade's menu offers 'Also apply to: the background'", menu.replace(/\n/g, " | ").slice(0, 160));
    await page.click(".ctxmenu >> text=Also apply to: the background"); await page.waitForTimeout(900);
    g = (await ops()).filter(o => o.type === "color_grading" && o.parameters && o.parameters.apply_to === "background" && o.parameters.same_as === "main");
    check(g.length === 1, "a linked grade for the background was added");
    // 5) make independent
    await page.locator(".timeline .clip.child", { hasText: "same as another" }).click({ button: "right" });
    await page.click(".ctxmenu >> text=Make independent"); await page.waitForTimeout(900);
    check(!(await ops()).some(o => o.parameters && o.parameters.layer_id === "o" && o.parameters.same_as), "'Make independent' removes the link and keeps the settings", JSON.stringify((await ops()).filter(o => o.parameters && o.parameters.layer_id === "o").map(o => o.parameters)));
    // 6) delete the object with its effects
    await page.click(".timeline .clip.layerclip", { button: "right" }); await page.click(".ctxmenu >> text=Delete object and its effects"); await page.waitForTimeout(900);
    const left = await ops();
    check(!left.some(o => o.type === "layer") && !left.some(o => o.parameters && o.parameters.layer_id), "deleting the object also deletes the grades aimed at it");
    check(left.some(o => o.id === "main"), "the main grade is still there");
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall layers-timeline checks passed");
})().catch(e => { console.error(e); process.exit(1); });
