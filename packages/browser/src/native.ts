// The turno-input binary turno-browser runs on Linux. It comes from the optional package of this
// platform (turno-browser-native-linux-x64 or -arm64), which npm installs only on a matching
// machine. The release workflow builds the binary, stages it in that package, and records its
// SHA-256 in turno-browser's own dist/native.json, in the same run that packs both. A binary is
// used only when its package has turno-browser's version and its bytes have the recorded digest.
// That catches a partial install, a package from another release, or a corrupted file. It is not
// a defense against someone who can write to node_modules: they could change turno-browser too.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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
  // npm keeps the mode the tarball records, and the release workflow packs the binary as 755.
  if ((st.mode & 0o111) === 0) return { state: "mismatch", target, path, reason: `${path} is not executable` };
  const sha256 = digestOf(path, st.size, st.mtimeMs);
  if (sha256 !== want.sha256)
    return { state: "mismatch", target, path, reason: `${path} does not have the SHA-256 this release recorded` };
  return { state: "ok", target, path, version: pkg.version, sha256 };
}
