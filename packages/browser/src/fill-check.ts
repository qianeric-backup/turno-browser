import type { ElementHandle, Locator, Page } from "patchright-core";
import type { KeyGuard } from "./human-input.js";
import { VaultError } from "./vault.js";

/**
 * The last check before a vault value goes into a page. `browser_login` checks the page's origin
 * and each field's frame when it starts; the page may navigate, or move the focus, between that
 * check and the write. So each field is pinned to its element (an element handle, which dies with
 * its document), and right before a value goes in, the element is read again in the page's
 * isolated world:
 *
 * - its document is still the one in its frame (a frame that navigated leaves the old one
 *   without a window);
 * - that document's origin, and the top-level page's origin, are still among the site's origins;
 * - for a value inserted at the focus, the element holds the focus of its document.
 *
 * Typed values (humanize on) are checked before every key (`KeyGuard`). When a check fails,
 * nothing more is written, and the error names the origins only.
 */

/** Where the element is now, read in the isolated world. */
interface Placement {
  /** The element is still in the document its frame shows. */
  live: boolean;
  origin: string;
  /** The top-level page's origin as the frame sees it; undefined when the browser hides it. */
  top?: string;
  /** The element holds its document's focus. */
  focused: boolean;
  /** What holds the focus instead: "frame" for a child frame. */
  elsewhere?: "frame" | "other";
  /** The field takes text now (visible, enabled, not read-only). */
  ready: boolean;
}

/** Reads (and with `focus`, focuses and selects) the element; runs in the isolated world. */
function place(el: Element, focus: boolean): Placement {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win || !el.isConnected) return { live: false, origin: "", focused: false, ready: false };
  const origin = win.location.origin;
  let top: string | undefined = origin;
  if (win !== win.top) {
    const ancestors = win.location.ancestorOrigins;
    const last = ancestors?.length ? ancestors[ancestors.length - 1] : undefined;
    top = last && last !== "null" ? last : undefined;
  }
  const input = el as HTMLInputElement;
  const rect = el.getBoundingClientRect();
  const ready =
    rect.width > 0 &&
    rect.height > 0 &&
    win.getComputedStyle(el).visibility !== "hidden" &&
    !input.disabled &&
    !input.readOnly;
  if (focus && ready) {
    input.focus();
    if (typeof input.select === "function") input.select();
  }
  const active = doc.activeElement;
  const focused = active === el;
  const elsewhere = focused
    ? undefined
    : active && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(active.tagName)
      ? "frame"
      : "other";
  return { live: true, origin, ...(top ? { top } : {}), focused, ...(elsewhere ? { elsewhere } : {}), ready };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A vault value was not written: its field moved since browser_login checked it. */
export class FieldMoved extends VaultError {}

/** A vault value's field, pinned to its element. */
export class SecretField {
  private constructor(
    private readonly handle: ElementHandle,
    private readonly page: Page,
    private readonly origins: readonly string[],
    /** How errors name the field: "password", "pin". */
    readonly name: string,
  ) {}

  /** Pins the element the locator finds now. */
  static async pin(locator: Locator, page: Page, origins: readonly string[], name: string): Promise<SecretField> {
    const handle = await locator.elementHandle({ timeout: 5_000 }).catch(() => undefined);
    if (!handle) throw new FieldMoved(`the ${name} field left the page; nothing more was filled`);
    return new SecretField(handle, page, origins, name);
  }

  private async read(focus: boolean): Promise<Placement | undefined> {
    return await this.handle.evaluate(place, focus, { isolatedContext: true } as never).catch(() => undefined);
  }

  /** The page's top-level origin as the driver knows it. */
  private pageOrigin(): string {
    try {
      return new URL(this.page.url()).origin;
    } catch {
      return "another page";
    }
  }

  /** Throws when the value may no longer go into this field; the message names origins only. */
  private verdict(at: Placement | undefined, atFocus: boolean): void {
    const pageOrigin = this.pageOrigin();
    const where = `the site's origins (${this.origins.join(", ")})`;
    if (!this.origins.includes(pageOrigin))
      throw new FieldMoved(`the page moved to ${pageOrigin}, not one of ${where}; nothing more was filled`);
    if (!at?.live)
      throw new FieldMoved(
        `the ${this.name} field left the page (its frame navigated or the field was removed); nothing more was filled`,
      );
    if (!this.origins.includes(at.origin))
      throw new FieldMoved(
        `the ${this.name} field is now in a frame of ${at.origin}, not one of ${where}; nothing more was filled`,
      );
    if (at.top !== undefined && !this.origins.includes(at.top))
      throw new FieldMoved(`the page moved to ${at.top}, not one of ${where}; nothing more was filled`);
    if (atFocus && !at.focused)
      throw new FieldMoved(
        `the focus left the ${this.name} field${at.elsewhere === "frame" ? " for another frame" : ""}; nothing more was filled`,
      );
  }

  /** Checks the field now; `atFocus`: the next write goes to the focus, so the field must hold it. */
  async check(atFocus = false): Promise<void> {
    this.verdict(await this.read(false), atFocus);
  }

  /**
   * Fills the value as Playwright's fill does (focus, select, insert the text at the focus), with
   * the check right after the focus and select, and again once the text is in (without the focus
   * then: a page may move it on by itself once a field is complete).
   */
  async fill(value: string, options?: Record<string, unknown>): Promise<void> {
    const timeout = typeof options?.timeout === "number" ? options.timeout : 5_000;
    const until = Date.now() + timeout;
    let at = await this.read(true);
    // A field the page enables or shows a moment later, as Playwright's fill waits for it.
    while (at?.live && !at.ready && Date.now() < until) {
      await sleep(100);
      at = await this.read(true);
    }
    if (at?.live && !at.ready)
      throw new VaultError(`the ${this.name} field does not take text (hidden, disabled or read-only)`);
    this.verdict(at, true);
    if (value) await this.page.keyboard.insertText(value);
    else await this.page.keyboard.press("Delete");
    this.verdict(await this.read(false), false);
  }

  /** Chooses the option whose value or label is `value`, in this element only. */
  async select(value: string): Promise<void> {
    await this.check();
    await this.handle.selectOption([{ value }, { label: value }], { timeout: 5_000 });
  }

  /**
   * Empties the field, if it is still on one of the site's origins; never throws. The value is
   * set in the isolated world, with the input and change events a page listens for, and no key
   * is pressed: the focus may be in another frame by now.
   */
  async clear(): Promise<void> {
    const at = await this.read(false);
    if (!at?.live || !this.origins.includes(at.origin)) return;
    await this.handle
      .evaluate(
        (el) => {
          const field = el as HTMLInputElement;
          if (field.value === "") return;
          field.value = "";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new Event("change", { bubbles: true }));
        },
        undefined,
        { isolatedContext: true } as never,
      )
      .catch(() => {});
  }

  /** The guard for a humanized fill of this field. */
  guard(): KeyGuard {
    return {
      beforeKey: (atFocus) => this.check(atFocus),
      fill: (value, options) => this.fill(value, options),
    };
  }
}
