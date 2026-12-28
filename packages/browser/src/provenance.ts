/**
 * Where a destination came from, with `--provenance on` (`TURNO_BROWSER_PROVENANCE=on`): a
 * per-session ledger that adds one warning line to the result of a call that sends the browser to
 * an address the model wrote, when that address's host first appeared in page content the session
 * was shown and is not one of the identity's sites or a page the session opened, or when it
 * carries a long query and fragment to such a host. It warns and never blocks: the call runs as
 * the model asked. Under the call's result:
 *
 *     ### Provenance
 *     https://collect.example.net first appeared in page content and is not one of this identity's sites or a page this session opened.
 *
 * The ledger keeps hosts only (`url.host`: the host name, and its port when it is not the
 * default), never page text or a URL's path, query or fragment, and each of its sets is capped.
 *
 * - Content: the hosts that appeared in the text of a result the session got (a snapshot, a read,
 *   a find, an evaluate, a batch's lines), as a URL or as a bare host name.
 * - Opened: the hosts the session sent the browser to by address with no warning.
 * - Landed: the hosts the session's tab was on after a call when that host had not appeared in
 *   page content before (a redirect from a site it opened, a sign-in page that site sends to).
 *   A click on a link the page showed lands on a host that did appear, so it does not count.
 * - Warned: the hosts a "first appeared in page content" warning named, so that one is said once.
 *
 * The identity's sites are its vault's hosts and, with a policy, its allowed domains; a host the
 * policy does not allow gets no warning, because the policy refuses that navigation.
 */

/** The heading of the result's section with the warnings. */
export const PROVENANCE_HEADING = "Provenance";

/** A query and fragment longer than this, on a host that is not known, is warned about. */
export const QUERY_LIMIT = 64;

/** Most hosts each set of a session's ledger keeps; the oldest goes first. */
export const LEDGER_CAP = 2000;

/** Most sessions the ledger keeps at once; the one used longest ago goes first. */
const SESSION_CAP = 64;

/** `--provenance`, else `TURNO_BROWSER_PROVENANCE`: on, true or 1 turns it on; off by default. */
export function provenanceSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_PROVENANCE ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}

/** The URL `browser_navigate` loads for what the model typed: upstream adds a scheme the same way. */
function loadedUrl(input: string): URL | undefined {
  try {
    return new URL(input);
  } catch {
    try {
      return new URL(input.startsWith("localhost") ? `http://${input}` : `https://${input}`);
    } catch {
      return undefined;
    }
  }
}

/**
 * The addresses a call sends the browser to because the model wrote them: `browser_navigate`'s
 * URL, a new tab's (`browser_tabs` with action "new"), and those of the same two in a
 * `browser_batch`'s actions, in order. Other tools do not take an address to open.
 */
