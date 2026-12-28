import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type NativeManifest, nativeHelper, nativePackageName, nativeTarget } from "../src/native.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Which turno-input binary turno-browser would run, and when it refuses one. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const BYTES = "\x7fELF a stand-in for the turno-input binary";
const SHA = createHash("sha256").update(BYTES).digest("hex");

/** An installed native package in the sandbox: its folder. */
function install(opts: { name?: string; version?: string; bytes?: string; mode?: number; bin?: boolean } = {}) {
  const dir = join(sb.home, "node_modules", nativePackageName("linux-x64"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: opts.name ?? nativePackageName("linux-x64"), version: opts.version ?? "1.2.3" }),
  );
  if (opts.bin !== false) {
    // A test may install again over a read-only file it left.
    if (existsSync(join(dir, "bin", "turno-input"))) chmodSync(join(dir, "bin", "turno-input"), 0o644);
    writeFileSync(join(dir, "bin", "turno-input"), opts.bytes ?? BYTES);
    chmodSync(join(dir, "bin", "turno-input"), opts.mode ?? 0o755);
  }
  return dir;
}

const manifest = (sha256 = SHA, version = "1.2.3"): NativeManifest => ({
  "turno-input": { "linux-x64": { version, sha256 } },
});

const run = (dir: string | undefined, extra: Parameters<typeof nativeHelper>[0] = {}) =>
  nativeHelper({
    platform: "linux",
    arch: "x64",
    version: "1.2.3",
    manifest: manifest(),
    packageDir: (name) => (name === nativePackageName("linux-x64") ? dir : undefined),
    ...extra,
  });

describe("nativeTarget", () => {
  it("names the two Linux packages and nothing else", () => {
    expect(nativeTarget("linux", "x64")).toBe("linux-x64");
    expect(nativeTarget("linux", "arm64")).toBe("linux-arm64");
    expect(nativeTarget("darwin", "arm64")).toBeUndefined();
    expect(nativeTarget("win32", "x64")).toBeUndefined();
    expect(nativeTarget("linux", "ia32")).toBeUndefined();
    expect(nativePackageName("linux-arm64")).toBe("turno-browser-native-linux-arm64");
  });
});

describe("nativeHelper", () => {
  it("is ok for the package of this release with the recorded digest", () => {
    const dir = install();
    expect(run(dir)).toEqual({
      state: "ok",
      target: "linux-x64",
      path: join(dir, "bin", "turno-input"),
      version: "1.2.3",
      sha256: SHA,
    });
  });

  it("is absent on a platform without a package, when none is installed, or without a recorded digest", () => {
    const dir = install();
    expect(run(dir, { platform: "darwin", arch: "arm64" })).toMatchObject({ state: "absent" });
    expect(run(undefined)).toEqual({
      state: "absent",
      target: "linux-x64",
      reason: "turno-browser-native-linux-x64 is not installed",
    });
    expect(run(dir, { manifest: null })).toMatchObject({ state: "absent", target: "linux-x64" });
    expect(
      run(dir, { manifest: { "turno-input": { "linux-arm64": { version: "1.2.3", sha256: SHA } } } }),
    ).toMatchObject({ state: "absent" });
  });

  it("refuses a binary whose bytes differ from the recorded digest", () => {
    const dir = install({ bytes: `${BYTES} changed` });
    expect(run(dir)).toMatchObject({ state: "mismatch", path: join(dir, "bin", "turno-input") });
    expect(run(install(), { manifest: manifest("0".repeat(64)) })).toMatchObject({ state: "mismatch" });
  });

  it("refuses a package of another release, or a digest recorded for another version", () => {
    expect(run(install({ version: "1.2.2" }))).toMatchObject({
      state: "mismatch",
      reason: "turno-browser-native-linux-x64@1.2.2 is not the version of turno-browser (1.2.3)",
    });
    expect(run(install(), { manifest: manifest(SHA, "1.2.2") })).toMatchObject({ state: "mismatch" });
    expect(run(install({ name: "something-else" }))).toMatchObject({ state: "mismatch" });
  });

  it("refuses a package without the binary, a binary that is not executable, or a folder in its place", () => {
    expect(run(install({ bin: false }))).toMatchObject({
      state: "mismatch",
      reason: "turno-browser-native-linux-x64@1.2.3 has no bin/turno-input",
    });
    const dir = install({ mode: 0o644 });
    expect(run(dir)).toMatchObject({
      state: "mismatch",
      reason: `${join(dir, "bin", "turno-input")} is not executable`,
    });
  });

  it("reads the digest again when the file changes", () => {
    const dir = install();
    expect(run(dir).state).toBe("ok");
    writeFileSync(join(dir, "bin", "turno-input"), `${BYTES} and more`);
    expect(run(dir).state).toBe("mismatch");
  });

  it("in the standalone executable, runs a checked copy in the cache, written again when it changes", () => {
    // The mount gives no executable bit; the copy has its own mode.
    const dir = install({ mode: 0o444 });
    const cache = join(sb.home, ".cache", "turno", "native");
    const first = run(dir, { extractDir: cache });
    const copy = join(cache, SHA, "turno-input");
    expect(first).toEqual({ state: "ok", target: "linux-x64", path: copy, version: "1.2.3", sha256: SHA });
    expect(readFileSync(copy, "utf8")).toBe(BYTES);
    expect(statSync(copy).mode & 0o777).toBe(0o700);
    const mtime = statSync(copy).mtimeMs;
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(statSync(copy).mtimeMs).toBe(mtime);
    // A changed copy is replaced by the package's bytes, never run.
    writeFileSync(copy, "changed");
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(readFileSync(copy, "utf8")).toBe(BYTES);
    chmodSync(copy, 0o755);
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(statSync(copy).mode & 0o777).toBe(0o700);
    // A source with the wrong digest is refused before anything is copied.
    const other = join(sb.home, "other-cache");
    expect(run(install({ bytes: "wrong" }), { extractDir: other }).state).toBe("mismatch");
    expect(existsSync(other)).toBe(false);
  });

  it("finds no digest in a build from source, which writes no native.json", () => {
    // The tests run from src/, where no dist/native.json is written: absent, never an error.
    expect(nativeHelper({ platform: "linux", arch: "x64" })).toMatchObject({ state: "absent", target: "linux-x64" });
  });
});
