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
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "evp-e2e-hair-")), shot = path.join(work, "gs.mp4");
  execFileSync(process.env.EVP_PYTHON || "python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(BACKEND)}); from evp.samples import make_greenscreen; make_greenscreen(${JSON.stringify(shot)}, 2, size="640x360")`]);
  process.env.EVP_PROJECTS_DIR = path.join(work, "proj");
  const be = await startBackend(path.join(work, "data")), web = await serveDist(), browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const H = { "x-evp-token": be.token, "content-type": "application/json" }, base = `http://127.0.0.1:${be.port}`;
  const ops = async () => (await (await fetch(`${base}/api/project`, { headers: H })).json()).blueprint.operations;
  try {
    await page.goto(`http://127.0.0.1:${web.address().port}/?port=${be.port}&token=${be.token}`);
    await page.waitForSelector(".drop"); await page.click(".drop"); await page.fill('input[placeholder="Full path"]', shot); await page.keyboard.press("Enter");
    await page.waitForSelector(".timeline");
    // the Hair section of the ready-made looks is listed
    await page.click("button:has-text('Ready-made')");
    await page.waitForTimeout(800);
    const text = await page.locator(".side").first().innerText();
    check(/Hair: blonde/i.test(text) && /Hair: cover the grey/i.test(text), "the ready-made looks list the Hair section", text.slice(0, 80).replace(/\n/g, " | "));
    // an effect added by a blueprint: the card shows the swatches and a swatch sets colour, lightening and shine
    const bpj = { blueprint_version: "1.0", operations: [{ id: "hair", type: "hair_colour", start: 0, parameters: { strength: 0.9 } }] };
    await page.click("button[aria-label=Blueprint]"); await page.fill("textarea.bp-text", JSON.stringify(bpj)); await page.click(".side >> text=Execute Blueprint");
    await page.waitForTimeout(1500);
    await page.click(".timeline .clip.op:has-text('Hair Colour')");
    await page.waitForSelector(".hairc", { timeout: 10000 });
    check(await page.locator(".hairc .swatch").count() === 12, "the Hair colour card offers 12 colour swatches");
    await page.click(".hairc [aria-label='Hair colour Blonde']"); await page.waitForTimeout(3500);
    let o = (await ops()).find(x => x.id === "hair");
    check(o && o.parameters.color === "#e0bd7a" && o.parameters.lighten === 1, "the Blonde swatch sets the colour and lightens the hair", JSON.stringify(o && o.parameters));
    await page.click(".hairc [aria-label='Hair colour Black']"); await page.waitForTimeout(3500);
    o = (await ops()).find(x => x.id === "hair");
    check(o.parameters.color === "#14100e" && o.parameters.brightness === -0.05, "the Black swatch sets a dark colour", JSON.stringify(o.parameters));
    check(await page.locator(".hairc >> text=Honest limits").count() === 1, "the card states its limits");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    check(errs.length === 0, "no page errors", errs.join(" | ").slice(0, 200));
  } finally { await browser.close(); be.proc.kill(); web.close(); }
  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); } console.log("\nall hair-colour checks passed");
})().catch(e => { console.error(e); process.exit(1); });
