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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-autolook-"));
  const py = (code) => execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; ${code}`]);
  const main = path.join(work, "shark.mp4"), sea = path.join(work, "Underwater.mp4"), room = path.join(work, "Night.mp4");
  py(`make_greenscreen(${JSON.stringify(main)}, 6, size="640x360")`);
  for (const [f, c] of [[sea, "0x2060a0"], [room, "0x802060"]]) execFileSync(process.env.EVP_FFMPEG || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${c}:s=640x360:r=30:d=3`, "-pix_fmt", "yuv420p", f]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const bpNow = async () => (await (await fetch(`${base}/api/project`, { headers: H })).json()).blueprint;
  const looks = async () => (await bpNow()).operations.filter(o => o.type === "studio_look");
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', main); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    for (const f of [sea, room]) await fetch(`${base}/api/project/asset`, { method: "POST", headers: H, body: JSON.stringify({ path: f }) });
    await page.click("button[aria-label=Media]"); await page.waitForSelector(".mcard:has-text('Night')", { timeout: 15000 });
    const bgLane = page.locator(".tl-row:has-text('Background') .tl-lane").first();
    check(await page.locator("button[aria-label='Auto Studio Look'][aria-pressed=true]").count() === 1, "Auto look is on by default");
    // 1. a background with no green-screen key yet: no look (nothing to light)
    await page.locator(".mcard:has-text('Underwater')").dragTo(bgLane, { targetPosition: { x: 20, y: 12 } }); await page.waitForTimeout(2500);
    check((await looks()).length === 0, "no look before the green is removed (there is nothing to light)");
    // 2. remove the green: the background gets its look by itself
    await page.click("button[aria-label='Remove the green screen from all clips']"); await page.waitForTimeout(2500);
    let ls = await looks(), bp = await bpNow(); const bgs = () => bp.operations.filter(o => o.type === "background_replacement").sort((a, b) => a.start - b.start);
    check(ls.length === 1 && ls[0].depends_on[0] === bgs()[0].id && /^Auto look/.test(ls[0].label), "removing the green gives the background its Studio Look by itself", JSON.stringify(ls.map(l => [l.label, l.start, l.end])));
    check(Math.abs(ls[0].start - bgs()[0].start) < 0.05 && Math.abs(ls[0].end - Math.min(bgs()[0].end, 6)) < 0.06, "for exactly the time they overlap", JSON.stringify([ls[0].start, ls[0].end, bgs()[0].start, bgs()[0].end]));
    check(Object.keys(ls[0].parameters || {}).length === 0, "with the normal settings");
    // 3. tune it, then drop the SAME background again later: it gets the same settings
    await page.click(".timeline .clip.op:has-text('Auto look')"); await page.waitForTimeout(600);
    await page.locator(".pc", { has: page.locator("label.fl", { hasText: /^Ambient match/ }) }).locator("input[type=number]").first().fill("0.9"); await page.waitForTimeout(3000);
    await page.click("button[aria-label=Media]");
    await page.locator(".mcard:has-text('Underwater')").dragTo(bgLane, { targetPosition: { x: 700, y: 12 } }); await page.waitForTimeout(2800);
    ls = await looks(); bp = await bpNow();
    check(ls.length === 2 && ls.every(l => l.parameters && l.parameters.ambient_match === 0.9), "the same background later on gets the same look settings", JSON.stringify(ls.map(l => [l.start, l.end, l.parameters])));
    // 4. a different background under another clip: its own look, normal settings
    await page.locator(".mcard:has-text('Night')").dragTo(bgLane, { targetPosition: { x: 1000, y: 12 } }); await page.waitForTimeout(2800);
    ls = await looks(); bp = await bpNow();
    const night = bp.operations.find(o => o.type === "background_replacement" && /Night/.test((bp.assets.find(a => a.id === o.parameters.asset_id) || {}).path || ""));
    const nl = ls.find(l => night && l.depends_on[0] === night.id);
    check(ls.length === 3 && nl && !nl.parameters.ambient_match, "a different background gets its own look with the normal settings", JSON.stringify(ls.map(l => [l.label, l.parameters])));
    // 5. undo takes the look away together with the background
    await page.click(".tl-bar button[aria-label=Undo]"); await page.waitForTimeout(2500);
    check((await looks()).length === 2, "Undo removes the background and its look in one step");
    // 6. switch it off: a new background gets no look; switch it on: it does
    await page.click("button[aria-label='Auto Studio Look']"); await page.waitForTimeout(500);
    check(await page.locator("button[aria-label='Auto Studio Look'][aria-pressed=false]").count() === 1, "the switch turns Auto look off");
    await page.locator(".mcard:has-text('Night')").dragTo(bgLane, { targetPosition: { x: 1000, y: 12 } }); await page.waitForTimeout(2800);
    check((await looks()).length === 2, "with it off, a new background gets no look");
    await page.click("button[aria-label='Auto Studio Look']"); await page.waitForTimeout(3000);
    check((await looks()).length === 3, "switching it on makes the look for the background that has none");
    // 7. a look you delete does not come back by itself
    await page.click(".timeline .clip.op:has-text('Auto look') >> nth=2"); await page.keyboard.press("Delete"); await page.waitForTimeout(2500);
    check((await looks()).length === 2, "a look you delete stays deleted (until the backgrounds change)");
    const v = await (await fetch(`${base}/api/blueprint/validate`, { method: "POST", headers: H, body: JSON.stringify({ blueprint: await bpNow() }) })).json();
    check(!v.errors.some(e => e.code === "OVERLAP_CONFLICT"), "the engine accepts all the looks", JSON.stringify(v.errors.map(e => e.code)));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall auto-look checks passed");
})().catch(e => { console.error(e); process.exit(1); });
