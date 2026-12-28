import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { applyDriverPatches, DRIVER_FILE } from "../src/driver-patches/format.js";
import { DRIVER_PATCHES } from "../src/driver-patches/index.js";
import { STABLE_REFS } from "../src/driver-patches/stable-refs.js";

const here = dirname(fileURLToPath(import.meta.url));
const requireFromPackage = createRequire(join(here, "..", "package.json"));
const driverPath = realpathSync(requireFromPackage.resolve(`${DRIVER_FILE.package}/lib/coreBundle`));

/** The injected script: the single-quoted string literal that holds computeAriaRef(). */
function injectedScript(bundle: string): string {
  const at = bundle.indexOf("function computeAriaRef(");
  const start = bundle.lastIndexOf("= '", at) + 2;
  let end = start + 1;
  while (bundle[end] !== "'") end += bundle[end] === "\\" ? 2 : 1;
  return new Function(`return ${bundle.slice(start, end + 1)};`)() as string;
}

/** A top-level function of the script, from its declaration to the next top-level line. */
function topLevel(script: string, head: string): string {
  const start = script.indexOf(head);
  expect(start).toBeGreaterThan(-1);
  const end = script.indexOf("\n}\n", start);
  return script.slice(start, end + 2);
}

interface FakeElement {
  isConnected: boolean;
  ownerDocument: object;
  _ariaRef?: { role: string; name: string; ref: string };
}

/** computeAriaRef(), the table and the aria-ref engine of the patched script, run on plain objects. */
function patchedRefs() {
  const script = injectedScript(applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source);
  const counter = script.slice(script.indexOf("var lastRef = 0;"), script.indexOf("function toInternalOptions("));
  const compute = topLevel(script, "function computeAriaRef(ariaNode, options) {");
  const engineStart = script.indexOf("  _createAriaRefEngine() {");
  const engine = script.slice(engineStart, script.indexOf("\n  _createAriaTemplateEngine() {", engineStart));
  return new Function(
    `const ariaNodeElement = (node) => node.element;
${counter}
${compute}
const engineFor = (document, last) => ({ document, _lastAriaSnapshotForQuery: last, ${engine.trim()} })._createAriaRefEngine();
return { computeAriaRef, turnoRefLookup, turnoSweepRefs, engineFor, size: () => turnoRefs.size };`,
  )() as {
    computeAriaRef(node: object, options: object): void;
    turnoRefLookup(ref: string, document: object): FakeElement[];
    turnoSweepRefs(): void;
    engineFor(
      document: object,
      last: { info: Map<string, { element: FakeElement }> } | undefined,
    ): { queryAll(root: object, selector: string): FakeElement[] };
    size(): number;
  };
}

/** A button node for computeAriaRef(). */
function buttonNode(element: FakeElement, name: string, role = "button") {
  return { role, name, element, box: { visible: true }, receivesPointerEvents: true, ref: "" };
}