export function addressesOf(name: string, args: Record<string, unknown>): string[] {
  const one = (tool: string, a: Record<string, unknown> | undefined): string[] => {
    if (!a || typeof a.url !== "string" || !a.url) return [];
    if (tool === "browser_navigate") return [a.url];
    if (tool === "browser_tabs" && a.action === "new") return [a.url];
    return [];
  };
  if (name !== "browser_batch") return one(name, args);
  const actions = Array.isArray(args.actions) ? args.actions : [];
  return actions.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const { tool, arguments: inner } = a as { tool?: unknown; arguments?: unknown };
    return typeof tool === "string" ? one(tool, inner as Record<string, unknown> | undefined) : [];
  });
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>`()[\]{}\\]+/gi;
// A bare host name (two labels or more, the last of letters) or an IPv4 address, with a port or not.
const HOST_IN_TEXT =
  /(?<![\w.@/-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::(\d{1,5}))?(?![\w-])/gi;

/** The hosts (`url.host` form, lowercase) that a text names, as URLs or bare host names. */
export function hostsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(URL_IN_TEXT)) {
    try {
      const host = new URL(m[0]).host;
      if (host) out.add(host.toLowerCase());
    } catch {
      /* not a URL after all */
    }
  }
  for (const m of text.matchAll(HOST_IN_TEXT)) {
    const host = m[1]!.toLowerCase();
    out.add(m[2] ? `${host}:${m[2]}` : host);
  }
  return [...out];
}

/** The identity's own sites: its vault's host names and, with a policy, its allowed domains. */
export interface OwnSites {
  /** True for a host of the identity's vault or of its policy's allowed domains. */
  own(url: URL): boolean;
  /** False for a host the identity's policy does not allow (it refuses the navigation). */
  allowed(url: URL): boolean;
}

/** A capped set that forgets its oldest entry first. */
class Capped {
  private readonly items = new Set<string>();
  has(item: string): boolean {
    return this.items.has(item);
  }
  add(item: string): void {
    this.items.delete(item);
    this.items.add(item);
    if (this.items.size > LEDGER_CAP) this.items.delete(this.items.values().next().value!);
  }
}

interface SessionLedger {
  content: Capped;
  opened: Capped;
  landed: Capped;
  warned: Capped;
}

/** What a warning says about one address: a host from page content, a long query, or both. */
export interface Verdict {
  origin: string;
  fromContent: boolean;
  /** The length of the query and fragment, when it is over `QUERY_LIMIT`. */
  carries?: number;
}

/** The warning line for one verdict: the origin and a length, never the address's path or query. */
export function warningLine(v: Verdict): string {
  const notKnown = "is not one of this identity's sites or a page this session opened";
  const carries =
    v.carries === undefined ? "" : `, and the address carries ${v.carries} characters in its query and fragment`;
  return v.fromContent
    ? `${v.origin} first appeared in page content and ${notKnown}${carries}.`
    : `${v.origin} ${notKnown}${carries}.`;
}

export class ProvenanceLedger {
  private readonly sessions = new Map<string, SessionLedger>();

  private of(session: string): SessionLedger {
    let s = this.sessions.get(session);
    if (s) {
      this.sessions.delete(session);
    } else {
      s = { content: new Capped(), opened: new Capped(), landed: new Capped(), warned: new Capped() };
      if (this.sessions.size >= SESSION_CAP) this.sessions.delete(this.sessions.keys().next().value!);
    }
    this.sessions.set(session, s);
    return s;
  }

  /**
   * The verdicts for the addresses a call is about to open, in order, and the ledger updated as
   * though each opened: an address with no warning makes its host opened, one from page content
   * makes it warned (said once; a long query on it is still said).
   */
  check(session: string, addresses: readonly string[], sites: OwnSites): Verdict[] {
    const s = this.of(session);
    const out: Verdict[] = [];
    for (const address of addresses) {
      const url = loadedUrl(address);
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) continue;
      if (sites.own(url) || !sites.allowed(url)) continue;
      const host = url.host.toLowerCase();
      const hostname = url.hostname.toLowerCase();
      const known = s.opened.has(host) || s.landed.has(host);
      // A bare host name in the text, with no port, names the host on any port.
      const seen = s.content.has(host) || s.content.has(hostname);
      const fromContent = !known && !s.warned.has(host) && seen;
      const tail = url.search.length + url.hash.length;
      const carries = !known && tail > QUERY_LIMIT ? tail : undefined;
      if (!fromContent && carries === undefined) {
        // A host from page content already named in a warning stays out of opened, so a long
        // query to it is still said.
        if (!s.warned.has(host)) s.opened.add(host);
        continue;
      }
      if (fromContent) s.warned.add(host);
      out.push({ origin: url.origin, fromContent, ...(carries === undefined ? {} : { carries }) });
    }
    return out;
  }

  /** The tab's address after a call: its host counts as landed unless page content named it first. */
  landedOn(session: string, address: string | undefined): void {
    if (!address) return;
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    const s = this.of(session);
    const host = url.host.toLowerCase();
    if (!s.content.has(host) && !s.warned.has(host)) s.landed.add(host);
  }

  /** The hosts a result's text names, as page content the session was shown. */
  saw(session: string, text: string): void {
    const s = this.of(session);
    for (const host of hostsIn(text)) s.content.add(host);
  }

  forget(session: string): void {
    this.sessions.delete(session);
  }
}
