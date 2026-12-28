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
 *   was given to in this document;
 * - either way, a ref finds its element only while the element is in the document that gave the
 *   ref and still holds that ref (an element moved into another document finds nothing);
 * - a frame's refs continue from one document to the next (a reload, a navigation of the page or
 *   of a frame): the driver numbers each document from e1, so after a navigation an earlier
 *   document's ref could name an element of the new one. The server keeps, per frame, the
 *   highest ref number a snapshot of that frame gave out, and each snapshot starts its document's
 *   counter there, so a ref is never given twice in a frame and a ref from an earlier document
 *   finds nothing.
 *
 * The driver's counter on the element is the key: the CDP `backendNodeId` names the same node for
 * the same lifetime, but reading it would take one round trip per element for every snapshot.
 * The lookup table holds weak references, so it keeps no removed element alive, and each
 * snapshot drops the entries whose element is gone or holds another ref.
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
function turnoRememberRef(ref, element) {
  if (typeof WeakRef !== "function")
    return;
  const held = turnoRefs.get(ref);
  if (held && held.deref() === element)
    return;
  turnoRefs.set(ref, new WeakRef(element));
}
function turnoSweepRefs() {
  for (const [key, value] of turnoRefs) {
    const kept = value.deref();
    if (!kept || !kept._ariaRef || kept._ariaRef.ref !== key)
      turnoRefs.delete(key);
  }
}
function turnoRefHolds(element, ref, document) {
  return !!element && element.isConnected && element.ownerDocument === document && !!element._ariaRef && element._ariaRef.ref === ref;
}
function turnoRefLookup(ref, document) {
  const held = turnoRefs.get(ref);
  const element = held && held.deref();
  return turnoRefHolds(element, ref, document) ? [element] : [];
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

const SNAPSHOT = `    options = { ...options, refPrefix: this._frameSeq && options.mode === "ai" ? "f" + this._frameSeq : "" };
    const ariaSnapshot = generateAriaTree(node, options);
    const rendered = renderAriaTreeAsJSON(ariaSnapshot, options);
    this._lastAriaSnapshotForQuery = ariaSnapshot;
    return {
      json: rendered.json,`;

/** The server side, outside the injected script: the options each frame's snapshot is asked with. */
const SNAPSHOT_OPTIONS = `              mode: options.mode ?? "default",
              doNotRenderActive: options.doNotRenderActive,`;

const SNAPSHOT_RESULT = "        return { ...resolved.result, resolvedFrame: resolved.frame };";

export const STABLE_REFS: DriverPatch = {
  id: ID,
  setting: "--stable-refs",
  reason:
    "Snapshot refs change when an element's name changes, only the last snapshot's refs resolve, and a frame's next document numbers refs from e1 again; this keeps each element's ref while it stays in its document, lets an earlier ref find it, and never gives a ref twice in a frame.",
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
        return turnoRefHolds(result.element, selector, this.document) ? [result.element] : [];
      return turnoRefLookup(selector, this.document);`,
        ),
      ),
    },
    {
      anchor: inInjectedSource(SNAPSHOT),
      replacement: inInjectedSource(
        SNAPSHOT.replace(
          "    const ariaSnapshot = generateAriaTree(node, options);\n",
          `    ${marker(ID)}
    const turnoBase = options.turnoRefBases ? options.turnoRefBases[this._frameSeq] : void 0;
    if (typeof turnoBase === "number" && turnoBase > lastRef)
      lastRef = turnoBase;
    const ariaSnapshot = generateAriaTree(node, options);
    turnoSweepRefs();
`,
        ).replace("      json: rendered.json,", "      turnoLastRef: lastRef,\n      json: rendered.json,"),
      ),
    },
    {
      anchor: SNAPSHOT_OPTIONS,
      replacement: `${SNAPSHOT_OPTIONS}
              ${marker(ID)}
              turnoRefBases: Object.fromEntries(frame._page.frameManager.frames().map((f) => [f.seq, f._turnoRefNext || 0])),`,
    },
    {
      anchor: SNAPSHOT_RESULT,
      replacement: `        ${marker(ID)}
        if (typeof resolved.result.turnoLastRef === "number")
          resolved.frame._turnoRefNext = Math.max(resolved.frame._turnoRefNext || 0, resolved.result.turnoLastRef);
${SNAPSHOT_RESULT}`,
    },
  ],
};
