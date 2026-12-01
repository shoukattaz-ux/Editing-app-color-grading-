// End-to-end: adding a second object from the Import menu, seeing it on the picture, dragging and resizing it, the Properties card.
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
    // a background first (the object lives in its scene), by pasting a small blueprint
    const bpj = { blueprint_version: "1.0", operations: [
      { id: "k", type: "background_removal", start: 0, parameters: { mode: "chroma", spill_suppression: false } },
      { id: "r", type: "background_replacement", start: 0, depends_on: ["k"], parameters: { color: "#303030" } }] };
    await page.click("button[aria-label=Blueprint]"); await page.fill("textarea.bp-text", JSON.stringify(bpj)); await page.click(".side >> text=Execute Blueprint");
    await page.waitForTimeout(1500);
    await page.click("button:has-text('Import')"); await page.click(".menu >> text=Second object");
    await page.fill('input[placeholder="Full path"]', obj); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline .clip.layerclip", { timeout: 20000 });
    await page.waitForTimeout(1200);
    let lay = (await ops()).find(o => o.type === "layer");
    check(!!lay && /^assets\//.test((await bpNow()).assets.find(x => x.id === lay.parameters.asset_id).path), "Import > Second object adds a layer that uses the imported file", JSON.stringify(lay && lay.parameters));
    check(lay && Array.isArray(lay.depends_on) && lay.depends_on[0] === "r", "it is placed in the scene of the background");
    await page.waitForSelector("[aria-label='Second object: drag to move']", { timeout: 15000 });
    check(true, "the object has a box on the picture (it is selected)");
    check(await page.locator(".layercard").count() === 1, "the Properties panel shows the Second object card");
    const x0 = lay.parameters.x ?? 0;
    // drag the box sideways
    const box = await page.locator("[aria-label='Second object: drag to move']").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 6, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(1200);
    lay = (await ops()).find(o => o.type === "layer");
    check((lay.parameters.x ?? 0) > x0 + 0.03, "dragging the box moves the object (x grows)", `${x0} -> ${lay.parameters.x}`);
    // resize from a corner
    const s0 = lay.parameters.scale ?? 0.5;
    const h = await page.locator("[aria-label='Resize the object (ne)']").boundingBox();
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await page.mouse.down(); await page.mouse.move(h.x + h.width / 2 + 50, h.y + h.height / 2 - 40, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(1200);
    lay = (await ops()).find(o => o.type === "layer");
    check((lay.parameters.scale ?? 0.5) > s0 * 1.1, "dragging a corner makes the object bigger", `${s0} -> ${lay.parameters.scale}`);
    // a motion path: animate x, then drag the object at another time: a keyframe is made there
    await page.click(".timeline .clip.layerclip");
    const xrow = page.locator(".pc").filter({ has: page.locator("label.fl", { hasText: /^X\b/ }) }).first();
    await xrow.locator(".kfb.clock").click(); await page.waitForTimeout(800);
    lay = (await ops()).find(o => o.type === "layer");
    check(lay.keyframes && lay.keyframes.x && lay.keyframes.x.length === 1, "the stopwatch on X starts animating the object (one keyframe)", JSON.stringify(lay.keyframes));
    const ruler = await page.locator(".ruler").boundingBox();
    await page.mouse.click(ruler.x + ruler.width * 0.5, ruler.y + 8); await page.waitForTimeout(600);
    const bx = await page.locator("[aria-label='Second object: drag to move']").boundingBox();
    await page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2); await page.mouse.down(); await page.mouse.move(bx.x + bx.width / 2 + 80, bx.y + bx.height / 2, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(1200);
    lay = (await ops()).find(o => o.type === "layer");
    check(lay.keyframes.x.length === 2 && lay.keyframes.x[1].time > 0.3 && lay.keyframes.x[1].value > lay.keyframes.x[0].value + 0.03, "dragging the object at another time adds a keyframe there (a motion path)", JSON.stringify(lay.keyframes.x));
    // the Properties card: add a grade for this object
    await page.click(".layercard >> text=Add a colour grade for this object"); await page.waitForTimeout(1000);
    check((await ops()).some(o => o.type === "color_grading" && o.parameters && o.parameters.layer_id === lay.id), "the card's button adds a grade for this object");
    // follow the head: the button turns it on at the playhead; the keyframe warning shows; Stop turns it off
    await page.click(".timeline .clip.layerclip");
    await page.click(".followhead >> text=Fix to the head at the playhead"); await page.waitForTimeout(2500);
    lay = (await ops()).find(o => o.type === "layer");
    check(lay.parameters.follow_head === true && lay.parameters.follow_at > 0.3, "'Fix to the head at the playhead' turns following on at the playhead time", JSON.stringify([lay.parameters.follow_head, lay.parameters.follow_at]));
    check(await page.locator(".followhead .issue.warning").count() === 1, "the card warns that the x keyframes are ignored while following");
    await page.click(".followhead button:has-text(\"Make it look natural\")"); await page.waitForTimeout(3500);
    lay = (await ops()).find(o => o.type === "layer");
    check(lay.parameters.hide_hair > 0 && lay.parameters.head_shadow > 0 && lay.parameters.hairline_blend > 0, "'Make it look natural' sets hide hair, forehead shadow and soft hairline", JSON.stringify(lay.parameters));
    check(await page.locator(".viewslist").count() === 1 && await page.locator(".viewslist >> text=Add a view picture").count() === 1, "the card offers views for head turns while following");
    await page.click(".followhead >> text=Stop following"); await page.waitForTimeout(2500);
    lay = (await ops()).find(o => o.type === "layer");
    check(!lay.parameters.follow_head, "Stop following turns it off");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall layers-ui checks passed");
})().catch(e => { console.error(e); process.exit(1); });
