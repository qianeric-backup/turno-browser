import { type DriverPatch, marker } from "./format.js";

/**
 * Refs that hold while an element stays in its document, for the snapshots the driver's injected
 * script writes (`ariaSnapshot({ mode: "ai" })`, which turno-browser's page snapshots are) and
 * the `aria-ref=` selectors that act on them.
 *
 * The driver already numbers refs per document and keeps a ref on its element, but it gives the
 * element a new ref whenever its accessible name changes (a counter, a button that now says
 * something else), and it finds a ref only among the elements of the last snapshot: after a
 * snapshot of part of the page, or of a page where an element was briefly covered, a ref the
 * model read earlier no longer works although its element is still there. With this patch:
 *
 * - an element keeps its ref when only its name changes; a new role still gives it a new ref,
 *   since a different role is a different control to act on;
 * - an `aria-ref=` selector that the last snapshot does not know looks up the element that ref
 *   was given to in this document, if it is still in the document and still holds that ref.
 *
 * Refs are never given twice in a document (the driver's counter only grows), so a ref either
 * finds its own element or nothing, and a removed element's ref fails as before. The driver's
 * counter on the element is the key: the CDP `backendNodeId` names the same node for the same
 * lifetime, but reading it would take one round trip per element for every snapshot. The lookup
 * table holds weak references, so it keeps no removed element alive, and it drops the dead ones
 * as it grows.
 */

const ID = "stable-refs";

/** Code as it stands inside the single-quoted string that holds the injected script. */
function inInjectedSource(code: string): string {
  return code.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n");
}

/**
 * Added next to the driver's ref counter: the table of the refs this document gave out, kept
 * by remember(), and the lookup the `aria-ref` engine falls back to.
 */
const HELPERS = `var turnoRefs = new Map();
var turnoRefsSweepAt = 1024;
function turnoRememberRef(ref, element) {
  if (typeof WeakRef !== "function")
    return;
  const held = turnoRefs.get(ref);
  if (held && held.deref() === element)
    return;
  turnoRefs.set(ref, new WeakRef(element));
  if (turnoRefs.size < turnoRefsSweepAt)
    return;
  for (const [key, value] of turnoRefs) {
    const kept = value.deref();
    if (!kept || !kept._ariaRef || kept._ariaRef.ref !== key)
      turnoRefs.delete(key);
  }
  turnoRefsSweepAt = Math.max(1024, turnoRefs.size * 2);
}
function turnoRefLookup(ref, document) {
  const held = turnoRefs.get(ref);
  const element = held && held.deref();
  if (!element || !element.isConnected || element.ownerDocument !== document)
    return [];
  if (!element._ariaRef || element._ariaRef.ref !== ref)
    return [];
  return [element];
}
`;

const COUNTER = "var lastRef = 0;\nfunction toInternalOptions(options) {";

const KEEP_REF = `  let ariaRef = element._ariaRef;
  if (!ariaRef || ariaRef.role !== ariaNode.role || ariaRef.name !== ariaNode.name) {
    ariaRef = { role: ariaNode.role, name: ariaNode.name, ref: ((_a = options.refPrefix) != null ? _a : "") + "e" + ++lastRef };
    element._ariaRef = ariaRef;
  }
  ariaNode.ref = ariaRef.ref;`;

const REF_ENGINE = `      const result = (_b = (_a = this._lastAriaSnapshotForQuery) == null ? void 0 : _a.info) == null ? void 0 : _b.get(selector);
      return result && result.element.isConnected ? [result.element] : [];`;

export const STABLE_REFS: DriverPatch = {
  id: ID,
  setting: "--stable-refs",
  reason:
    "Snapshot refs change when an element's name changes and only the last snapshot's refs resolve; this keeps each element's ref, and lets an earlier ref find its element, while the element stays in its document.",
  edits: [
    {
      anchor: inInjectedSource(COUNTER),
      replacement: inInjectedSource(
        COUNTER.replace("var lastRef = 0;\n", `var lastRef = 0;\n${marker(ID)}\n${HELPERS}`),
      ),
    },
    {
      anchor: inInjectedSource(KEEP_REF),
      replacement: inInjectedSource(
        KEEP_REF.replace(
          "  let ariaRef = element._ariaRef;\n",
          `  let ariaRef = element._ariaRef;
  ${marker(ID)}
  if (ariaRef && ariaRef.role === ariaNode.role && ariaRef.name !== ariaNode.name) {
    ariaRef = { role: ariaRef.role, name: ariaNode.name, ref: ariaRef.ref };
    element._ariaRef = ariaRef;
  }
`,
        ).replace(
          "  ariaNode.ref = ariaRef.ref;",
          "  turnoRememberRef(ariaRef.ref, element);\n  ariaNode.ref = ariaRef.ref;",
        ),
      ),
    },
    {
      anchor: inInjectedSource(REF_ENGINE),
      replacement: inInjectedSource(
        REF_ENGINE.replace(
          "      return result && result.element.isConnected ? [result.element] : [];",
          `      ${marker(ID)}
      if (result)
        return result.element.isConnected ? [result.element] : [];
      return turnoRefLookup(selector, this.document);`,
        ),
      ),
    },
  ],
};
