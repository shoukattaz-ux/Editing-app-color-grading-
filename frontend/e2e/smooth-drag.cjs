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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-smooth-")), shot = path.join(work, "gs.mp4");
  execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; make_greenscreen(${JSON.stringify(shot)}, 2, size="1280x720")`]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const reqs = [];                                                                       // every live-frame request: { width, draft, at }
  page.on("request", r => { if (r.url().includes("/api/preview/frame") && r.method() === "POST") { try { const b = JSON.parse(r.postData()); if (!b.original && !b.view) reqs.push({ width: b.width, draft: !!b.draft, at: Date.now() }); } catch (e) { /* ignore */ } } });
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', shot); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    const bpj = { blueprint_version: "1.0", operations: [{ id: "g", type: "color_grading", start: 0, parameters: { exposure: 0.0 } }] };
    await page.click("button[aria-label=Blueprint]"); await page.fill("textarea.bp-text", JSON.stringify(bpj)); await page.click(".side >> text=Execute Blueprint");
    await page.waitForTimeout(2500);
    await page.click(".timeline .clip.op:has-text('Color Grading')");
    await page.click("button:has-text('Edited')");
    check(await page.locator("button:has-text('Smooth drag: ON')").count() === 1, "Smooth drag is on by default");
    await page.waitForTimeout(2500);
    // a burst of changes, like dragging a slider
    const input = page.locator(".pc", { has: page.locator("label.fl", { hasText: /^Exposure/ }) }).locator("input[type=number]").first();
    reqs.length = 0; let sawTag = false; const t0 = Date.now();
    for (let i = 1; i <= 6; i++) { await input.fill(String((i * 0.05).toFixed(2))); await page.waitForTimeout(110); if (await page.locator(".fast-tag").count()) sawTag = true; }
    const last = Date.now();
    for (let k = 0; k < 40 && !sawTag; k++) { await page.waitForTimeout(100); if (await page.locator(".fast-tag").count()) sawTag = true; }
    await page.waitForTimeout(4000);
    const quick = reqs.filter(r => r.width === 640 && r.draft), exact = reqs.filter(r => r.width === 960 && !r.draft);
    check(quick.length >= 1, "dragging asks for fast 640 px frames", JSON.stringify(reqs.map(r => r.width + (r.draft ? "d" : ""))));
    check(exact.length >= 1 && exact[exact.length - 1].at >= last, "the exact frame is requested after the last change", `${exact.length} exact`);
    check(reqs.length && reqs[reqs.length - 1].width === 960 && !reqs[reqs.length - 1].draft, "the last frame asked for is the exact one");
    check(sawTag, "the picture says FAST PREVIEW while the fast frame is shown");
    check(await page.locator(".fast-tag").count() === 0, "...and the tag is gone once the exact frame is there");
    // off: every change waits for the exact frame
    await page.click("button:has-text('Smooth drag: ON')");
    check(await page.locator("button:has-text('Smooth drag: off')").count() === 1, "Smooth drag can be switched off");
    reqs.length = 0;
    for (let i = 1; i <= 4; i++) { await input.fill(String((0.4 + i * 0.05).toFixed(2))); await page.waitForTimeout(110); }
    await page.waitForTimeout(3500);
    check(reqs.length >= 1 && reqs.every(r => r.width === 960 && !r.draft), "with it off, only exact frames are requested", JSON.stringify(reqs.map(r => r.width + (r.draft ? "d" : ""))));
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall smooth-drag checks passed");
})().catch(e => { console.error(e); process.exit(1); });
