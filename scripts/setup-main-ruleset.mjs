import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/**
 * Build the GitHub Repository Ruleset payload for protecting `main`.
 * Configured for a solo maintainer (`required_approving_review_count: 0`),
 * strict CI verification (`verify`), no force-push, no deletion, and empty `bypass_actors`.
 *
 * @param {{ ciCheckName?: string; ciIntegrationId?: number }} [options]
 */
export function buildMainBranchRulesetPayload(options = {}) {
  const ciCheckName = options?.ciCheckName?.trim() || "verify";
  const ciIntegrationId = options?.ciIntegrationId ?? 15368;

  return {
    name: "Protect main (PR + CI required)",
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: {
      ref_name: {
        include: ["refs/heads/main"],
        exclude: [],
      },
    },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false,
          required_status_checks: [
            {
              context: ciCheckName,
              integration_id: ciIntegrationId,
            },
          ],
        },
      },
    ],
  };
}

/**
 * Validate `owner/repo` syntax before passing to `gh api`.
 *
 * @param {string} rawRepo
 * @returns {{ owner: string; repo: string }}
 */
export function parseRepoArg(rawRepo) {
  const trimmed = rawRepo.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    throw new Error(`Invalid repository format "${rawRepo}". Expected owner/repo.`);
  }
  const [owner, repo] = parts;
  if (!owner || !repo || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(repo)) {
    throw new Error(`Unsafe repository identifier "${rawRepo}".`);
  }
  return { owner, repo };
}

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const repoIdx = args.indexOf("--repo");
  const rawRepo = repoIdx !== -1 ? (args[repoIdx + 1] ?? "amiraq1/agentnabd") : "amiraq1/agentnabd";
  const { owner, repo } = parseRepoArg(rawRepo);
  const payload = buildMainBranchRulesetPayload();
  const json = JSON.stringify(payload, null, 2);

  if (!apply) {
    console.log("# GitHub main branch Ruleset JSON:");
    console.log(json);
    console.log(
      `\n# Apply with:\ngh api --method POST repos/${owner}/${repo}/rulesets --input - <<'JSON'\n${json}\nJSON`,
    );
    return;
  }

  const out = execFileSync(
    "gh",
    ["api", "--method", "POST", `repos/${owner}/${repo}/rulesets`, "--input", "-"],
    { input: json, encoding: "utf8" },
  );
  console.log(out);
}

const isEntry =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isEntry) {
  main();
}
