import type { ElementHandle, Frame, JSHandle, Locator, Page } from "patchright-core";
import type { KeyGuard } from "./human-input.js";
import { VaultError } from "./vault.js";

/**
 * The last check before a vault value goes into a page. `browser_login` checks the page's origin
 * and each field's frame when it starts; the page may navigate, rebuild a form or move the focus
 * between that check and the write. So each field is pinned to its element (an element handle,
 * which dies with its document) right before it is written, and every write is one step in the
 * page's isolated world that first checks, then writes:
 *
 * - the element is still in the document its frame shows, the one the field was found in;
 * - that document's own origin (`self.origin`, "null" for a sandboxed frame whatever its address),
 *   and the top-level document's, are among the site's origins;
 * - the element is a field of the kind the value goes into (a password input for a password, a
 *   text input for a username or code, a select for a choice), never editable text of another kind;
 * - for a value that goes in at the focus, the element holds the focus of its document, through
 *   open shadow roots, and each frame above it has the focus on the frame that holds it.
 *
 * Without humanize, the value goes in with `execCommand("insertText")` on the element's own
 * document, in the same isolated step as the check, so it can only reach that element; the step
 * then reads the field back. Humanize types real keys at the focus: each key is checked first
 * (`KeyGuard`), and a frame that takes the focus between that check and the key can get at most
 * that one key.
 */

/** The kinds of field a vault value goes into. */
export type FieldKind = "password" | "text" | "secret" | "choice" | "select";

/** What the isolated step found; `reason` set when the value may not go in. */
interface Step {
  /** A failure that names where the field is now (origins only), or why it does not take the value. */
  reason?: string;
  /** The element exists but does not take text yet (hidden, disabled, read-only): wait for it. */
  notReady?: boolean;
  /** A select's option index before a choice. */
  before?: number;
  /** A clear that held. */
  empty?: boolean;
}

interface StepArg {
  mode: "check" | "focus" | "insert" | "select" | "clear" | "read";
  kind: FieldKind;
  origins: readonly string[];
  /** The value for insert and select. */
  value?: string;
  /** For clear: the select's option to go back to. */
  index?: number;
  /** The field's document when it was found; undefined when there is none to compare. */
  doc?: unknown;
  name: string;
}

/**
 * One check-then-act step, in the isolated world: nothing else of the page runs between the check
 * and the write, except the event handlers the write itself fires.
 */
