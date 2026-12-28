// Reads a page in a real Google Chrome ten times while it inserts, removes, reorders and renames
// elements between reads, and prints the refs each read gave, what old refs find, and the size of
// each read as the changes SnapshotTracker would send. With PROBE_PATCHED=1 the driver loads with
// the stable-refs patch applied, the way turno-browser's own entry points load it. Argument: the
// package's dist folder. Pages are served on 127.0.0.1; the iframe comes from localhost, another
// site, so it runs in a process of its own when Chrome isolates sites.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist] = process.argv.slice(2);
const { driverHookState, installDriverHook } = await import(pathToFileURL(join(dist, "driver-patches", "hook.js")).href);
const { DRIVER_PATCHES } = await import(pathToFileURL(join(dist, "driver-patches", "index.js")).href);
const { SnapshotTracker } = await import(pathToFileURL(join(dist, "page.js")).href);
if (process.env.PROBE_PATCHED === "1") installDriverHook(DRIVER_PATCHES.filter((p) => p.id === "stable-refs"));
const require = createRequire(join(dist, "..", "package.json"));
const { chromium } = require("patchright-core");

// Each button counts its clicks in an attribute, which every script world can read.
const COUNT = `<script>document.addEventListener("click", (e) => {
  const b = e.composedPath().find((n) => n.tagName === "BUTTON");
  if (b) b.setAttribute("data-clicks", String(Number(b.getAttribute("data-clicks") || 0) + 1));
}, true);</script>`;
const MAIN = `<!doctype html><title>Shop</title><h1>Shop</h1>
<div id="list"><button id="a">Alpha</button><button id="b">Beta</button><button id="c">Gamma</button></div>
<button id="cart">Cart (0)</button><button id="toggle">Follow</button>
<div id="host"></div>
<iframe id="f" title="Store frame" src="http://localhost:PORT/frame"></iframe>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<button id="s">Shadow (0)</button>';</script>
${COUNT}`;
const FRAME = `<!doctype html><title>Frame</title><button id="fb">Frame (0)</button>${COUNT}`;

const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(req.url === "/frame" ? FRAME : MAIN.replace("PORT", String(server.address().port)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

/** name -> ref of every element line with a ref (names are unique on these pages). */
function refs(snapshot) {
  const out = {};
  for (const m of snapshot.matchAll(/- (\w+) "([^"]+)"(?: \[[^\]]*\])*? \[ref=((?:f\d+)?e\d+)\]/g)) out[m[2]] = m[3];
  return out;
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const out = { patch: driverHookState().outcomes, reads: [], removed: [], finds: {}, sizes: [], roleChange: {} };
try {
  const page = await browser.newPage();
  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url);
  const frame = () => page.frames().find((f) => f.url().endsWith("/frame"));
  await page.waitForFunction(() => document.querySelector("iframe")?.contentWindow);
  while (!frame()) await new Promise((r) => setTimeout(r, 50));
  await frame().waitForSelector("#fb");
  const read = async () => {
    const snapshot = await page.ariaSnapshot({ mode: "ai" });
    out.reads.push(refs(snapshot));
    return snapshot;
  };
  const count = (ref) => page.locator(`aria-ref=${ref}`).count();
  const resolves = async (ref) => {
    try {
      await page.locator(`aria-ref=${ref}`).normalize();
      return true;
    } catch {
      return false;
    }
  };

  await read();
  for (let round = 1; round <= 10; round++) {
    await page.evaluate((r) => {
      const list = document.getElementById("list");
      const added = document.createElement("button");
      added.id = `n${r}`;
      added.textContent = `New ${r}`;
      list.prepend(added);
      if (r === 1) document.getElementById("b").remove();
      document.getElementById(`n${r - 2}`)?.remove();
      list.prepend(list.lastElementChild);
      document.getElementById("cart").textContent = `Cart (${r})`;
      document.getElementById("host").shadowRoot.getElementById("s").textContent = `Shadow (${r})`;
    }, round);
    await frame().evaluate((r) => {
      document.getElementById("fb").textContent = `Frame (${r})`;
    }, round);
    await read();
  }
  // Refs of the elements removed during the rounds: Beta and New 1 to New 8.
  const first = out.reads[0];
  const all = Object.assign({}, ...out.reads);
  for (const name of ["Beta", ...Array.from({ length: 8 }, (_, i) => `New ${i + 1}`)]) {
    const ref = name === "Beta" ? first.Beta : out.reads[Number(name.slice(4))][name];
    out.removed.push({ name, ref, count: await count(ref), resolves: await resolves(ref) });
  }
  out.allRefs = all;

  // A read of part of the page: the last snapshot then knows only that part.
  await page.locator("#list").ariaSnapshot({ mode: "ai" });
  for (const [name, id, inFrame] of [
    ["Cart (0)", "cart", false],
    ["Alpha", "a", false],
    ["Shadow (0)", "s", false],
    ["Frame (0)", "fb", true],
  ]) {
    const ref = first[name];
    const found = await count(ref);
    let clicked = false;
    if (found === 1) {
      await page.locator(`aria-ref=${ref}`).click({ timeout: 5000 });
      const clicks = inFrame
        ? await frame().evaluate((i) => document.getElementById(i).getAttribute("data-clicks"), id)
        : await page.evaluate(
            (i) =>
              (document.getElementById(i) ?? document.getElementById("host").shadowRoot.getElementById(i)).getAttribute(
                "data-clicks",
              ),
            id,
          );
      clicked = clicks === "1";
    }
    out.finds[name] = { ref, found, clicked };
  }

  // A role change gives a new ref, in both modes.
  const before = refs(await page.ariaSnapshot({ mode: "ai" })).Follow;
  await page.evaluate(() => document.getElementById("toggle").setAttribute("role", "link"));
  const after = refs(await page.ariaSnapshot({ mode: "ai" })).Follow;
  out.roleChange = { before, after, oldCount: await count(before), oldResolves: await resolves(before) };

  // What the changes after each rename weigh, as SnapshotTracker sends them.
  const tracker = new SnapshotTracker();
  tracker.next(url, await page.ariaSnapshot({ mode: "ai" }));
  for (let round = 11; round <= 15; round++) {
    await page.evaluate((r) => {
      document.getElementById("cart").textContent = `Cart (${r})`;
    }, round);
    const view = tracker.next(url, await page.ariaSnapshot({ mode: "ai" }));
    out.sizes.push({ kind: view.kind, chars: view.kind === "changes" ? view.text.length : view.snapshot.length });
  }
} finally {
  await browser.close();
  server.close();
}
process.stdout.write(JSON.stringify(out));
