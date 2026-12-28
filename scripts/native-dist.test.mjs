import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TARGETS, checkPacked, manifestFor, packageDir, packageName, stage } from "./native-dist.mjs";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const elf = (target) => `\x7fELF turno-input for ${target}`;

/** A workspace with the two native packages, and a folder of builds as the native job uploads them. */
function fixture(version = "1.2.3") {
  const base = mkdtempSync(join(tmpdir(), "native-dist-"));
  const builds = join(base, "builds");
  for (const target of TARGETS) {
    mkdirSync(packageDir(target, base), { recursive: true });
    writeFileSync(
      join(packageDir(target, base), "package.json"),
      JSON.stringify({ name: packageName(target), version }),
    );
    const dir = join(builds, `turno-input-${target}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "turno-input"), elf(target));
    writeFileSync(join(dir, "turno-input.sha256"), `${sha256(elf(target))}  turno-input\n`);
    writeFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), "licenses\n");
  }
  return { base, builds };
}

/** A tarball named like pnpm pack's, holding `files` under package/: path -> [content, mode]. */
function tarball(out, name, version, files) {
  const tmp = mkdtempSync(join(tmpdir(), "native-tar-"));
  try {
    for (const [path, [content, mode]] of Object.entries(files)) {
      const at = join(tmp, "package", path);
      mkdirSync(join(at, ".."), { recursive: true });
      writeFileSync(at, content);
      chmodSync(at, mode ?? 0o644);
    }
    const file = `${name}-${version}.tgz`;
    execFileSync("tar", ["-czf", join(out, file), "-C", tmp, "package"]);
    return { name, version, tarball: file };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

test("stage copies each build into its package as an executable, and the manifest records it", () => {
  const { base, builds } = fixture();
  try {
    assert.deepEqual(manifestFor(base), { "turno-input": {} });
    assert.throws(() => manifestFor(base, { require: true }), /has no staged bin\/turno-input/);
    quiet(() => stage(builds, base));
    for (const target of TARGETS) {
      const bin = join(packageDir(target, base), "bin", "turno-input");
      assert.equal(readFileSync(bin, "utf8"), elf(target));
      assert.equal(statSync(bin).mode & 0o777, 0o755);
      assert.equal(readFileSync(join(packageDir(target, base), "THIRD_PARTY_LICENSES.txt"), "utf8"), "licenses\n");
    }
    assert.deepEqual(manifestFor(base, { require: true }), {
      "turno-input": {
        "linux-x64": { version: "1.2.3", sha256: sha256(elf("linux-x64")) },
        "linux-arm64": { version: "1.2.3", sha256: sha256(elf("linux-arm64")) },
      },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("stage refuses a build whose digest, format or size is wrong", () => {
  const { base, builds } = fixture();
  try {
    writeFileSync(join(builds, "turno-input-linux-arm64", "turno-input"), `${elf("linux-arm64")} changed`);
    assert.throws(() => quiet(() => stage(builds, base)), /linux-arm64: turno-input does not have the digest/);
    writeFileSync(join(builds, "turno-input-linux-arm64", "turno-input"), "#!/bin/sh\n");
    writeFileSync(join(builds, "turno-input-linux-arm64", "turno-input.sha256"), sha256("#!/bin/sh\n"));
    assert.throws(() => quiet(() => stage(builds, base)), /linux-arm64: turno-input is not an ELF file/);
    const big = Buffer.alloc(20 * 1024 * 1024 + 1);
    big.write("\x7fELF", "latin1");
    writeFileSync(join(builds, "turno-input-linux-x64", "turno-input"), big);
    writeFileSync(join(builds, "turno-input-linux-x64", "turno-input.sha256"), sha256(big));
    assert.throws(() => quiet(() => stage(builds, base)), /linux-x64: turno-input is 20971521 bytes/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("checkPacked accepts a plan whose turno-browser records exactly its native tarballs", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const recorded = Object.fromEntries(TARGETS.map((t) => [t, { version: "1.2.3", sha256: sha256(elf(t)) }]));
    const natives = TARGETS.map((t) =>
      tarball(out, packageName(t), "1.2.3", {
        "bin/turno-input": [elf(t), 0o755],
        "THIRD_PARTY_LICENSES.txt": ["licenses\n"],
      }),
    );
    const browser = tarball(out, "turno-browser", "1.2.3", {
      "dist/native.json": [JSON.stringify({ "turno-input": recorded })],
    });
    assert.deepEqual(checkPacked(out, [...natives, browser]), []);
    // A release without turno-browser or the natives (turno-cli alone) has nothing to check.
    assert.deepEqual(checkPacked(out, [{ name: "turno-cli", version: "2.0.0", tarball: "x.tgz" }]), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked reports a missing binary, a wrong mode, a missing license file and digests that disagree", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const x64 = tarball(out, packageName("linux-x64"), "1.2.3", { "THIRD_PARTY_LICENSES.txt": ["licenses\n"] });
    const arm = tarball(out, packageName("linux-arm64"), "1.2.3", { "bin/turno-input": [elf("linux-arm64"), 0o644] });
    const browser = tarball(out, "turno-browser", "1.2.3", {
      "dist/native.json": [
        JSON.stringify({ "turno-input": { "linux-arm64": { version: "1.2.3", sha256: sha256("other bytes") } } }),
      ],
    });
    assert.deepEqual(checkPacked(out, [x64, arm, browser]), [
      `${x64.tarball} has no bin/turno-input`,
      `${arm.tarball}: bin/turno-input has mode 644, not 755`,
      `${arm.tarball} has no THIRD_PARTY_LICENSES.txt`,
      "the plan has 1 of the 2 native packages",
      `${browser.tarball} records linux-arm64 as 1.2.3 ${sha256("other bytes")}, the plan packs 1.2.3 ${sha256(elf("linux-arm64"))}`,
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("checkPacked reports a turno-browser without native.json, or one that records a target the plan does not pack", () => {
  const out = mkdtempSync(join(tmpdir(), "native-out-"));
  try {
    const bare = tarball(out, "turno-browser", "1.2.3", { "dist/index.js": ["x"] });
    assert.deepEqual(checkPacked(out, [bare]), [`${bare.tarball} has no dist/native.json`]);
    const stale = tarball(out, "turno-browser", "1.2.4", {
      "dist/native.json": [JSON.stringify({ "turno-input": { "linux-x64": { version: "1.2.4", sha256: "ab" } } })],
    });
    assert.deepEqual(checkPacked(out, [stale]), [`${stale.tarball} records linux-x64, which the plan does not pack`]);
    const native = tarball(out, packageName("linux-x64"), "1.2.4", {
      "bin/turno-input": [elf("linux-x64"), 0o755],
      "THIRD_PARTY_LICENSES.txt": ["l"],
    });
    assert.deepEqual(checkPacked(out, [native]), [
      "the plan has native packages without turno-browser, which records their digests",
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