function step(el: Element, a: StepArg): Step {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win || !el.isConnected) return { reason: `the ${a.name} field left the page` };
  if (a.doc !== undefined && a.doc !== doc) return { reason: `the ${a.name} field left the page` };
  const origin = win.origin;
  if (!a.origins.includes(origin))
    return {
      reason: `the ${a.name} field is now in a frame of ${origin === "null" ? "an opaque origin (a sandboxed frame)" : origin}, not one of the site's origins (${a.origins.join(", ")})`,
    };
  // A same-origin top document is read whole; across origins, the browser lists the ancestors.
  let top: string | undefined;
  try {
    top = win.top?.origin;
  } catch {
    top = undefined;
  }
  if (top === undefined) {
    const ancestors = win.location.ancestorOrigins;
    const last = ancestors?.length ? ancestors[ancestors.length - 1] : undefined;
    top = last && last !== "null" ? last : undefined;
  }
  if (top !== undefined && !a.origins.includes(top))
    return { reason: `the page moved to ${top}, not one of the site's origins (${a.origins.join(", ")})` };
  const tag = el.tagName;
  const type = tag === "INPUT" ? ((el as HTMLInputElement).type || "text").toLowerCase() : "";
  const text = ["text", "email", "tel", "number", "search", "url"];
  const fits =
    a.kind === "password"
      ? type === "password"
      : a.kind === "text"
        ? text.includes(type)
        : a.kind === "secret"
          ? type === "password" || type === "tel"
          : a.kind === "choice"
            ? (tag === "INPUT" && text.includes(type)) || tag === "TEXTAREA"
            : tag === "SELECT";
  if (!fits) return { reason: `the ${a.name} field is no longer a field of its kind` };
  const field = el as HTMLInputElement;
  /** The element holds its document's focus, through open shadow roots. */
  const holds = () => {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active === el;
  };
  if (a.mode === "read") return {};
  if (a.mode === "clear") {
    if (tag === "SELECT") {
      const select = el as HTMLSelectElement;
      if (a.index !== undefined && select.selectedIndex !== a.index) {
        select.selectedIndex = a.index;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { empty: a.index === undefined || select.selectedIndex === a.index };
    }
    if (field.value !== "") {
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { empty: field.value === "" };
  }
  if (a.mode === "check") return holds() ? {} : { reason: `the focus left the ${a.name} field` };
  const rect = el.getBoundingClientRect();
  const ready =
    rect.width > 0 &&
    rect.height > 0 &&
    win.getComputedStyle(el).visibility !== "hidden" &&
    !field.disabled &&
    !field.readOnly;
  if (!ready) return { notReady: true };
  if (a.mode === "select") {
    const select = el as HTMLSelectElement;
    const before = select.selectedIndex;
    const option =
      [...select.options].find((o) => o.value === a.value) ?? [...select.options].find((o) => o.label === a.value);
    if (!option) return { reason: `the ${a.name} field has no option for the stored value` };
    option.selected = true;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return { before };
  }
  field.focus();
  if (typeof field.select === "function") field.select();
  if (!holds()) return { reason: `the focus left the ${a.name} field` };
  if (a.mode === "focus") return {};
  const value = a.value ?? "";
  const took = value
    ? doc.execCommand("insertText", false, value)
    : field.value === "" || doc.execCommand("delete", false);
  if (!took || field.value.length !== value.length) return { reason: `the ${a.name} field did not take the value` };
  return {};
}

/** A vault value was not written: its field moved, or did not take it, since the check. */
class FieldMoved extends VaultError {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ISOLATED = { isolatedContext: true } as never;

/** The frames of the page whose document's own origin is one of `origins` (a sandboxed frame's is "null"). */
export async function effectiveFrames(page: Page, origins: readonly string[]): Promise<Frame[]> {
  const out: Frame[] = [];
  for (const frame of page.frames()) {
    let byUrl: string;
    try {
      byUrl = new URL(frame.url()).origin;
    } catch {
      continue;
    }
    if (!origins.includes(byUrl)) continue;
    const own = await frame.evaluate(() => self.origin, undefined, ISOLATED).catch(() => undefined);
    if (own !== undefined && origins.includes(own)) out.push(frame);
  }
  return out;
}

/** A vault value's field, pinned to its element. */
export class SecretField {
  private written = false;
  private index?: number;

  private constructor(
    private readonly handle: ElementHandle,
    private readonly page: Page,
    private readonly origins: readonly string[],
    /** How errors name the field: "password", "pin". */
    readonly name: string,
    private readonly kind: FieldKind,
    private readonly doc: JSHandle | undefined,
  ) {}

  /**
   * The document the field is in now, to tell later that it is still the same one: a form the
   * page rebuilds in that document is found again, a navigation is not.
   */
  static async documentOf(locator: Locator): Promise<JSHandle | undefined> {
    const handle = await locator.elementHandle({ timeout: 5_000 }).catch(() => undefined);
    const doc = await handle?.evaluateHandle((el) => el.ownerDocument, undefined, ISOLATED).catch(() => undefined);
    await handle?.dispose().catch(() => {});
    return doc ?? undefined;
  }

  /**
   * Pins the element the locator finds now, and checks it: in `doc` (when given), on one of the
   * origins, of its kind.
   */
  static async pin(
    locator: Locator,
    page: Page,
    origins: readonly string[],
    name: string,
    kind: FieldKind,
    doc?: JSHandle,
  ): Promise<SecretField> {
    const handle = await locator.elementHandle({ timeout: 5_000 }).catch(() => undefined);
    if (!handle) throw new FieldMoved(`the ${name} field left the page; nothing more was filled`);
    const field = new SecretField(handle, page, origins, name, kind, doc);
    await field.run("read");
    return field;
  }

  private async raw(mode: StepArg["mode"], extra: Partial<StepArg> = {}): Promise<Step> {
    const arg = { mode, kind: this.kind, origins: [...this.origins], name: this.name, ...extra };
    // The document handle travels inside the argument; one from a document since replaced cannot.
    const result = await this.handle
      .evaluate(step, (this.doc ? { ...arg, doc: this.doc } : arg) as never, ISOLATED)
      .catch(() => undefined);
    return (result as Step | undefined) ?? { reason: `the ${this.name} field left the page` };
  }

  /** Runs one step; throws `FieldMoved` when its check failed. */
  private async run(mode: StepArg["mode"], extra: Partial<StepArg> = {}): Promise<Step> {
    await this.top();
    const result = await this.raw(mode, extra);
    if (result.reason) throw new FieldMoved(`${result.reason}; nothing more was filled`);
    return result;
  }

  /** The top-level document's own origin, read in its isolated world, and the page's address. */
  private async top(): Promise<void> {
    const where = `the site's origins (${this.origins.join(", ")})`;
    let byUrl: string;
    try {
      byUrl = new URL(this.page.url()).origin;
    } catch {
      byUrl = "another page";
    }
    if (!this.origins.includes(byUrl))
      throw new FieldMoved(`the page moved to ${byUrl}, not one of ${where}; nothing more was filled`);
    const own = await this.page
      .mainFrame()
      .evaluate(() => self.origin, undefined, ISOLATED)
      .catch(() => undefined);
    if (own === undefined || !this.origins.includes(own))
      throw new FieldMoved(
        `the page moved to ${own === undefined ? "another document" : own === "null" ? "an opaque origin" : own}, not one of ${where}; nothing more was filled`,
      );
  }

  /** Each frame above the field has the focus on the frame that holds it, so keys reach the field's frame. */
  private async framesHoldFocus(): Promise<void> {
    let frame = await this.handle.ownerFrame().catch(() => null);
    for (let parent = frame?.parentFrame(); frame && parent; frame = parent, parent = parent.parentFrame()) {
      const element = await frame.frameElement().catch(() => undefined);
      const holds = await element
        ?.evaluate(
          (el) => {
            let active = el.ownerDocument?.activeElement ?? null;
            while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
            return active === el;
          },
          undefined,
          ISOLATED,
        )
        .catch(() => false);
      if (!holds)
        throw new FieldMoved(`the focus left the ${this.name} field for another frame; nothing more was filled`);
    }
  }

  /** A field that does not take text yet is waited for, as Playwright's fill waits for it. */
  private async whenReady(
    mode: "focus" | "insert" | "select",
    extra: Partial<StepArg>,
    timeout: number,
  ): Promise<Step> {
    const until = Date.now() + timeout;
    for (;;) {
      const result = await this.run(mode, extra);
      if (!result.notReady) return result;
      if (Date.now() >= until)
        throw new VaultError(`the ${this.name} field does not take a value (hidden, disabled or read-only)`);
      await sleep(100);
    }
  }

  /** Checks the field now; with `atFocus`, also that it holds the focus, through the frames above it. */
  async check(atFocus = false): Promise<void> {
    await this.run(atFocus ? "check" : "read");
    if (atFocus) await this.framesHoldFocus();
  }

  /** Writes the value into this element only, in one isolated step with its check (see above). */
  async fill(value: string, options?: Record<string, unknown>): Promise<void> {
    this.written = true;
    await this.whenReady("insert", { value }, timeoutOf(options));
  }

  /** Focuses the field and selects what it holds, so typing replaces it, and checks the focus. */
  async focus(options?: Record<string, unknown>): Promise<void> {
    this.written = true;
    await this.whenReady("focus", {}, timeoutOf(options));
    await this.framesHoldFocus();
  }

  /** Chooses the option whose value or label is `value`, in this element only. */
  async select(value: string): Promise<void> {
    this.written = true;
    const result = await this.whenReady("select", { value }, 5_000);
    this.index = result.before;
  }

  /** Where humanize aims: the field's box, once it is scrolled into view. */
  async box(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    await this.handle.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => {});
    return await this.handle.boundingBox().catch(() => null);
  }

  /** Clicks this element (not whatever a selector finds now), at `position` inside it. */
  async click(options: { position?: { x: number; y: number }; delay?: number; timeout?: number }): Promise<void> {
    await this.handle.click(options);
  }

  /**
   * Empties what this tool wrote here (a select goes back to its option before), when the field is
   * still in a document of the site, and reads it back a moment later: true when it holds no value
   * of the vault, its document gone included; false when the page put a value back or the clear
   * could not run. Never throws.
   */
  async clear(): Promise<boolean> {
    if (!this.written) return true;
    const first = await this.raw("clear", this.index !== undefined ? { index: this.index } : {});
    if (first.reason?.endsWith("left the page")) return true;
    if (first.reason || !first.empty) return false;
    await sleep(50);
    const again = await this.raw("clear", this.index !== undefined ? { index: this.index } : {});
    if (again.reason?.endsWith("left the page")) return true;
    return again.empty === true && !again.reason;
  }

  /** The guard for a humanized fill of this field. */
  guard(): KeyGuard {
    return {
      beforeKey: () => this.check(true),
      fill: (value, options) => this.fill(value, options),
      focus: (options) => this.focus(options),
      box: () => this.box(),
      click: (options) => this.click(options),
    };
  }
}

function timeoutOf(options?: Record<string, unknown>): number {
  return typeof options?.timeout === "number" ? options.timeout : 5_000;
}
