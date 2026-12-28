import { type Server, createServer } from "node:http";
import { type Browser, type Frame, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretField, effectiveFrames } from "../src/fill-check.js";
import { HumanInput } from "../src/human-input.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The last check before a vault value goes in (`fill-check.ts`), against a real Google Chrome
 * (headless). The site is 127.0.0.1; the same server under the name localhost is another site,
 * whose page reports every key event and input it gets to `/leak` (the event's type only). Each
 * test moves the field or the focus between the pin and the write, and checks what the other
 * site got.
 */

const reason = chromeUnavailable();
const SECRET = "S3cret-value-for-tests";

/** Reports the type of every key event and input it gets, never a key or a value. */
const CATCH = `<title>Other site</title>
  <input id="u" type="email"><input id="p" type="password" autofocus>
  <script>
    const tell = (what) => fetch("/leak", { method: "POST", body: what }).catch(() => {});
    for (const type of ["keydown", "keypress", "keyup", "input"]) document.addEventListener(type, () => tell(type), true);
  </script>`;

describe.skipIf(reason)(
  `a vault value's last check, with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`,
  () => {
    let home: Sandbox;
    let browser: Browser;
    let server: Server;
    let site = "";
    let other = "";
    const leaks: string[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        if (path === "/leak") {
          let body = "";
          req.on("data", (c) => {
            body += c;
          });
          req.on("end", () => {
            leaks.push(body);
            res.end();
          });
          return;
        }
        const frameOf = (id: string, src: string, extra = "") => `<iframe id="${id}" src="${src}" ${extra}></iframe>`;
        const pages: Record<string, string> = {
          "/catch": CATCH,
          "/plain": `<title>Sign in</title><input id="p" type="password">`,
          "/outer": `<title>Sign in</title><input id="u" type="email">${frameOf("f", "/inner")}`,
          "/inner": `<input id="p" type="password">`,
          // The page moves the focus into the other site's frame as the field takes it.
          "/redirect": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>document.getElementById("p").addEventListener("focus", () => document.getElementById("f").focus());</script>`,
          // The same, a moment later: after the focus, in a task of its own.
          "/later": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>document.getElementById("p").addEventListener("focus", () => setTimeout(() => document.getElementById("f").focus(), 0));</script>`,
          // Two sibling frames: the site's sign-in, and the other site's page, which holds the focus.
          "/siblings": `<title>Sign in</title>${frameOf("a", "/inner")}${frameOf("b", `${other}/catch`)}`,
          // The page moves the focus into the other site's frame after the third character.
          "/third": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>const p = document.getElementById("p");
            p.addEventListener("input", () => { if (p.value.length === 3) document.getElementById("f").focus(); });</script>`,
          // A frame of the site's address, sandboxed: its own origin is opaque.
          "/sandboxed": `<title>Sign in</title>${frameOf("s", "/inner", 'sandbox="allow-scripts"')}`,
          // A sign-in field inside a web component's open shadow root.
          "/shadow": `<title>Sign in</title><x-login></x-login>
          <script>customElements.define("x-login", class extends HTMLElement {
            constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<input id="p" type="password">'; } });</script>`,
        };
        const html = pages[path];
        res.writeHead(html ? 200 : 404, { "content-type": "text/html" });
        res.end(html ?? "");
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      site = `http://127.0.0.1:${port}`;
      other = `http://localhost:${port}`;
      home = sandbox();
      browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
    });
    afterAll(async () => {
      await browser?.close();
      await new Promise((r) => server?.close(r));
      home?.cleanup();
    });

    async function fresh(path: string): Promise<Page> {
      const page = await browser.newPage();
      await page.goto(`${site}${path}`, { waitUntil: "load" });
      for (const frame of page.frames()) await frame.waitForLoadState("load");
      leaks.length = 0;
      return page;
    }

    /** What the other site reported, after a moment for its last request to land. */
    async function leaked(): Promise<string[]> {
      await new Promise((r) => setTimeout(r, 500));
      return [...leaks];
    }

    /** The field holds the value, compared here and never printed. */
    async function holds(frame: Frame, selector: string): Promise<boolean> {
      return await frame.locator(selector).evaluate((el, v) => (el as HTMLInputElement).value === v, SECRET);
    }

    const pin = (page: Page, frame: Frame, selector: string, name = "password") =>
      SecretField.pin(frame.locator(selector), page, [site], name, name === "password" ? "password" : "text");

    const typist = () => new HumanInput({ level: "light", seed: 7 }, { sleep: async () => {}, watched: false });

    it("fills a field that stayed where it was checked", async () => {
      const page = await fresh("/plain");
      const field = await pin(page, page.mainFrame(), "#p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p"), "the field holds the value").toBe(true);
      await page.close();
    });

    it("writes nothing when the field's frame navigated to another site after the pin", async () => {
      const page = await fresh("/outer");
      const frame = page.frames().find((f) => f.url().endsWith("/inner"))!;
      const field = await pin(page, frame, "#p");
      await frame.goto(`${other}/catch`, { waitUntil: "load" });
      leaks.length = 0;
      const error = await field.fill(SECRET).then(
        () => undefined,
        (e: Error) => e.message,
      );
      expect(error).toMatch(/password field left the page/);
      expect(error).not.toContain(SECRET);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("finds a field again in the document it was found in, and not after the page loads another one", async () => {
      const page = await fresh("/plain");
      const doc = await SecretField.documentOf(page.locator("#p"));
      // The page rebuilds the field in the same document: found again.
      await page.evaluate(() => {
        document.body.innerHTML = '<input id="p" type="password">';
      });
      const again = await SecretField.pin(page.locator("#p"), page, [site], "password", "password", doc);
      await again.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p")).toBe(true);
      // The same address loaded again is another document.
      await page.goto(`${site}/plain`, { waitUntil: "load" });
      await expect(SecretField.pin(page.locator("#p"), page, [site], "password", "password", doc)).rejects.toThrow(
        /the password field left the page/,
      );
      await page.close();
    });

    it("writes nothing when the page navigated to another site after the pin", async () => {
      const page = await fresh("/outer");
      const field = await pin(page, page.mainFrame(), "#u", "username");
      await page.goto(`${other}/catch`, { waitUntil: "load" });
      leaks.length = 0;
      await expect(field.fill(SECRET)).rejects.toThrow(/the page moved to http:\/\/localhost:\d+/);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("writes nothing when the page moves the focus into another site's frame as the field takes it", async () => {
      const page = await fresh("/redirect");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET)).rejects.toThrow(/the focus left the password field/);
      expect(await leaked()).toEqual([]);
      expect(await holds(page.mainFrame(), "#p")).toBe(false);
      await page.close();
    });

    it("puts the value into the field itself when the page moves the focus away a moment later", async () => {
      // A check and a separate insert at the focus would give the value to the other site's frame.
      const page = await fresh("/later");
      const field = await pin(page, page.mainFrame(), "#p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("puts the value into its own frame while a sibling frame of another site holds the focus", async () => {
      const page = await fresh("/siblings");
      const a = page.frames().find((f) => f.url().endsWith("/inner"))!;
      const b = page.frames().find((f) => f.url().endsWith("/catch"))!;
      await b.locator("#p").focus();
      leaks.length = 0;
      const field = await pin(page, a, "#p");
      await field.fill(SECRET);
      expect(await holds(a, "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      // Typed: each key goes to the field's frame, which the focus step moved the focus to.
      const typed = await pin(page, a, "#p");
      await b.locator("#p").focus();
      leaks.length = 0;
      await typist().wrapLocator(a.locator("#p"), page, typed.guard()).fill(SECRET, { timeout: 5_000 });
      expect(await holds(a, "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("refuses a sandboxed frame of the site's address, whose own origin is opaque", async () => {
      const page = await fresh("/sandboxed");
      const frame = page.frames().find((f) => f.url().endsWith("/inner"))!;
      expect(await effectiveFrames(page, [site])).toEqual([page.mainFrame()]);
      await expect(pin(page, frame, "#p")).rejects.toThrow(/an opaque origin \(a sandboxed frame\)/);
      await page.close();
    });

    it("fills a field inside a web component's open shadow root, typed or not", async () => {
      const page = await fresh("/shadow");
      const field = await pin(page, page.mainFrame(), "x-login #p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "x-login #p")).toBe(true);
      const typed = await pin(page, page.mainFrame(), "x-login #p");
      await typist().wrapLocator(page.locator("x-login #p"), page, typed.guard()).fill(SECRET, { timeout: 5_000 });
      expect(await holds(page.mainFrame(), "x-login #p")).toBe(true);
      await page.close();
    });

    it("types nothing when the page moves the focus into another site's frame as humanize clicks the field", async () => {
      const page = await fresh("/redirect");
      const field = await pin(page, page.mainFrame(), "#p");
      const typed = typist().wrapLocator(page.locator("#p"), page, field.guard());
      await expect(typed.fill(SECRET, { timeout: 5_000 })).rejects.toThrow(/the focus left the password field/);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("stops typing at the next key when the focus moves into another site's frame, and empties the field", async () => {
      const page = await fresh("/third");
      const field = await pin(page, page.mainFrame(), "#p");
      const typed = typist().wrapLocator(page.locator("#p"), page, field.guard());
      await expect(typed.fill(SECRET, { timeout: 5_000 })).rejects.toThrow(/the focus left the password field/);
      // At most the one key that was down as the focus moved: its release, no input.
      const got = await leaked();
      expect(got.filter((l) => l === "input" || l === "keypress")).toEqual([]);
      expect(got.filter((l) => l === "keydown").length).toBeLessThanOrEqual(1);
      expect(got.filter((l) => l === "keyup").length).toBeLessThanOrEqual(1);
      expect(await field.clear()).toBe(true);
      expect(await page.locator("#p").evaluate((el) => (el as HTMLInputElement).value.length)).toBe(0);
      await page.close();
    });
  },
);
