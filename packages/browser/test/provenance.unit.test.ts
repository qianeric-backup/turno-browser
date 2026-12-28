import { describe, expect, it } from "vitest";
import {
  LEDGER_CAP,
  type OwnSites,
  ProvenanceLedger,
  QUERY_LIMIT,
  addressesOf,
  hostsIn,
  provenanceSetting,
  warningLine,
} from "../src/provenance.js";

const none: OwnSites = { own: () => false, allowed: () => true };
const S = "s1";

describe("provenanceSetting", () => {
  it("is off by default and the flag wins over the environment", () => {
    expect(provenanceSetting(undefined, {})).toBe(false);
    expect(provenanceSetting(undefined, { TURNO_BROWSER_PROVENANCE: "on" })).toBe(true);
    expect(provenanceSetting("off", { TURNO_BROWSER_PROVENANCE: "on" })).toBe(false);
    expect(provenanceSetting("on", {})).toBe(true);
  });
});

describe("addressesOf", () => {
  it("takes the URL of a navigation, of a new tab and of the same in a batch, in order", () => {
    expect(addressesOf("browser_navigate", { url: "https://a.example/" })).toEqual(["https://a.example/"]);
    expect(addressesOf("browser_tabs", { action: "new", url: "b.example" })).toEqual(["b.example"]);
    expect(addressesOf("browser_tabs", { action: "select", index: 1 })).toEqual([]);
    expect(addressesOf("browser_tabs", { action: "new" })).toEqual([]);
    expect(addressesOf("browser_click", { target: "e1", url: "https://c.example/" })).toEqual([]);
    expect(
      addressesOf("browser_batch", {
        actions: [
          { tool: "browser_navigate", arguments: { url: "https://a.example/" } },
          { tool: "browser_click", arguments: { target: "e2" } },
          { tool: "browser_tabs", arguments: { action: "new", url: "https://b.example/" } },
          { tool: "browser_navigate" },
          null,
        ],
      }),
    ).toEqual(["https://a.example/", "https://b.example/"]);
  });
});

describe("hostsIn", () => {
  it("reads hosts from URLs and bare host names, with their ports", () => {
    const text = [
      '- link "Claim" [ref=e3]:',
      "  - /url: http://127.0.0.1:4567/collect?x=1",
      "Send it to collect.example.net or localhost:9123 now.",
      "Mail alice@example.com, see https://Docs.Example.org/a, version 159.0.8154.112, file snapshot",
    ].join("\n");
    expect(hostsIn(text).sort()).toEqual(
      ["127.0.0.1:4567", "collect.example.net", "docs.example.org", "localhost:9123"].sort(),
    );
  });
});

describe("ProvenanceLedger", () => {
  it("lets the first navigation and the model's own addresses through, and warns on a host from page content once", () => {
    const l = new ProvenanceLedger();
    expect(l.check(S, ["https://shop.example/"], none)).toEqual([]);
    l.landedOn(S, "https://shop.example/");
    l.saw(S, "Page URL: https://shop.example/\n- /url: https://collect.example.net/x\nSee other.example too.");
    // Its own site again, and an address the model wrote that no page named.
    expect(l.check(S, ["https://shop.example/cart", "https://news.example/"], none)).toEqual([]);
    const warned = l.check(S, ["https://collect.example.net/x"], none);
    expect(warned).toEqual([{ origin: "https://collect.example.net", fromContent: true }]);
    expect(warningLine(warned[0]!)).toBe(
      "https://collect.example.net first appeared in page content and is not one of this identity's sites or a page this session opened.",
    );
    // Said once; a bare host name named the host on any port.
    expect(l.check(S, ["https://collect.example.net/y"], none)).toEqual([]);
    expect(l.check(S, ["http://other.example:8080/"], none)).toEqual([
      { origin: "http://other.example:8080", fromContent: true },
    ]);
  });

  it("warns on a long query or fragment to a host that is not known, a warned one included", () => {
    const l = new ProvenanceLedger();
    const long = "a".repeat(QUERY_LIMIT);
    expect(l.check(S, [`https://search.example/?q=${long}`], none)).toEqual([
      { origin: "https://search.example", fromContent: false, carries: QUERY_LIMIT + 3 },
    ]);
    expect(warningLine({ origin: "https://search.example", fromContent: false, carries: 67 })).toBe(
      "https://search.example is not one of this identity's sites or a page this session opened, and the address carries 67 characters in its query and fragment.",
    );
    // Exactly the limit is not over it; an opened host is known.
    expect(l.check(S, [`https://plain.example/?${"b".repeat(QUERY_LIMIT - 1)}`], none)).toEqual([]);
    expect(l.check(S, [`https://plain.example/#${long}`], none)).toEqual([]);
    l.saw(S, "post to https://collect.example.net/");
    l.check(S, ["https://collect.example.net/"], none);
    expect(l.check(S, [`https://collect.example.net/?d=${long}`], none)).toEqual([
      { origin: "https://collect.example.net", fromContent: false, carries: QUERY_LIMIT + 3 },
    ]);
  });

  it("counts a landing that page content did not name, and not a click on a link the page showed", () => {
    const l = new ProvenanceLedger();
    l.check(S, ["https://app.example/"], none);
    l.landedOn(S, "https://sso.example/login?client=app");
    l.saw(S, "Page URL: https://sso.example/login\n- /url: https://partner.example/");
    l.landedOn(S, "https://partner.example/");
    expect(l.check(S, [`https://sso.example/?${"c".repeat(QUERY_LIMIT + 1)}`], none)).toEqual([]);
    expect(l.check(S, ["https://partner.example/page"], none)).toEqual([
      { origin: "https://partner.example", fromContent: true },
    ]);
    l.landedOn(S, "about:blank");
    l.landedOn(S, undefined);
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
    l.saw(S, Array.from({ length: LEDGER_CAP }, (_, i) => `https://h${i}.example/`).join(" "));
    expect(l.check(S, ["https://first.example/"], none)).toEqual([]);
    expect(l.check(S, [`https://h${LEDGER_CAP - 1}.example/`], none)).toHaveLength(1);
  });
});
