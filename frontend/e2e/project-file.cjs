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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-pack-")), shot = path.join(work, "talk.mp4");
  execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; make_greenscreen(${JSON.stringify(shot)}, 1.5)`]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const proj = async (b) => (await (await fetch(`${b.base}/api/project`, { headers: b.H })).json());
  let be2 = null, page2 = null;
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', shot); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    await page.click("button[aria-label='Remove the green screen from all clips']").catch(() => {});
    await page.waitForTimeout(1500);
    await page.keyboard.press("Escape"); await page.waitForTimeout(300);
    const card = page.locator(".crop-card"); check(await card.count() === 1, "the Crop card is in the Output settings");
    await card.locator("summary").click();
    const top = card.locator("input[aria-label='Crop Top']");
    await top.focus(); for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight"); await page.waitForTimeout(1500);
    const p1 = await proj({ base, H });
    check(p1.blueprint.crop && Math.abs(p1.blueprint.crop.top - 0.1) < 0.011, "the slider writes the crop into the timeline", JSON.stringify(p1.blueprint.crop));
    // save everything as ONE file
    await page.click("button:has-text('Project file')"); await page.waitForSelector('input[placeholder="Full path"]');
    await page.fill('input[placeholder="Full path"]', work); await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    const packs = fs.readdirSync(work).filter(f => f.endsWith(".evpack"));
    check(packs.length === 1, "the Project file button writes one .evpack", packs.join(","));
    // a fresh app (another backend, nothing in common) opens it
    be2 = await startBackend(path.join(work, "data2"));
    const H2 = { "x-evp-token": be2.token, "content-type": "application/json" }, base2 = `http://127.0.0.1:${be2.port}`;
    page2 = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); page2.on("pageerror", e => errs.push(e.message));
    await page2.goto(`http://127.0.0.1:${web.address().port}/?port=${be2.port}&token=${be2.token}`);
    await page2.waitForSelector(".drop"); await page2.click("button:has-text('Open project file')");
    await page2.fill('input[placeholder="Full path"]', path.join(work, packs[0])); await page2.keyboard.press("Enter");
    await page2.waitForSelector(".timeline", { timeout: 20000 });
    const p2 = await proj({ base: base2, H: H2 });
    check(p2.blueprint.crop && Math.abs(p2.blueprint.crop.top - 0.1) < 0.011, "opening it brings the crop back", JSON.stringify(p2.blueprint.crop));
    check(JSON.stringify(p2.blueprint.operations.map(o => o.type)) === JSON.stringify(p1.blueprint.operations.map(o => o.type)), "and every effect on the timeline", p2.blueprint.operations.map(o => o.type).join(","));
    check(p2.missing.source === null && p2.missing.assets.length === 0 && !!p2.video, "with the video in place (nothing missing)");
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); be2 && be2.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall project-file checks passed");
})().catch(e => { console.error(e); process.exit(1); });
