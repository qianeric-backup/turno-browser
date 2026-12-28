// The turno-input binary turno-browser runs on Linux. It comes from the optional package of this
// platform (turno-browser-native-linux-x64 or -arm64), which npm installs only on a matching
// machine. The release workflow builds the binary, stages it in that package, and records its
// SHA-256 in turno-browser's own dist/native.json, in the same run that packs both. A binary is
// used only when its package has turno-browser's version and its bytes have the recorded digest.
// That catches a partial install, a package from another release, or a corrupted file. It is not
// a defense against someone who can write to node_modules: they could change turno-browser too.
// The standalone executable holds the package in a read-only mount nothing can execute from, so
// there the binary is copied to the user's cache, named by its digest, and that copy is checked
// the same way each time.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

/** The platforms that have a turno-input package: `${process.platform}-${process.arch}`. */
export const NATIVE_TARGETS = ["linux-x64", "linux-arm64"] as const;
export type NativeTarget = (typeof NATIVE_TARGETS)[number];

/** dist/native.json: per target, the version and digest of the binary packed with this release. */
export interface NativeManifest {
  "turno-input"?: Partial<Record<NativeTarget, { version: string; sha256: string }>>;
}

export type NativeHelper =
  | { state: "ok"; target: NativeTarget; path: string; version: string; sha256: string }
  /** No package for this platform, none installed, or a build that recorded no digest. */
  | { state: "absent"; target?: NativeTarget; reason: string }
  /** A binary is there but must not run: wrong version, wrong digest, or not a file. */
  | { state: "mismatch"; target: NativeTarget; path?: string; reason: string };

export interface NativeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** turno-browser's version; read from its package.json by default. */
  version?: string;
  /** dist/native.json; read beside this module by default (undefined when there is none). */
  manifest?: NativeManifest | null;
  /** The folder of an installed package by name, or undefined; Node's resolution by default. */
  packageDir?: (name: string) => string | undefined;
  /**
   * The folder the binary is copied to before it runs, or undefined to run it where it is.
   * Default: in the standalone executable, $XDG_CACHE_HOME/turno/native (else ~/.cache).
   */
  extractDir?: string;
}

/** Where the standalone executable copies turno-input: beside turno's compile cache. */
export function nativeCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "turno", "native");
}

const HERE = dirname(fileURLToPath(import.meta.url));

export function nativePackageName(target: NativeTarget): string {
  return `turno-browser-native-${target}`;
}

export function nativeTarget(platform: string, arch: string): NativeTarget | undefined {
  const t = `${platform}-${arch}`;
  return (NATIVE_TARGETS as readonly string[]).includes(t) ? (t as NativeTarget) : undefined;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function defaultPackageDir(name: string): string | undefined {
  try {
    return dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
  } catch {
    return undefined;
  }
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// The digest of a file only changes with its size or mtime; doctor and the input layer both ask.
const digests = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

function digestOf(file: string, size: number, mtimeMs: number): string {
  const seen = digests.get(file);
  if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return seen.sha256;
  const sha256 = sha256File(file);
  digests.set(file, { size, mtimeMs, sha256 });
  return sha256;
}

/** Where turno-input is for this machine, and whether turno-browser may run it. */
export function nativeHelper(opts: NativeOptions = {}): NativeHelper {
  const target = nativeTarget(opts.platform ?? process.platform, opts.arch ?? process.arch);
  if (!target) return { state: "absent", reason: "no turno-input package for this platform" };
  const manifest =
    opts.manifest === undefined ? readJson<NativeManifest>(join(HERE, "native.json")) : (opts.manifest ?? undefined);
  const want = manifest?.["turno-input"]?.[target];
  if (!want) return { state: "absent", target, reason: "this turno-browser build records no turno-input digest" };
  const name = nativePackageName(target);
  const dir = (opts.packageDir ?? defaultPackageDir)(name);
  if (!dir) return { state: "absent", target, reason: `${name} is not installed` };
  const version = opts.version ?? readJson<{ version: string }>(join(HERE, "..", "package.json"))?.version;
  const pkg = readJson<{ name?: string; version?: string }>(join(dir, "package.json"));
  if (pkg?.name !== name || !pkg.version || pkg.version !== version || want.version !== version)
    return {
      state: "mismatch",
      target,
      reason: `${name}@${pkg?.version ?? "?"} is not the version of turno-browser (${version ?? "?"})`,
    };
  const path = join(dir, "bin", "turno-input");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return { state: "mismatch", target, reason: `${name}@${pkg.version} has no bin/turno-input` };
  }
  if (!st.isFile()) return { state: "mismatch", target, path, reason: `${path} is not a file` };
  const extractDir = "extractDir" in opts ? opts.extractDir : isSea() ? nativeCacheDir() : undefined;
  // npm keeps the mode the tarball records, and the release workflow packs the binary as 755. A
  // copy gets its own mode, so the source's does not matter then.
  if (!extractDir && (st.mode & 0o111) === 0)
    return { state: "mismatch", target, path, reason: `${path} is not executable` };
  const sha256 = digestOf(path, st.size, st.mtimeMs);
  if (sha256 !== want.sha256)
    return { state: "mismatch", target, path, reason: `${path} does not have the SHA-256 this release recorded` };
  if (!extractDir) return { state: "ok", target, path, version: pkg.version, sha256 };
  try {
    return { state: "ok", target, path: extract(path, sha256, extractDir), version: pkg.version, sha256 };
  } catch (err) {
    return {
      state: "mismatch",
      target,
      path,
      reason: `could not copy turno-input to ${extractDir}: ${(err as Error).message}`,
    };
  }
}

/**
 * The checked copy of `source` (whose digest is `sha256`) in `dir`/<sha256>/turno-input, mode
 * 700: kept when it still has that digest, written again otherwise. The new copy goes to a
 * temporary name first and is renamed into place, so a reader never sees half a file.
 */
function extract(source: string, sha256: string, dir: string): string {
  const folder = join(dir, sha256);
  const file = join(folder, "turno-input");
  try {
    const st = statSync(file);
    if (st.isFile() && (st.mode & 0o777) === 0o700 && digestOf(file, st.size, st.mtimeMs) === sha256) return file;
  } catch {
    // Not there yet.
  }
  const bytes = readFileSync(source);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error("the source changed while it was read");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o700 });
    chmodSync(tmp, 0o700);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  const st = statSync(file);
  if (digestOf(file, st.size, st.mtimeMs) !== sha256)
    throw new Error(`${file} does not have the digest it was written with`);
  return file;
}
