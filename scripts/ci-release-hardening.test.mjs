import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..");
const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

function readRepoFile(relPath) {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

function listWorkflowFiles() {
  if (!existsSync(WORKFLOWS_DIR)) return [];
  return readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map((name) => ({ name, content: readFileSync(join(WORKFLOWS_DIR, name), "utf8") }));
}

test("1. all workflow actions are pinned to 40-char hex SHAs and every workflow declares explicit permissions", () => {
  const workflows = listWorkflowFiles();
  assert.ok(workflows.length > 0, "Expected at least one GitHub Actions workflow");

  const pinnedShaRe = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}(?:\s+#.*)?$/i;
  for (const wf of workflows) {
    assert.match(
      wf.content,
      /^permissions\s*:/m,
      `Workflow ${wf.name} must declare explicit permissions`,
    );

    const usesLines = wf.content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^(?:-\s*)?uses\s*:/.test(line));
    assert.ok(usesLines.length > 0, `Workflow ${wf.name} must contain pinned uses lines`);

    for (const line of usesLines) {
      const target = line.replace(/^(?:-\s*)?uses\s*:\s*/, "").trim().replace(/^["']|["']$/g, "");
      if (target.startsWith("./")) continue;
      assert.match(
        target,
        pinnedShaRe,
        `Workflow ${wf.name} contains unpinned or non-SHA action reference: ${target}`,
      );
    }
  }
});

test("2. ships Gitleaks secret scan, CodeQL workflow, and Dependabot config (npm + github-actions)", () => {
  const workflows = listWorkflowFiles();
  const allNames = workflows.map((w) => w.name);

  // Gitleaks workflow on pull_request + push to main with full history fetch-depth: 0
  const gitleaksWf = workflows.find(
    (w) => w.content.includes("gitleaks/gitleaks-action@") || w.name.includes("gitleaks"),
  );
  assert.ok(gitleaksWf, `Expected Gitleaks workflow among: ${allNames.join(", ")}`);
  assert.match(gitleaksWf.content, /fetch-depth:\s*0/);
  assert.match(gitleaksWf.content, /pull_request\s*:/);
  assert.match(gitleaksWf.content, /push\s*:[\s\S]*branches\s*:[\s\S]*-\s*main\b/);

  // CodeQL workflow for javascript-typescript on push main, pull_request, and schedule
  const codeqlWf = workflows.find(
    (w) => w.content.includes("github/codeql-action/analyze@") || w.name.includes("codeql"),
  );
  assert.ok(codeqlWf, `Expected CodeQL workflow among: ${allNames.join(", ")}`);
  assert.match(codeqlWf.content, /javascript-typescript/);
  assert.match(codeqlWf.content, /security-events\s*:\s*write/);
  assert.match(codeqlWf.content, /contents\s*:\s*read/);
  assert.match(codeqlWf.content, /schedule\s*:/);
  assert.match(codeqlWf.content, /pull_request\s*:/);
  assert.match(codeqlWf.content, /push\s*:[\s\S]*-\s*main\b/);

  // Dependabot config for npm and github-actions on weekly schedule
  const dependabotPath = join(REPO_ROOT, ".github", "dependabot.yml");
  assert.equal(existsSync(dependabotPath), true, "Expected .github/dependabot.yml");
  const dependabot = readRepoFile(".github/dependabot.yml");
  assert.match(dependabot, /package-ecosystem\s*:\s*["']?npm["']?/);
  assert.match(dependabot, /package-ecosystem\s*:\s*["']?github-actions["']?/);
  assert.match(dependabot, /interval\s*:\s*["']?weekly["']?/);
});

test("3. preserves verify job name and runs full npm audit --audit-level=high without --omit=dev", () => {
  const ci = readRepoFile(".github/workflows/ci.yml");
  assert.match(ci, /^\s{2}verify\s*:/m, "Required job name 'verify' must match Ruleset check");
  assert.match(ci, /npm audit --audit-level=high\b/);
  assert.equal(/npm audit[^\n]*--omit=dev/.test(ci), false, "CI audit must cover devDependencies too");
});

test("4. separates db:migrate out of build into standalone release script and documents expand-and-contract order", () => {
  const pkg = JSON.parse(readRepoFile("package.json"));
  assert.equal(
    String(pkg.scripts?.build ?? "").includes("db:migrate"),
    false,
    "build script must NOT invoke db:migrate",
  );
  assert.equal(
    String(pkg.scripts?.build ?? "").includes("migrate.mjs"),
    false,
    "build script must NOT run migrations",
  );
  assert.ok(
    typeof pkg.scripts?.release === "string" && pkg.scripts.release.includes("db:migrate"),
    "Expected standalone 'release' script invoking db:migrate",
  );

  if (existsSync(join(REPO_ROOT, "vercel.json"))) {
    const vercel = readRepoFile("vercel.json");
    assert.equal(vercel.includes("db:migrate"), false);
  }

  const readme = readRepoFile("README.md");
  assert.match(readme, /release/);
  assert.match(readme, /expand-and-contract/i);
});

test("5. keeps package.json license explicit and consistent with repo LICENSE/README state", () => {
  const pkg = JSON.parse(readRepoFile("package.json"));
  const hasLicenseFile = existsSync(join(REPO_ROOT, "LICENSE")) || existsSync(join(REPO_ROOT, "LICENSE.md"));
  const readme = readRepoFile("README.md");

  assert.ok(
    typeof pkg.license === "string" && pkg.license.trim().length > 0,
    "package.json must set explicit non-empty license",
  );

  if (!hasLicenseFile) {
    assert.equal(pkg.private, true);
    assert.equal(pkg.license, "UNLICENSED");
    assert.match(readme, /UNLICENSED/);
  } else {
    const licenseText = readRepoFile(existsSync(join(REPO_ROOT, "LICENSE")) ? "LICENSE" : "LICENSE.md");
    assert.ok(licenseText.trim().length > 20);
  }
});
