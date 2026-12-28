import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = ["wimo-dev", "turno"].join("/");
const next = `${repo}-browser`;
const url = `https://github.com/${repo}`;
const script = fileURLToPath(new URL("./rename-sweep.mjs", import.meta.url));

function fixture(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), "rename-sweep-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  }
  return {
    read: (file) => readFileSync(join(cwd, file), "utf8"),
    run: (...args) => execFileSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" }),
  };
}

test("preview, write and repeat with boundaries and raw links", (t) => {
  const keep = [next, ...["-fonts", "_x", "2", "A", "z"].map((s) => repo + s)].join(" ");
  const line = `${url}.git ${repo} https://raw.githubusercontent.com/${repo}/main/file`;
  const changed = line.replaceAll(repo, next);
  const original = `${keep}\r\n${line}`;
  const { run, read } = fixture(t, { "a.md": original });
  assert.equal(run(), `a.md:2: ${changed}\n`);
  assert.equal(read("a.md"), original);
  run("--write");
  assert.equal(read("a.md"), `${keep}\r\n${changed}`);
  assert.equal(run("--write"), "");
});

test("skip whole files and preserve selected lines only", (t) => {
  const skipped = [
    "CHANGELOG.md",
    "pkg/CHANGELOG.md",
    "apps/docs/content/releases/v1/index.mdx",
    "apps/cli-site/content/releases/v1.mdx",
    "apps/docs/content/blog/post.mdx",
    "apps/cli-site/content/blog/post.es.mdx",
    "apps/docs/public/blog/post/link.txt",
    "apps/cli-site/app/(en)/blog/page.tsx",
    "apps/docs/components/blog/link.tsx",
    ".changeset/a.md",
    "node_modules/a",
    "pkg/dist/a",
    "pnpm-lock.yaml",
    "native/Cargo.lock",
    "yarn.lock",
    "package-lock.json",
  ];
  const lines = {
    "docs/RELEASING.md": `## Before the first publish\n### Details\n${repo}\n## How users update`,
    "packages/a/src/mcpd/systemd.ts": `Documentation=${url}`,
    "packages/a/src/mcpd/oauth.ts": `  client_uri: "${url}",`,
    "packages/a/server.json": `  "name": "io.github.${repo}",`,
    "package.json": `"mcpName": "${repo}"`,
    "install.md": `homebrew ${url}`,
  };
  const files = Object.fromEntries(skipped.map((f) => [f, repo]));
  for (const [file, line] of Object.entries(lines)) files[file] = `${line}\n${url}`;
  const { run, read } = fixture(t, files);
  run("--write");
  for (const file of skipped) assert.equal(read(file), repo, file);
  for (const [file, line] of Object.entries(lines)) assert.equal(read(file), `${line}\n${url}-browser`, file);
});

test("gate both Scorecard links independently of normal links", (t) => {
  const badge = `https://scorecard.dev/viewer/?uri=github.com/${repo} https://api.scorecard.dev/projects/github.com/${repo}/badge`;
  const { run, read } = fixture(t, { "README.md": `${badge} ${repo}` });
  run("--write");
  assert.equal(read("README.md"), `${badge} ${next}`);
  run("--write", "--scorecard-ready");
  assert.equal(read("README.md"), `${badge.replaceAll(repo, next)} ${next}`);
});
