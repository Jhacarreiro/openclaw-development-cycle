// Local delivery exercises branch and issue identity without any remote operations.
import { execFileSync } from "node:child_process";
import { readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";

const req = JSON.parse(await readFile(process.argv[2], "utf8"));
const root = process.env.DEVELOPMENT_CYCLE_OCTOPUS_ROOT;
const state = join(root, "pr.json");
const git = (...args) => execFileSync("git", args, { stdio: "pipe", encoding: "utf8" }).trim();
const previous = JSON.parse(await readFile(state, "utf8").catch(() => "null"));
await appendFile(join(root, "operations.jsonl"), JSON.stringify(req) + "\n");
if (req.operation === "issues" || req.operation === "status") {
  process.stdout.write(JSON.stringify(previous));
} else {
  if (previous && (req.targetBranch !== previous.branch || req.targetCommit !== previous.commit ||
      req.targetPullRequest.number !== previous.pullRequest.number)) process.exit(2);
  if (git("status", "--porcelain")) {
    git("add", "-A");
    git("commit", "-m", "preserve delivery");
  }
  const commit = git("rev-parse", "HEAD");
  const branch = req.targetBranch || git("branch", "--show-current");
  const pullRequest = { number: 42, url: "https://example.invalid/pull/42", headRefOid: commit, headRefName: branch,
    baseRefName: "main", state: "OPEN", isDraft: req.draft, isCrossRepository: false };
  const issues = req.draft ? [
    { number: 4, title: "Finish greeting", body: req.findings.map(f => `\nFinding:\n${f}\n\nAcceptance criteria:\n`).join(""), url: "https://example.invalid/issues/4", state: "OPEN" },
    { number: 5, title: "Completed task", url: "https://example.invalid/issues/5", state: "CLOSED" },
  ] : [];
  const result = JSON.stringify({ ok: true, commit, branch, baseBranch: req.baseBranch, pullRequest, issues });
  await writeFile(state, result);
  process.stdout.write(result);
}
