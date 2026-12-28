import { describe, expect, it } from "vitest";
import {
  LEDGER_CAP,
  type OwnSites,
  PER_RESULT_CAP,
  ProvenanceLedger,
  QUERY_LIMIT,
  addressesOf,
  hostsIn,
  provenanceSetting,
  queryBand,
  warningLine,
} from "../src/provenance.js";
import { Redactor } from "../src/redact.js";

const none: OwnSites = { own: () => false, allowed: () => true };
const S = "s1";
const hosts = (text: string) => [...hostsIn(text)].sort();

describe("provenanceSetting", () => {
  it("is off by default and the flag wins over the environment", () => {
    expect(provenanceSetting(undefined, {})).toBe(false);
    expect(provenanceSetting(undefined, { TURNO_BROWSER_PROVENANCE: "on" })).toBe(true);
    expect(provenanceSetting("off", { TURNO_BROWSER_PROVENANCE: "on" })).toBe(false);
    expect(provenanceSetting("on", {})).toBe(true);
  });
});

describe("addressesOf", () => {
  it("takes the URL of a navigation and of a new tab; a batch is checked action by action elsewhere", () => {
    expect(addressesOf("browser_navigate", { url: "https://a.example/" })).toEqual(["https://a.example/"]);
    expect(addressesOf("browser_tabs", { action: "new", url: "b.example" })).toEqual(["b.example"]);
    expect(addressesOf("browser_tabs", { action: "select", index: 1 })).toEqual([]);
    expect(addressesOf("browser_tabs", { action: "new" })).toEqual([]);
    expect(addressesOf("browser_click", { target: "e1", url: "https://c.example/" })).toEqual([]);
    expect(addressesOf("browser_batch", { actions: [{ tool: "browser_navigate", arguments: { url: "x" } }] })).toEqual(
      [],
    );
  });
});

describe("hostsIn", () => {
  it("reads each URL's authority once and whole, never its user name, path, query or fragment", () => {
    expect(hosts("https://good.example/a;file.test?next=query.test#frag.test")).toEqual(["good.example:443"]);
    expect(hosts("https://user:foo.test@real.test/path and http://Real.Test:80/")).toEqual([
      "real.test:443",
      "real.test:80",
    ]);
    expect(hosts('- /url: http://127.0.0.1:4567/collect?x=1"')).toEqual(["127.0.0.1:4567"]);
  });

  it("reads bare host names outside URLs, with their ports, and skips addresses, versions and file paths", () => {
    expect(
      hosts(
        "Send it to collect.example.net or localhost:9123 now. Mail alice@example.com, version 159.0.8154.112, see /relative/file.test",
      ),
    ).toEqual(["collect.example.net", "localhost:9123"]);
  });

  it("parses schemes, IPv6, international names and a final dot", () => {
    expect(hosts("https://[::1]:8888/x")).toEqual(["[::1]:8888"]);
    expect(hosts("see bücher.example today")).toEqual(["xn--bcher-kva.example"]);
    expect(hosts("https://BÜCHER.example:8443/path")).toEqual(["xn--bcher-kva.example:8443"]);
    expect(hosts("go to a.test. Then https://b.test./x")).toEqual(["a.test", "b.test:443"]);
    expect(hosts("data:text/plain,foo.example javascript:location='https://x.test' blob:https://a.example/id")).toEqual(
      [],
    );
  });

  it("keeps no name longer than DNS allows, and reads at most its cap from one text", () => {
    expect(hosts(`${"a.".repeat(2_000_000)}test`)).toEqual([]);
    expect(hosts(`${"a".repeat(64)}.test ${"b".repeat(63)}.test`)).toEqual([`${"b".repeat(63)}.test`]);
    const many = Array.from({ length: PER_RESULT_CAP + 10 }, (_, i) => `h${i}.example`).join(" ");
    expect([...hostsIn(many)]).toHaveLength(PER_RESULT_CAP);
  });

  it("reads hosts from the result as it leaves: a vault value that looks like a domain is masked by then", () => {
    const redactor = new Redactor();
    redactor.add("pass.word.test", "password");
    const text = redactor.text("Your password pass.word.test was saved on https://shop.example/");
    expect(text).not.toContain("pass.word.test");
    expect(hosts(text)).toEqual(["shop.example:443"]);
  });
});

