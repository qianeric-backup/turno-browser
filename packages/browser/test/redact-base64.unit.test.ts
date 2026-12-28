import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";

/** A small seeded generator, so every run checks the same cases. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PRINTABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,-./:;<=>?@[]^_{|}~ ";

function secretOf(rand: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += PRINTABLE[Math.floor(rand() * PRINTABLE.length)];
  return out;
}

function bytesOf(rand: () => number, length: number): Buffer {
  return Buffer.from(Array.from({ length }, () => Math.floor(rand() * 256)));
}

type Alphabet = "standard" | "url-safe";

function encode(bytes: Buffer, alphabet: Alphabet, padded: boolean): string {
  let out = bytes.toString("base64");
  if (alphabet === "url-safe") out = out.replace(/\+/g, "-").replace(/\//g, "_");
  return padded ? out : out.replace(/=+$/, "");
}

/**
 * The characters of `blob`'s encoding that hold bits of the secret only: the secret is `length`
 * bytes from byte `at`. Worked out from the bit positions, apart from the code under test.
 */
function secretChars(encoded: string, at: number, length: number): string {
  const first = Math.ceil((8 * at) / 6);
  const end = Math.floor((8 * (at + length)) / 6);
  return encoded.slice(first, end);
}

/** Every run of four characters of `chars`. */
function runsOf(chars: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 4 <= chars.length; i++) out.push(chars.slice(i, i + 4));
  return out;
}

