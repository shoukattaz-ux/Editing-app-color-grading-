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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-keycard-")), shot = path.join(work, "gs.mp4");
  execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; make_greenscreen(${JSON.stringify(shot)}, 2, size="640x360")`]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const op = async () => (await (await fetch(`${base}/api/project`, { headers: H })).json()).blueprint.operations.find(x => x.id === "k");
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', shot); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    const bpj = { blueprint_version: "1.0", operations: [{ id: "k", type: "background_removal", start: 0, parameters: { mode: "chroma", key_color: "#808080" } }] };
    await page.click("button[aria-label=Blueprint]"); await page.fill("textarea.bp-text", JSON.stringify(bpj)); await page.click(".side >> text=Execute Blueprint");
    await page.waitForTimeout(1500);
    await page.click(".timeline .clip.op:has-text('Background Removal')");
    await page.waitForSelector(".keycard", { timeout: 10000 });
    check(await page.locator(".keycard").count() === 1, "selecting a key shows the simple card");
    check(await page.locator(".keycard [aria-label=Intensity]").count() === 1 && await page.locator(".keycard [aria-label='Edge softness']").count() === 1, "the card has an Intensity and an Edge softness slider");
    // Intensity: 50 on the slider is similarity 0.27
    await page.locator(".keycard input[aria-label='Intensity value']").fill("50"); await page.waitForTimeout(3500);
    let o = await op();
    check(Math.abs(o.parameters.similarity - 0.27) < 0.005, "Intensity 50 sets similarity 0.27", String(o.parameters.similarity));
    await page.click(".keycard [aria-label='Reset Intensity']"); await page.waitForTimeout(3500);
    o = await op();
    check(o.parameters.similarity === undefined, "the reset arrow puts Intensity back to its starting value");
    // the eyedropper: the original picture comes up and a click reads the screen colour
    await page.click(".keycard >> text=Pick colour");
    await page.waitForSelector(".pick-layer img", { timeout: 20000 });
    check(true, "Pick colour shows the original picture to click on");
    const box = await page.locator(".pick-layer").boundingBox();
    await page.mouse.move(box.x + 8, box.y + 8); await page.waitForTimeout(500);
    check(await page.locator(".pick-chip").count() === 1, "a small chip shows the colour under the pointer");
    await page.mouse.click(box.x + 8, box.y + 8);
    await page.waitForTimeout(3500);
    o = await op();
    const hex = o.parameters.key_color, rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    check(/^#[0-9a-f]{6}$/.test(hex) && rgb[1] > 150 && rgb[1] > rgb[0] + 80 && rgb[1] > rgb[2] + 80, "clicking the screen sets the key colour to its green", hex);
    check(await page.locator(".pick-layer").count() === 0, "the picture goes back to normal after picking");
    // Esc cancels
    await page.click(".keycard >> text=Pick colour"); await page.waitForSelector(".pick-layer img", { timeout: 20000 });
    const before = (await op()).parameters.key_color; await page.keyboard.press("Escape"); await page.waitForTimeout(500);
    check(await page.locator(".pick-layer").count() === 0 && (await op()).parameters.key_color === before, "Esc cancels the eyedropper and changes nothing");
    // method switch
    await page.click(".keycard >> text=Best"); await page.waitForTimeout(3500);
    o = await op(); check(o.parameters.mode === "screen", "Best switches to the professional screen key");
    check(await page.locator(".keycard >> text=Find the colour automatically").count() === 1, "the screen key offers automatic colour");
    await page.click(".keycard >> text='No screen (AI)'"); await page.waitForTimeout(500);
    check(await page.locator(".keycard >> text=no colour to pick").count() === 1, "the AI method needs no colour");
    await page.click(".keycard >> text=Simple"); await page.waitForTimeout(3500);
    // All settings fold away and come back
    const hadRows = await page.locator("details >> .pc").count();
    await page.click("summary.allsettings"); await page.waitForTimeout(300);
    check(await page.locator("details[open]").count() === 0 && hadRows > 0, "All settings folds away");
    await page.click("summary.allsettings"); await page.waitForTimeout(300);
    check(await page.locator("details[open] >> .pc").count() > 0, "...and opens again with every control");
    // reset all
    await page.click(".keycard >> text=Reset"); await page.waitForTimeout(3500);
    o = await op(); check(o.parameters.key_color === undefined && o.parameters.similarity === undefined, "Reset puts the card's settings back", JSON.stringify(o.parameters));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall key-card checks passed");
})().catch(e => { console.error(e); process.exit(1); });
