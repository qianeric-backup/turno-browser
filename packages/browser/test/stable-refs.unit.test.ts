import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

/** computeAriaRef() and the lookup of the patched script, run on plain objects. */
function patchedRefs() {
  const script = injectedScript(applyDriverPatches(readFileSync(driverPath, "utf8"), [STABLE_REFS]).source);
  const counter = script.slice(script.indexOf("var lastRef = 0;"), script.indexOf("function toInternalOptions("));
  const compute = topLevel(script, "function computeAriaRef(ariaNode, options) {");
  return new Function(
    `const ariaNodeElement = (node) => node.element;\n${counter}\n${compute}\nreturn { computeAriaRef, turnoRefLookup, size: () => turnoRefs.size };`,
  )() as {
    computeAriaRef(node: object, options: object): void;
    turnoRefLookup(ref: string, document: object): FakeElement[];
    size(): number;
  };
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

  it("never gives a ref twice, and drops the refs of elements gone from its table as it grows", () => {
    const { computeAriaRef, size } = patchedRefs();
    const doc = {};
    const options = { refs: "interactable", refPrefix: "" };
    const seen = new Set<string>();
    const elements: FakeElement[] = [];
    for (let i = 0; i < 3000; i++) {
      const element: FakeElement = { isConnected: true, ownerDocument: doc };
      elements.push(element);
      const node = {
        role: "button",
        name: `b${i}`,
        element,
        box: { visible: true },
        receivesPointerEvents: true,
        ref: "",
      };
      computeAriaRef(node, options);
      expect(seen.has(node.ref)).toBe(false);
      seen.add(node.ref);
      // Half of them change role, so their first ref is no longer theirs.
      if (i % 2) computeAriaRef({ ...node, role: "link", ref: "" }, options);
    }
    expect(size()).toBeLessThan(4500);
  });
});
