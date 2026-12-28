// Run from the repository root. Add --write to apply the preview.
// Check the new project's JSON at api.scorecard.dev before adding --scorecard-ready.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
for (const arg of args) {
  if (!["--write", "--scorecard-ready"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
}

const excluded =
  /(^|\/)(node_modules|dist|blog|\.changeset)\/|(^|\/)(CHANGELOG\.md|[^/]+\.lockb?|pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json)$/;
const reference =
  /((?:api\.)?scorecard\.dev\/(?:viewer\/?\?uri=|projects\/)github\.com\/)?wimo-dev\/turno(?![\p{L}\p{Nd}_-])/gu;

function preserve(file, line) {
  if (/brew/i.test(line) || line.includes("mcpName")) return true;
  if (/(^|\/)server\.json$/.test(file) && /^\s*"name"\s*:/.test(line)) return true;
  if (!/https:\/\/github\.com\/wimo-dev\/turno/.test(line)) return false;
  return (
    (/^packages\/[^/]+\/src\/(?:.*\/)?systemd\.ts$/.test(file) && /^\s*Documentation\s*=/.test(line)) ||
    (/(^|\/)oauth\.ts$/.test(file) && /^\s*client_uri\s*:/.test(line))
  );
}

function sweep(file) {
  if (/^apps\/(docs|cli-site)\/content\/releases\//.test(file)) return;
  if (excluded.test(file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const bytes = readFileSync(file);
  if (bytes.includes(0)) return;
  const source = bytes.toString("utf8");
  let history = false;
  const result = source
    .split("\n")
    .map((line, index) => {
      if (file === "docs/RELEASING.md" && /^#{1,2}\s/.test(line)) {
        history = line.trimEnd() === "## Before the first publish";
      }
      if (history || preserve(file, line)) return line;
      const updated = line.replace(reference, (match, scorecard) =>
        scorecard && !args.includes("--scorecard-ready") ? match : `${match}-browser`,
      );
      if (updated !== line) console.log(`${file}:${index + 1}: ${updated.trimEnd()}`);
      return updated;
    })
    .join("\n");
  if (result !== source && args.includes("--write")) writeFileSync(file, result);
}

const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
});
for (const file of files.split("\0").filter(Boolean)) sweep(file);
