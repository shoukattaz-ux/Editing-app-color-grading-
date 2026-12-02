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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-multi-"));
  const py = (code) => execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; ${code}`]);
  const main = path.join(work, "dancer.mp4"), second = path.join(work, "Second take.mp4"), third = path.join(work, "third.mp4"), sea = path.join(work, "sea.mp4");
  py(`make_greenscreen(${JSON.stringify(main)}, 2, size="640x360")`);
  py(`make_greenscreen(${JSON.stringify(second)}, 1.5, size="640x360", fps=25)`);
  py(`make_greenscreen(${JSON.stringify(third)}, 1, size="320x180", audio=False)`);
  execFileSync(process.env.EVP_FFMPEG || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1.2", "-pix_fmt", "yuv420p", sea]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const bpNow = async () => (await (await fetch(`${base}/api/project`, { headers: H })).json()).blueprint;
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', main); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    for (const f of [second, third, sea]) await fetch(`${base}/api/project/asset`, { method: "POST", headers: H, body: JSON.stringify({ path: f }) });
    await page.click("button[aria-label=Media]"); await page.waitForSelector(".mcard:has-text('Second take')", { timeout: 15000 });
    const lane = page.locator(".tl-row:has-text('Video') .tl-lane").first();
    // drag two more green-screen videos onto the Video track: one after the main video, one before it
    const lb = await lane.boundingBox();
    await page.locator(".mcard:has-text('Second take')").dragTo(lane, { targetPosition: { x: lb.width - 20, y: 12 } }); await page.waitForTimeout(2500);
    await page.locator(".mcard:has-text('third')").dragTo(lane, { targetPosition: { x: 4, y: 12 } }); await page.waitForTimeout(2500);
    let bp = await bpNow();
    const srcs = (bp.clips || []).map(c => c.source ? (bp.assets.find(a => a.id === c.source) || {}).path : "main");
    check(srcs.length === 3 && /third/.test(srcs[0]) && srcs[1] === "main" && /Second/.test(srcs[2]), "dropping videos on the Video track adds them as clips where they were dropped", JSON.stringify(srcs));
    check(Math.abs(bp.clips[2].end - bp.clips[2].start - 1.5) < 0.05 && Math.abs(bp.clips[0].end - 1.0) < 0.05, "each clip has its own video's full length", JSON.stringify(bp.clips));
    check(await page.locator(".tl-row:has-text('Video') .clip.footage").count() === 3, "the Video track shows three clips");
    check(/Second take/.test(await page.locator(".tl-row:has-text('Video') .clip.footage").nth(2).innerText()), "a clip is labelled with its own file name");
    // remove the green from all clips: the wand on the Video track
    await page.click("button[aria-label='Remove the green screen from all clips']"); await page.waitForTimeout(2500);
    bp = await bpNow();
    let keys = bp.operations.filter(o => o.type === "background_removal");
    check(keys.length === 1 && keys[0].start === 0 && keys[0].end === undefined && keys[0].parameters.mode === "screen", "one click removes the green from every clip (one key over the whole track)", JSON.stringify(keys));
    await page.click("button[aria-label='Remove the green screen from all clips']"); await page.waitForTimeout(1500);
    check((await bpNow()).operations.filter(o => o.type === "background_removal").length === 1, "a second click does not add a second key");
    await page.click(".tl-bar button[aria-label=Undo]"); await page.waitForTimeout(2500);
    check((await bpNow()).operations.filter(o => o.type === "background_removal").length === 0, "Undo takes it away");
    // select two clips (Shift+click) and remove the green from just those
    const clipsEl = page.locator(".tl-row:has-text('Video') .clip.footage");
    await clipsEl.nth(1).click(); await clipsEl.nth(2).click({ modifiers: ["Shift"] });
    await clipsEl.nth(2).click({ button: "right" });
    await page.click(".ctxmenu >> text=from the 2 selected clips"); await page.waitForTimeout(2500);
    bp = await bpNow(); keys = bp.operations.filter(o => o.type === "background_removal");
    check(keys.length === 1 && Math.abs(keys[0].start - 1.0) < 0.05 && Math.abs(keys[0].end - 4.5) < 0.05, "Shift+click two clips: the green is removed from exactly those (neighbours share one key)", JSON.stringify(keys.map(k => [k.start, k.end])));
    // cut a clip of another video: both parts keep its video
    await page.locator(".scrub").fill(String(Math.round(3.5 * 30))); await page.waitForTimeout(600);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());       // shortcuts are ignored while a slider has the keyboard
    await page.keyboard.press("c"); await page.waitForTimeout(2500);
    bp = await bpNow();
    check(bp.clips.length === 4 && bp.clips[2].source && bp.clips[2].source === bp.clips[3].source, "cutting (C) splits the clip, both parts keep their video", JSON.stringify(bp.clips.map(c => c.source || "main")));
    // move a clip by dragging its middle to the end of the track
    await page.click(".timeline button:has-text('Fit')"); await page.waitForTimeout(500);                // the whole track in view
    const first = await clipsEl.nth(0).boundingBox(), last = await clipsEl.nth(3).boundingBox();
    await page.mouse.move(first.x + first.width / 2, first.y + 10); await page.mouse.down();
    await page.mouse.move(last.x + last.width - 4, first.y + 10, { steps: 12 }); await page.mouse.up(); await page.waitForTimeout(2500);
    bp = await bpNow();
    check(/third/.test((bp.assets.find(a => a.id === bp.clips[bp.clips.length - 1].source) || {}).path || ""), "dragging a clip's middle moves it to another place", JSON.stringify(bp.clips.map(c => c.source || "main")));
    // a video background keeps its own length
    const bgLane = page.locator(".tl-row:has-text('Background') .tl-lane").first();
    await page.locator(".mcard:has-text('sea')").dragTo(bgLane, { targetPosition: { x: 30, y: 12 } }); await page.waitForTimeout(2500);
    bp = await bpNow(); const bg = bp.operations.find(o => o.type === "background_replacement");
    check(bg && Math.abs((bg.end - bg.start) - 1.2) < 0.06, "a video background keeps its own length", JSON.stringify(bg && [bg.start, bg.end]));
    // a second background later on the track, then a Studio Look for each background from its right-click menu
    await page.locator(".mcard:has-text('sea')").dragTo(bgLane, { targetPosition: { x: Math.round(lb.width * 0.7), y: 12 } }); await page.waitForTimeout(2500);
    bp = await bpNow(); const bgs = bp.operations.filter(o => o.type === "background_replacement");
    check(bgs.length === 2, "two backgrounds on the Background track", JSON.stringify(bgs.map(b => [b.start, b.end])));
    const bgClips = page.locator(".tl-row:has-text('Background') .clip.op");
    await bgClips.nth(0).click({ button: "right" });
    await page.click(".ctxmenu >> text=Add a Studio Look for this background"); await page.waitForTimeout(2500);
    bp = await bpNow(); let looks = bp.operations.filter(o => o.type === "studio_look");
    const b0 = bp.operations.filter(o => o.type === "background_replacement").sort((a, b) => a.start - b.start)[0];
    check(looks.length === 1 && looks[0].start === b0.start && looks[0].end === b0.end && looks[0].depends_on[0] === b0.id, "right-click a background: a Studio Look with its times, linked to it", JSON.stringify(looks));
    await bgClips.nth(0).click({ button: "right" });
    check(await page.locator(".ctxmenu >> text=Show the Studio Look of this background").count() === 1, "a background that has its look offers to show it instead of adding a second");
    await page.keyboard.press("Escape");
    await bgClips.nth(1).click({ button: "right" });
    await page.click(".ctxmenu >> text=Add a Studio Look for this background"); await page.waitForTimeout(2500);
    bp = await bpNow(); looks = bp.operations.filter(o => o.type === "studio_look");
    check(looks.length === 2 && new Set(looks.map(l => l.depends_on[0])).size === 2, "each background has its own Studio Look", JSON.stringify(looks.map(l => [l.start, l.end, l.depends_on])));
    const v = await (await fetch(`${base}/api/blueprint/validate`, { method: "POST", headers: H, body: JSON.stringify({ blueprint: bp }) })).json();
    check(!v.errors.some(e => e.code === "OVERLAP_CONFLICT") && !v.warnings.some(w => w.code === "STUDIO_RANGE_DIFFERS"), "the engine accepts both looks without a conflict", JSON.stringify(v.errors.map(e => e.code)));
    // the live frame renders, and Original plays the joined clips
    await page.click("button:has-text('Edited')");
    await page.waitForSelector(".stage img.media[alt='Edited frame']", { timeout: 60000 });
    check(await page.locator(".err-text").count() === 0, "the edited live frame of the joined clips renders");
    await page.click("button:has-text('Original')");
    await page.waitForSelector(".stage video[src*='/api/media/sequence']", { timeout: 60000 });
    check(true, "Original plays the clips joined together");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall multi-clip checks passed");
})().catch(e => { console.error(e); process.exit(1); });