describe("the redactor and base64", () => {
  it("hides a secret's base64 forms at each alignment, in both alphabets, padded or not", () => {
    const rand = seeded(1);
    for (let length = 1; length <= 40; length++) {
      const secret = secretOf(rand, length);
      const r = new Redactor();
      r.add(secret, "app password");
      for (let at = 0; at < 3; at++)
        for (const alphabet of ["standard", "url-safe"] as const)
          for (const padded of [true, false]) {
            // The secret at byte `at` of a blob, then at its very end.
            for (const after of [5, 0]) {
              const blob = Buffer.concat([bytesOf(rand, at), Buffer.from(secret), bytesOf(rand, after)]);
              const encoded = encode(blob, alphabet, padded);
              const text = `Authorization: Basic ${encoded}\n{"blob":"${encoded}"}`;
              const out = r.text(text);
              const chars = secretChars(encoded, at, Buffer.byteLength(secret));
              const where = `length ${length}, byte ${at}, ${alphabet}, ${padded ? "padded" : "unpadded"}, ${after} after`;
              if (length < 4) {
                // Too short to redact at all, as in every other form.
                expect(out, where).toBe(text);
                continue;
              }
              expect(out, where).toContain("[vault: app password]");
              expect(out, where).not.toContain(chars);
              for (const run of runsOf(chars)) expect(out, `${where}: ${run}`).not.toContain(run);
            }
          }
    }
  });

  it("hides the forms in random surroundings, for every kind of value it masks", () => {
    const rand = seeded(2);
    for (let round = 0; round < 300; round++) {
      const secret = secretOf(rand, 4 + Math.floor(rand() * 30));
      const r = new Redactor();
      const kind = round % 4;
      if (kind === 0) r.add(secret, "app password");
      else if (kind === 1) r.addField(secret, "[sensitive]");
      else if (kind === 2) r.addMasked(secret, "[masked]");
      else r.addFromPage(secret, "app key");
      const at = Math.floor(rand() * 40);
      const blob = Buffer.concat([bytesOf(rand, at), Buffer.from(secret), bytesOf(rand, Math.floor(rand() * 40))]);
      const alphabet = rand() < 0.5 ? "standard" : "url-safe";
      const encoded = encode(blob, alphabet, rand() < 0.5);
      const out = r.text(`data:application/octet-stream;base64,${encoded} end`);
      const chars = secretChars(encoded, at, Buffer.byteLength(secret));
      for (const run of runsOf(chars)) expect(out, `round ${round}: ${run}`).not.toContain(run);
      expect(r.covers(encoded), `round ${round}`).toBe(true);
    }
  });

  it("finds the forms the same way when it holds many values, as a long list is searched through an index", () => {
    const rand = seeded(3);
    for (let round = 0; round < 60; round++) {
      const r = new Redactor();
      const secrets = Array.from({ length: 40 }, () => secretOf(rand, 6 + Math.floor(rand() * 20)));
      for (const [i, secret] of secrets.entries()) {
        if (i % 2) r.addMasked(secret, "[masked]");
        else r.add(secret, `password ${i}`);
      }
      const secret = secrets[Math.floor(rand() * secrets.length)] ?? "";
      const at = Math.floor(rand() * 9);
      const blob = Buffer.concat([bytesOf(rand, at), Buffer.from(secret), bytesOf(rand, 7)]);
      const encoded = encode(blob, round % 2 ? "url-safe" : "standard", false);
      const chars = secretChars(encoded, at, Buffer.byteLength(secret));
      const out = r.text(`one ${encoded} two`);
      for (const run of runsOf(chars)) expect(out, `round ${round}: ${run}`).not.toContain(run);
      expect(r.covers(`x${encoded}`), `round ${round}`).toBe(true);
    }
  });

  it("hides the base64 of a value outside ASCII, from its UTF-8 bytes and from btoa's Latin-1 ones", () => {
    const r = new Redactor();
    r.add("contraseña-ñu", "app password");
    for (const bytes of [Buffer.from("x:contraseña-ñu", "utf8"), Buffer.from("x:contraseña-ñu", "latin1")]) {
      const encoded = bytes.toString("base64");
      const out = r.text(`Basic ${encoded}`);
      expect(out).toContain("[vault: app password]");
      expect(out).not.toContain(secretChars(encoded, 2, bytes.length - 2));
    }
  });

  it("hides a user name's base64 wherever it stands, and leaves text without one as it was", () => {
    const r = new Redactor();
    r.addName("jsmith", "app username");
    const header = `Basic ${Buffer.from("jsmith:hunter22").toString("base64")}`;
    expect(r.text(header)).toContain("[vault: app username]");
    const plain = "a page about base64: SGVsbG8gd29ybGQ= and jsmithy";
    expect(r.text(plain)).toBe(plain);
    expect(r.labelsIn(plain, () => true)).toEqual([]);
  });

  it("names the label of a base64 form to a caller that looks for one", () => {
    const r = new Redactor();
    r.add("correct horse battery", "app password");
    const encoded = Buffer.from("user:correct horse battery").toString("base64");
    expect(r.labelsIn(`Authorization: Basic ${encoded}`, (label) => label === "app password")).toEqual([
      "app password",
    ]);
  });
  describe("keeps what the other forms hide, and hides no more than the value", () => {
    const b = (s: string) => Buffer.from(s).toString("base64");
    const latin = (s: string) => Buffer.from(s, "base64").toString("latin1");

    it("leaves a URL's credential masked when a value's base64 starts like its name", () => {
      for (const [name, value] of [
        ["token", latin("tokenA")],
        ["password", latin("passwA")],
        ["secret", latin("secreA")],
      ] as const) {
        const u = new URL("https://example.org/");
        u.searchParams.set(name, "sunshine");
        expect(new Redactor().text(u.href)).not.toContain("sunshine");
        const r = new Redactor();
        r.addField(value, "[field]");
        expect(r.text(u.href), name).not.toContain("sunshine");
      }
    });

    it("hides a value's whole base64 form inside a URL's query", () => {
      const r = new Redactor();
      r.text("https://example.org/?password=sunshine");
      expect(r.covers(b("sunshine"))).toBe(true);
      expect(r.text(`https://example.org/?q=${b("sunshine")}`)).not.toContain(b("sunshine"));
      // Taught by a URL of the same text.
      const fresh = new Redactor();
      const out = fresh.text(`https://example.org/?password=hunter22 then ${b("hunter22")}`);
      expect(out).not.toContain("hunter22");
      expect(out).not.toContain(b("hunter22"));
    });

    it("hides a very long value's base64 without an error that quotes it", () => {
      for (const length of [50_000, 100_000]) {
        const v = "x".repeat(length);
        const r = new Redactor();
        r.addField(v, "[hidden]");
        let out = "";
        expect(() => {
          out = r.text(b(v));
        }).not.toThrow();
        expect(out).toBe("[hidden]");
      }
    });

    it("lets a longer masked value that holds a vault value's base64 keep its whole mark", () => {
      const r = new Redactor();
      r.add("abcdefghi", "a");
      r.addMasked(`${b("abcdefghi")}longsuffix`, "[hidden]");
      expect(r.text(`${b("abcdefghi")}longsuffix`)).toBe("[hidden]");
    });

    it("hides the last character and the padding at every alignment that shares the same inner run", () => {
      for (const length of [4, 7]) {
        const v = "\u00ff".repeat(length);
        const r = new Redactor();
        r.addField(v, "[x]");
        expect(r.text(Buffer.from(v, "latin1").toString("base64")), `length ${length}`).toBe("[x]");
      }
    });

    it("leaves base64 whose edge characters do not hold the value's bits", () => {
      const r = new Redactor();
      r.add("test", "x");
      expect(r.text(b("tesu"))).toBe(b("tesu"));
      expect(r.text(b("test"))).toBe("[vault: x]");
    });

    it("never finds a value inside a mark another value put in", () => {
      for (const fillers of [0, 14]) {
        const r = new Redactor();
        r.addMasked("examplelong", "[sensitive field]");
        r.addMasked(latin("sensiA"), "[other]");
        for (let i = 0; i < fillers; i++) r.addMasked(`filler${i}`, "[filler]");
        expect(r.text("examplelong"), `${fillers} fillers`).toBe("[sensitive field]");
      }
    });
    it("hides a value's whole base64 run, and where another value's own text cuts the run first, shows what it did before", () => {
      for (const add of ["field", "vault"] as const) {
        const alone = new Redactor();
        if (add === "field") alone.addField("abcdefghi", "[x]");
        else alone.add("abcdefghi", "x");
        expect(alone.text(b("abcdefghi")), add).toBe(add === "field" ? "[x]" : "[vault: x]");
        // A known limit: the field's own text "YWJj" is hidden first, and what is left of the run
        // no longer holds the value's form whole. The result is the one redaction gave before
        // base64 was looked for at all, never less hidden.
        const cut = new Redactor();
        if (add === "field") cut.addField("abcdefghi", "[x]");
        else cut.add("abcdefghi", "x");
        cut.addField(b("abc"), "[y]");
        expect(cut.text(b("abcdefghi")), add).toBe(`[y]${b("abcdefghi").slice(4)}`);
      }
    });

    it("hides a form written inside text shaped like a mark, and reports it", () => {
      for (const add of ["field", "vault"] as const) {
        const r = new Redactor();
        if (add === "field") r.addField("abcdefghi", "[x]");
        else r.add("abcdefghi", "x");
        for (const t of [`[masked:${b("abcdefghi")}]`, `%5Bmasked%3A${b("abcdefghi")}%5D`]) {
          expect(r.text(t), `${add} ${t}`).not.toContain(b("abcdefghi"));
          expect(
            r.labelsIn(t, () => true),
            `${add} ${t}`,
          ).toHaveLength(1);
          expect(r.covers(t), `${add} ${t}`).toBe(true);
        }
      }
    });

    it("leaves a URL mark it gave as it is, so the URL can still be put back", () => {
      const r = new Redactor({ markId: () => b("abcdefghi") });
      r.addField("abcdefghi", "[x]");
      const u = "https://example.org/?token=Zq8Lw3Vn5Rt2Yp7Kd4Hs";
      const out = r.text(u);
      expect(out).toBe(`https://example.org/?token=[masked:${b("abcdefghi")}]`);
      expect(r.restoreUrl(out)).toBe(u);
    });

    it("leaves no padding that tells the value's length", () => {
      for (const n of [4, 5, 6]) {
        const v = "abcdefgh".slice(0, n);
        const r = new Redactor();
        r.addField(v, "[x]");
        expect(r.text(b(`${v}Z`)), `length ${n}`).toBe("[x]");
      }
    });

    it("leaves a URL's credential masked when a value's base64 is the start of a longer name", () => {
      for (const name of ["password", "secret", "api_key", "access_token"]) {
        const u = new URL("https://example.org/");
        u.searchParams.set(name, "sunshine");
        expect(new Redactor().text(u.href), name).not.toContain("sunshine");
        const r = new Redactor();
        r.addField(latin(name.slice(0, 6)), "[field]");
        expect(r.text(u.href), name).not.toContain("sunshine");
      }
    });

    it("learns a URL's credential whole, and hides it and its base64 everywhere", () => {
      const v = "abcdefghi";
      const s = `prefix${b(v)}!suffix`;
      const u = new URL("https://example.org/");
      u.searchParams.set("password", s);
      const r = new Redactor();
      r.addField(v, "[x]");
      const out = r.text(`${u.href} ${s}`);
      expect(out).not.toContain("prefix");
      expect(out).not.toContain("suffix");
      expect(r.covers(b(s))).toBe(true);
      expect(r.text(s)).not.toContain("suffix");
      const fresh = new Redactor();
      fresh.addField(v, "[x]");
      expect(fresh.text(`${u.href} ${b(s)}`)).not.toContain(b(s));
    });

    it("hides a name's base64 from the bytes it was given, while the name itself is found in any case", () => {
      const r = new Redactor();
      r.addName("admin", "app username");
      expect(r.text("ADMIN signed in")).toBe("[vault: app username] signed in");
      expect(r.text(`Basic ${b("admin:x")}`)).toBe("Basic [vault: app username]");
      expect(r.text(`Basic ${b("ADMIN:x")}`)).toBe(`Basic ${b("ADMIN:x")}`);
    });

    it("reads one long run once", () => {
      const r = new Redactor();
      r.addField("abcdef", "[x]");
      const t = b("abcdef").repeat(8000);
      expect(t.length).toBe(64_000);
      r.text(t);
      const began = performance.now();
      const out = r.text(t);
      expect(performance.now() - began).toBeLessThan(100);
      expect(out).toBe("[x]");
    });

    it("takes 200 kB of overlapping finds without an error", () => {
      const v = "abcdefghi";
      const r = new Redactor();
      r.addField("aaaa", "[y]");
      r.addField(v, "[x]");
      let out = "";
      expect(() => {
        out = r.text(`${"a".repeat(200_000)} ${b(v)}`);
      }).not.toThrow();
      expect(out).not.toContain(b(v));
      expect(out.endsWith(" [x]")).toBe(true);
    });

    it("stays linear with many marks and many finds in one text", () => {
      const r = new Redactor();
      r.addField("abcdef", "[x]");
      const n = 32_000;
      const t = "[masked] ".repeat(n) + `${b("abcdef")} `.repeat(n);
      const began = performance.now();
      const out = r.text(t);
      expect(performance.now() - began).toBeLessThan(5_000);
      expect(out).not.toContain(b("abcdef"));
      expect(out.split("[x]")).toHaveLength(n + 1);
    });
  });
});
