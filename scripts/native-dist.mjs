#!/usr/bin/env node
// The turno-input binaries in the npm packages turno-browser-native-<target> (release.yml).
//   node scripts/native-dist.mjs stage <folder>      copy each target's build into its package
//   node scripts/native-dist.mjs manifest <dir>      write <dir>/dist/native.json (turno-browser's prepack)
//   node scripts/native-dist.mjs manifest <dir> --require   the same, failing unless every target is staged
// <folder> holds one folder per target, turno-input-<target>/, as the native job uploads it:
// turno-input, turno-input.sha256 (its digest, hex) and THIRD_PARTY_LICENSES.txt. stage checks
// the digest and the size, then writes bin/turno-input (mode 755) and the licenses into
// packages/browser-native-<target>/. manifest records, per staged target, the package version
// and the binary's digest; turno-browser runs a binary only when both match (src/native.ts).
// release-plan.mjs calls checkPacked() on the tarballs it packed, so a native package without
// its binary, or a turno-browser whose native.json disagrees with them, never reaches npm.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TARGETS = ["linux-x64", "linux-arm64"];
export const BROWSER = "turno-browser";
/** The same limit as every package (pack-check.mjs). */
export const MAX_BYTES = 20 * 1024 * 1024;
const root = fileURLToPath(new URL("..", import.meta.url));

export const packageName = (target) => `${BROWSER}-native-${target}`;
export const packageDir = (target, base = root) => join(base, "packages", `browser-native-${target}`);
export const targetOf = (name) => TARGETS.find((t) => packageName(t) === name);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Copy each target's build from `from` into its package, after checking digest and size. */
export function stage(from, base = root) {
  for (const target of TARGETS) {
    const src = join(from, `turno-input-${target}`);
    const bin = readFileSync(join(src, "turno-input"));
    const want = readFileSync(join(src, "turno-input.sha256"), "utf8").trim().split(/\s+/)[0];
    if (sha256(bin) !== want) throw new Error(`${target}: turno-input does not have the digest its build recorded`);
    if (bin.length > MAX_BYTES) throw new Error(`${target}: turno-input is ${bin.length} bytes, over ${MAX_BYTES}`);
    if (bin.subarray(0, 4).toString("latin1") !== "\x7fELF")
      throw new Error(`${target}: turno-input is not an ELF file`);
    const dir = packageDir(target, base);
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "turno-input"), bin);
    chmodSync(join(dir, "bin", "turno-input"), 0o755);
    copyFileSync(join(src, "THIRD_PARTY_LICENSES.txt"), join(dir, "THIRD_PARTY_LICENSES.txt"));
    console.log(`staged ${packageName(target)}: ${bin.length} bytes, sha256 ${want}`);
  }
}

/** native.json for the staged binaries: { "turno-input": { <target>: { version, sha256 } } }. */
export function manifestFor(base = root, { require = false } = {}) {
  const entries = {};
  for (const target of TARGETS) {
    const dir = packageDir(target, base);
    const bin = join(dir, "bin", "turno-input");
    if (!existsSync(bin)) {
      if (require) throw new Error(`${packageName(target)} has no staged bin/turno-input`);
      continue;
    }
    entries[target] = { version: readJson(join(dir, "package.json")).version, sha256: sha256(readFileSync(bin)) };
  }
  return { "turno-input": entries };
}

/** Extract one file of a tarball: its bytes and mode, or undefined when it is not there. */
function fromTarball(tarball, file) {
  const tmp = mkdtempSync(join(tmpdir(), "turno-native-"));
  try {
    const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n");
    if (!listing.includes(`package/${file}`)) return undefined;
    execFileSync("tar", ["-xzf", tarball, "-C", tmp, `package/${file}`]);
    const at = join(tmp, "package", file);
    return { bytes: readFileSync(at), mode: statSync(at).mode & 0o777 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Problems with the packed tarballs of a release plan ([{ name, version, tarball }] in `out`):
 * a native package without an executable bin/turno-input or its licenses, and a turno-browser
 * whose dist/native.json does not record exactly the native tarballs of the same plan.
 */
export function checkPacked(out, plan) {
  const problems = [];
  const natives = new Map();
  for (const p of plan) {
    const target = targetOf(p.name);
    if (!target) continue;
    const tarball = join(out, p.tarball);
    const bin = fromTarball(tarball, "bin/turno-input");
    if (!bin) {
      problems.push(`${p.tarball} has no bin/turno-input`);
      continue;
    }
    if (bin.mode !== 0o755) problems.push(`${p.tarball}: bin/turno-input has mode ${bin.mode.toString(8)}, not 755`);
    if (!fromTarball(tarball, "THIRD_PARTY_LICENSES.txt"))
      problems.push(`${p.tarball} has no THIRD_PARTY_LICENSES.txt`);
    natives.set(target, { version: p.version, sha256: sha256(bin.bytes) });
  }
  const browser = plan.find((p) => p.name === BROWSER);
  if (!browser) {
    if (natives.size) problems.push(`the plan has native packages without ${BROWSER}, which records their digests`);
    return problems;
  }
  if (natives.size && natives.size !== TARGETS.length)
    problems.push(`the plan has ${natives.size} of the ${TARGETS.length} native packages`);
  const file = fromTarball(join(out, browser.tarball), "dist/native.json");
  const recorded = file ? (JSON.parse(file.bytes.toString("utf8"))["turno-input"] ?? {}) : undefined;
  if (!recorded) return [...problems, `${browser.tarball} has no dist/native.json`];
  for (const target of TARGETS) {
    const want = natives.get(target);
    const got = recorded[target];
    if (!want && !got) continue;
    if (!want) problems.push(`${browser.tarball} records ${target}, which the plan does not pack`);
    else if (!got) problems.push(`${browser.tarball} does not record ${target}`);
    else if (got.sha256 !== want.sha256 || got.version !== want.version || want.version !== browser.version)
      problems.push(
        `${browser.tarball} records ${target} as ${got.version} ${got.sha256}, the plan packs ${want.version} ${want.sha256}`,
      );
  }
  return problems;
}

function main(argv) {
  const [cmd, arg, ...rest] = argv;
  if (cmd === "stage" && arg) return stage(resolve(arg));
  if (cmd === "manifest" && arg) {
    const manifest = manifestFor(root, { require: rest.includes("--require") });
    mkdirSync(join(resolve(arg), "dist"), { recursive: true });
    writeFileSync(join(resolve(arg), "dist", "native.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const n = Object.keys(manifest["turno-input"]).length;
    console.log(
      `dist/native.json: ${n ? `turno-input for ${Object.keys(manifest["turno-input"]).join(", ")}` : "no turno-input staged"}`,
    );
    return;
  }
  console.error("usage: native-dist.mjs stage <folder> | manifest <package dir> [--require]");
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`native-dist: ${err.message}`);
    process.exit(1);
  }
}