describe("the stable-refs patch", () => {
  const bundle = readFileSync(driverPath, "utf8");

  it("leaves an injected script that still parses, with the lookup in the aria-ref engine", () => {
    const out = applyDriverPatches(bundle, [STABLE_REFS]);
    expect(out.outcomes).toEqual([{ id: "stable-refs", applied: true }]);
    const patched = injectedScript(out.source);
    expect(() => new Function(patched)).not.toThrow();
    expect(patched).toContain("return turnoRefLookup(selector, this.document);");
    expect(patched).toContain("turnoRememberRef(ariaRef.ref, element);");
    expect(patched).toContain("turnoLastRef: lastRef,");
    // The server side: each snapshot starts its frame's counter where the last one ended.
    expect(out.source).toContain("turnoRefBases: Object.fromEntries(");
    expect(out.source).toContain("resolved.frame._turnoRefNext = Math.max(");
  });

  it("applies together with every other patch", () => {
    const out = applyDriverPatches(bundle, DRIVER_PATCHES);
    expect(out.outcomes.every((o) => o.applied)).toBe(true);
    expect(() => new Function(injectedScript(out.source))).not.toThrow();
  });

  it("keeps a ref when only the name changes, and gives a new one for a new role", () => {
    const { computeAriaRef } = patchedRefs();
    const doc = {};
    const element: FakeElement = { isConnected: true, ownerDocument: doc };
    const node = (role: string, name: string) => ({
      role,
      name,
      element,
      box: { visible: true },
      receivesPointerEvents: true,
      ref: undefined as string | undefined,
    });
    const options = { refs: "interactable", refPrefix: "" };
    const first = node("button", "Cart (0)");
    computeAriaRef(first, options);
    const renamed = node("button", "Cart (1)");
    computeAriaRef(renamed, options);
    expect(renamed.ref).toBe(first.ref);
    expect(element._ariaRef?.name).toBe("Cart (1)");
    const back = node("button", "Cart (0)");
    computeAriaRef(back, options);
    expect(back.ref).toBe(first.ref);
    const link = node("link", "Cart (0)");
    computeAriaRef(link, options);
    expect(link.ref).not.toBe(first.ref);
  });

  it("finds an element by an earlier ref while it is in its document and holds that ref", () => {
    const { computeAriaRef, turnoRefLookup } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "f2" };
    const make = (role: string, name: string): { element: FakeElement; ref: string } => {
      const element: FakeElement = { isConnected: true, ownerDocument: doc };
      const node = { role, name, element, box: { visible: true }, receivesPointerEvents: true, ref: "" };
      computeAriaRef(node, options);
      return { element, ref: node.ref };
    };
    const kept = make("button", "Alpha");
    const removed = make("button", "Beta");
    const moved = make("button", "Gamma");
    expect(kept.ref).toMatch(/^f2e\d+$/);
    expect(turnoRefLookup(kept.ref, doc)).toEqual([kept.element]);
    removed.element.isConnected = false;
    expect(turnoRefLookup(removed.ref, doc)).toEqual([]);
    moved.element.ownerDocument = {};
    expect(turnoRefLookup(moved.ref, doc)).toEqual([]);
    expect(turnoRefLookup("f2e999", doc)).toEqual([]);
    // A new role gives the element a new ref: its old one no longer finds it.
    const node = {
      role: "link",
      name: "Alpha",
      element: kept.element,
      box: { visible: true },
      receivesPointerEvents: true,
      ref: "",
    };
    computeAriaRef(node, options);
    expect(node.ref).not.toBe(kept.ref);
    expect(turnoRefLookup(kept.ref, doc)).toEqual([]);
    expect(turnoRefLookup(node.ref, doc)).toEqual([kept.element]);
  });

  it("finds nothing by a ref whose element moved into another document, on either path", () => {
    const { computeAriaRef, engineFor } = patchedRefs();
    const doc = {};
    const element: FakeElement = { isConnected: true, ownerDocument: doc };
    const node = buttonNode(element, "Move me");
    computeAriaRef(node, { refs: "interactable", refPrefix: "" });
    const last = { info: new Map([[node.ref, { element }]]) };
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([element]);
    expect(engineFor(doc, undefined).queryAll({}, node.ref)).toEqual([element]);
    // adoptNode() into a frame's document: still connected, in another document.
    element.ownerDocument = {};
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([]);
    expect(engineFor(doc, undefined).queryAll({}, node.ref)).toEqual([]);
    element.ownerDocument = doc;
    element.isConnected = false;
    expect(engineFor(doc, last).queryAll({}, node.ref)).toEqual([]);
  });

  it("never gives a ref twice, and each snapshot drops the entries of elements that are gone", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const { computeAriaRef, turnoSweepRefs, size } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "" };
    const seen = new Set<string>();
    const kept: FakeElement[] = [];
    const remember = (n: number, keep: boolean) => {
      for (let i = 0; i < n; i++) {
        const element: FakeElement = { isConnected: true, ownerDocument: doc };
        if (keep) kept.push(element);
        const node = buttonNode(element, `b${seen.size}`);
        computeAriaRef(node, options);
        expect(seen.has(node.ref)).toBe(false);
        seen.add(node.ref);
      }
    };
    remember(20, true);
    remember(20_000, false);
    expect(size()).toBe(20_020);
    // WeakRef targets stay alive until the current job ends.
    await new Promise((r) => setImmediate(r));
    gc();
    await new Promise((r) => setImmediate(r));
    gc();
    turnoSweepRefs();
    expect(size()).toBeLessThan(100);
    expect(size()).toBeGreaterThanOrEqual(20);
    // A role change leaves the old ref to nobody: the next sweep drops it.
    computeAriaRef(buttonNode(kept[0]!, "b0", "link"), options);
    const before = size();
    turnoSweepRefs();
    expect(size()).toBe(before - 1);
  });
});