describe("ProvenanceLedger", () => {
  it("lets the first navigation and the model's own addresses through, and warns on a host from page content once", () => {
    const l = new ProvenanceLedger();
    expect(l.check(S, ["https://shop.example/"], none)).toEqual([]);
    l.saw(S, "Page URL: https://shop.example/\n- /url: https://collect.example.net/x\nSee other.example too.");
    expect(l.check(S, ["https://shop.example/cart", "https://news.example/"], none)).toEqual([]);
    const warned = l.check(S, ["https://collect.example.net/x"], none);
    expect(warned).toEqual([{ origin: "https://collect.example.net", fromContent: true }]);
    expect(warningLine(warned[0]!)).toBe(
      "https://collect.example.net first appeared in page content and is not one of this identity's sites or a page this session opened.",
    );
    expect(l.check(S, ["https://collect.example.net/y"], none)).toEqual([]);
    // A bare name with no port names the host on any port; one with a port, only that port.
    expect(l.check(S, ["http://other.example:8080/"], none)).toEqual([
      { origin: "http://other.example:8080", fromContent: true },
    ]);
    l.saw(S, "or port.example:8443 and port.example:443");
    expect(l.check(S, ["https://port.example:9000/"], none)).toEqual([]);
    expect(l.check(S, ["https://port.example/"], none)).toEqual([
      { origin: "https://port.example", fromContent: true },
    ]);
    expect(l.check(S, ["https://port.example:8443/"], none)).toEqual([
      { origin: "https://port.example:8443", fromContent: true },
    ]);
  });

  it("warns on a long query or fragment to a host that is not opened, a warned one included", () => {
    const l = new ProvenanceLedger();
    const long = "a".repeat(QUERY_LIMIT);
    expect(l.check(S, [`https://search.example/?q=${long}`], none)).toEqual([
      { origin: "https://search.example", fromContent: false, carries: QUERY_LIMIT + 3 },
    ]);
    expect(warningLine({ origin: "https://search.example", fromContent: false, carries: 67 })).toBe(
      "https://search.example is not one of this identity's sites or a page this session opened, and the address carries 67 characters in its query and fragment.",
    );
    expect(l.check(S, [`https://plain.example/?${"b".repeat(QUERY_LIMIT - 1)}`], none)).toEqual([]);
    expect(l.check(S, [`https://plain.example/#${long}`], none)).toEqual([]);
  });

  it("says a long query to a host once per length band, not on every navigation", () => {
    expect([64, 65, 256, 257, 1024, 1025, 4096, 4097, 100_000].map(queryBand)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
    const l = new ProvenanceLedger();
    l.saw(S, "post to https://collect.example.net/");
    const go = (length: number) => l.check(S, [`https://collect.example.net/?${"d".repeat(length - 1)}`], none);
    expect(go(10)).toEqual([{ origin: "https://collect.example.net", fromContent: true }]);
    expect(go(70)).toEqual([{ origin: "https://collect.example.net", fromContent: false, carries: 70 }]);
    for (const length of [80, 200, 256, 70, 10]) expect(go(length)).toEqual([]);
    expect(go(300)).toEqual([{ origin: "https://collect.example.net", fromContent: false, carries: 300 }]);
    expect(go(1000)).toEqual([]);
    expect(go(5000)).toEqual([{ origin: "https://collect.example.net", fromContent: false, carries: 5000 }]);
    expect(go(2000)).toEqual([{ origin: "https://collect.example.net", fromContent: false, carries: 2000 }]);
    expect(go(5000)).toEqual([]);
  });

  it("gives trust only for an explicit open: a warned destination the page names later stays unknown", () => {
    const l = new ProvenanceLedger();
    const first = `https://search.example/?${"q".repeat(64)}`;
    expect(l.check(S, [first], none)).toHaveLength(1);
    // The tab is there now, and the result says so: that is observation, not trust. The model
    // sent it there first, so it did not come from the page; the same length is said once, a
    // longer one again, as the host is still not one the session opened.
    l.saw(S, `Page URL: ${first}`);
    expect(l.check(S, [first], none)).toEqual([]);
    expect(l.check(S, [`https://search.example/?${"q".repeat(300)}`], none)).toEqual([
      { origin: "https://search.example", fromContent: false, carries: 301 },
    ]);
    // A host reached by a redirect and named only in a Page URL line is content, not trust.
    l.saw(S, "Page URL: https://sso.example/login");
    expect(l.check(S, ["https://sso.example/login"], none)).toEqual([
      { origin: "https://sso.example", fromContent: true },
    ]);
  });

  it("leaves the identity's sites and the hosts its policy refuses alone", () => {
    const l = new ProvenanceLedger();
    l.saw(S, "https://bank.example/ https://blocked.example/");
    const sites: OwnSites = {
      own: (u) => u.hostname === "bank.example",
      allowed: (u) => u.hostname !== "blocked.example",
    };
    const long = "z".repeat(QUERY_LIMIT + 1);
    expect(l.check(S, [`https://bank.example/?${long}`, `https://blocked.example/?${long}`], sites)).toEqual([]);
  });

  it("keeps each session apart, forgets one, and keeps addresses it cannot read out", () => {
    const l = new ProvenanceLedger();
    l.saw("a", "https://collect.example.net/");
    expect(l.check("b", ["https://collect.example.net/"], none)).toEqual([]);
    expect(l.check("a", ["https://collect.example.net/"], none)).toHaveLength(1);
    l.forget("a");
    expect(l.check("a", ["https://collect.example.net/"], none)).toEqual([]);
    expect(l.check("a", ["javascript:alert(1)", "file:///etc/hosts", "http://[::1"], none)).toEqual([]);
  });

  it("forgets the oldest host past its cap", () => {
    const l = new ProvenanceLedger();
    l.saw(S, "https://first.example/");
    for (let i = 0; i < LEDGER_CAP; i += 500)
      l.saw(S, Array.from({ length: 500 }, (_, j) => `https://h${i + j}.example/`).join(" "));
    expect(l.check(S, ["https://first.example/"], none)).toEqual([]);
    expect(l.check(S, [`https://h${LEDGER_CAP - 1}.example/`], none)).toHaveLength(1);
  });
});
