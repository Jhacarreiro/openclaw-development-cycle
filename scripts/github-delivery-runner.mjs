#!/usr/bin/env node
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const requestPath = process.argv[2];
if (!requestPath) throw new Error("usage: github-delivery-runner.mjs REQUEST_JSON");
const req = JSON.parse(await readFile(requestPath, "utf8"));
const cwd = String(req.projectRoot || "");
if (!cwd) throw new Error("projectRoot_missing");

const runRaw = (cmd, args, options = {}) =>
  String(execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  }) || "");
const run = (cmd, args, options = {}) => runRaw(cmd, args, options).trim();

async function pushWithGitHubToken(branch) {
  const token = String(process.env.GH_TOKEN || "").trim();
  if (!token) throw new Error("GH_TOKEN_missing_for_git_push");
  const dir = await mkdtemp(join(tmpdir(), "development-cycle-git-askpass-"));
  const askpass = join(dir, "askpass.sh");
  await writeFile(askpass, [
    "#!/bin/sh",
    'case "$1" in',
    '  *Username*) echo x-access-token ;;',
    '  *Password*) echo "$GH_TOKEN" ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o700 });
  await chmod(askpass, 0o700);
  try {
    return run("git", ["push", "-u", "origin", branch], {
      env: { ...process.env, GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: "0" },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const safe = (value) => String(value || "").replace(/[\r\n]+/g, " ").trim();

// A fresh container has no git identity, and `git commit` then refuses.
// Without a configured one, commit as the GitHub account the delivery pushes
// and opens the PR with, using its noreply address.
function commitIdentityArgs() {
  try {
    if (run("git", ["config", "user.email"])) return [];
  } catch {}
  const account = JSON.parse(run("gh", ["api", "user"]));
  if (!account?.login || !account?.id) throw new Error("git_identity_unavailable");
  return ["-c", `user.name=${account.login}`, "-c", `user.email=${account.id}+${account.login}@users.noreply.github.com`];
}


if (req.operation === "status") {
  const existing = req.existingDelivery || {};
  const prRef = existing?.pullRequest?.number || existing?.pullRequest?.url || existing?.pullRequest || null;
  if (!prRef) throw new Error("repository_delivery_status_missing_pull_request");
  const repository = run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  const pullRequest = JSON.parse(run("gh", ["pr", "view", String(prRef), "--json", "number,url,state,mergedAt,isDraft"]));
  const merged = pullRequest.state === "MERGED" || Boolean(pullRequest.mergedAt);
  process.stdout.write(JSON.stringify({
    ok: true,
    operation: "status",
    repository,
    branch: existing.branch || null,
    baseBranch: existing.baseBranch || existing.pullRequest?.baseRefName || null,
    commit: existing.commit || null,
    pullRequest,
    issues: existing.issues || [],
    merged,
    mergeQueued: Boolean(existing.mergeQueued),
  }));
  process.exit(0);
}

// A follow-up run reads the current state of the issues an earlier partial
// delivery opened, so only the ones still open become its tasks.
if (req.operation === "issues") {
  const issues = [];
  for (const number of req.issueNumbers || []) {
    if (!Number.isInteger(number) || number <= 0) continue;
    issues.push(JSON.parse(run("gh", ["issue", "view", String(number), "--json", "number,title,body,state,url"])));
  }
  const pullRequest = req.pullRequest ? JSON.parse(run("gh", ["pr", "view", String(req.pullRequest), "--json", "number,url,state,headRefName,headRefOid,baseRefName,isCrossRepository"])) : null;
  if (req.pullRequest && (pullRequest?.number !== req.pullRequest || !pullRequest.url || !pullRequest.headRefOid ||
      !pullRequest.headRefName || !pullRequest.baseRefName || typeof pullRequest.isCrossRepository !== "boolean")) {
    throw new Error("delivery_pull_request_identity_incomplete");
  }
  process.stdout.write(JSON.stringify({ ok: true, operation: "issues", issues, pullRequest }));
  process.exit(0);
}

// List every untracked file, not just its new top-level directory, so a
// secret inside a new directory is still checked. NUL-terminated entries keep
// paths with spaces or special characters unquoted.
const porcelain = runRaw("git", ["status", "--porcelain", "-z", "--untracked-files=all"]);
const paths = [];
{
  const entries = porcelain.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or copy is followed by its source path.
    if (/[RC]/.test(entry.slice(0, 2)) && entries[i + 1]) paths.push(entries[++i]);
  }
}
// Secret-looking paths: anything under a secrets or credentials directory,
// env files, private keys and key stores, and files named after secrets,
// credentials, tokens or auth. Source and test code is not refused for its
// name (an OAuth signer and its tests); text and data files are.
const SECRET_DIR = /^(?:\.?secrets?|\.?credentials?|\.ssh|\.gnupg|\.aws)$/i;
const SOURCE_CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|sh)$/i;
const isSensitivePath = (path) => {
  const parts = String(path).split("/").filter(Boolean);
  const name = parts.pop() || "";
  if (parts.some((dir) => SECRET_DIR.test(dir))) return true;
  if (/^\.env(?:\.|$)/i.test(name) || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i.test(name)) return true;
  if (/\.(?:pem|key|p12|pfx|keystore)$/i.test(name)) return true;
  return /secret|credential|token|auth/i.test(name) && !SOURCE_CODE.test(name);
};
function checkPaths(names) {
  const forbidden = [...new Set(names.filter(isSensitivePath))];
  if (forbidden.length) throw new Error(`refusing_sensitive_paths:${forbidden.slice(0, 10).join(",")}`);
}
checkPaths(paths);

run("git", ["diff", "--check"]);
const branch = run("git", ["branch", "--show-current"]);
if (!branch || ["main", "master"].includes(branch)) {
  throw new Error(`refusing_delivery_from_base_branch:${branch || "detached"}`);
}

if (porcelain) {
  run("git", ["add", "-A"]);
  const staged = run("git", ["diff", "--cached", "--name-only"]);
  if (staged) {
    process.stderr.write(`${run("git", ["diff", "--cached", "--stat"])}\nStaged files: ${staged.split("\n").length}\n`);
    run("git", [...commitIdentityArgs(), "commit", "-m", `development-cycle: ${req.classification} delivery for ${req.project} ${req.runId}`]);
  }
}
const commit = run("git", ["rev-parse", "HEAD"]);
// A follow-up run starts from the head of an open delivery PR and adds its
// commits to that PR's branch. A plain push only fast-forwards, so it fails
// instead of dropping commits if the branch moved since.
const targetBranch = safe(req.targetBranch);
const prBranch = targetBranch || branch;
const target = req.targetPullRequest;
if (targetBranch) {
  if (!Number.isSafeInteger(target?.number) || target.number < 1 || !target.url
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(req.targetCommit)) throw new Error("followup_target_missing");
  run("git", ["merge-base", "--is-ancestor", req.targetCommit, commit]);
}
// A net diff would miss files removed or renamed in a later commit.
// Inspect every commit about to be published, including merged histories.
const baseline = req.preservedBaseline || (targetBranch && req.targetCommit);
if (baseline) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseline)) throw new Error("invalid_preserved_baseline");
  run("git", ["merge-base", "--is-ancestor", baseline, commit]);
}
function checkHistory(...range) {
  checkPaths(runRaw("git", ["log", "--root", "-m", "--full-history", "--no-renames",
    "--format=", "--name-only", "-z", ...range, "--"]).split("\0").filter(Boolean));
}
// The launch commit may already contain unpublished work. Cover both the
// attempt and all commits outside origin's tracking refs, including roots
// when upgrading an old run or working without any local origin references.
if (baseline) checkHistory(`${baseline}..${commit}`);
checkHistory(commit, "--not", "--remotes=origin");

function findPullRequest() {
  const fields = "number,url,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository";
  if (targetBranch) return JSON.parse(run("gh", ["pr", "view", String(target.number), "--json", fields]));
  // A branch lookup must distinguish an empty list from a CLI / network
  // error. Check every open base before pushing to a shared head branch.
  const list = JSON.parse(run("gh", ["pr", "list", "--head", prBranch, "--state", "all", "--limit", "100", "--json", fields]));
  if (!Array.isArray(list) || list.length >= 100) throw new Error("delivery_pull_request_lookup_incomplete");
  const open = list.filter(pr => pr.state === "OPEN");
  if (open.length > 1 || list.some(pr => pr.headRefName !== prBranch || pr.isCrossRepository !== false ||
      !Number.isSafeInteger(pr.number) || !["OPEN","CLOSED","MERGED"].includes(pr.state)) ||
      (open.length && open[0].baseRefName !== req.baseBranch)) throw new Error("delivery_pull_request_ambiguous");
  return open[0] || list[0] || null;
}
function checkFollowUp(pr, pushed = false) {
  if (!targetBranch) return;
  if (pr?.state !== "OPEN") throw new Error(`followup_pull_request_not_open:${prBranch}`);
  if (pr.number !== target.number || pr.url !== target.url || pr.headRefName !== targetBranch
    || pr.baseRefName !== req.baseBranch || pr.isCrossRepository !== false) {
    throw new Error("followup_pull_request_mismatch");
  }
  // A retry after a successful push can see our own commit already published.
  if (pr.headRefOid !== commit && (pushed || pr.headRefOid !== req.targetCommit)) {
    throw new Error("followup_pull_request_moved");
  }
}
function holdPartial(pr) {
  if (req.classification !== "partial" || pr?.state !== "OPEN") return;
  const ref = String(pr.number);
  if (!pr.isDraft) run("gh", ["pr", "ready", ref, "--undo"]);
  const current = JSON.parse(run("gh", ["pr", "view", ref, "--json", "autoMergeRequest,isDraft"]));
  if (current.isDraft !== true) throw new Error("partial_pull_request_not_draft");
  pr.isDraft = true;
  if (current.autoMergeRequest) run("gh", ["pr", "merge", ref, "--disable-auto"]);
}
// Check before pushing: commits pushed to a closed or merged PR's branch
// would land outside any PR.
const beforePush = findPullRequest();
checkFollowUp(beforePush);
if (req.classification === "partial" && beforePush?.state === "MERGED") throw new Error(`partial_pull_request_already_merged:${prBranch}`);
// An existing PR must already be held when the new commits become visible.
holdPartial(beforePush);
await pushWithGitHubToken(targetBranch ? `HEAD:refs/heads/${targetBranch}` : branch);

const repository = run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
const deliveryNotice = "This PR is the materialized output of the supervised development cycle.";
const draftNotice = "This draft preserves partial work. The approved scope, validation and review remain to be checked through the residual issues. Continue from this branch; do not treat preservation as validation.";
let pullRequest = findPullRequest();
checkFollowUp(pullRequest, true);
if (!pullRequest || pullRequest.state === "CLOSED") {
  const bodyDir = await mkdtemp(join(tmpdir(), "development-cycle-pr-body-"));
  const bodyPath = join(bodyDir, `development-cycle-${safe(req.runId)}-pr.md`);
  try {
    await writeFile(bodyPath, [
      `Development-cycle run: ${req.runId}`,
      `Classification: ${req.classification}`,
      `Source phase: ${req.sourcePhase}`,
      "",
      req.classification === "partial" ? draftNotice : deliveryNotice,
    ].join("\n"));
    const url = run("gh", [
      "pr", "create",
      "--base", safe(req.baseBranch || "main"),
      "--head", branch,
      "--title", `${req.project}: ${req.classification} delivery ${req.runId}`,
      "--body-file", bodyPath,
      ...(req.classification === "partial" ? ["--draft"] : []),
    ]);
    pullRequest = JSON.parse(run("gh", ["pr", "view", url, "--json", "number,url,state,isDraft"]));
  } finally {
    await rm(bodyDir, { recursive: true, force: true });
  }
}

const issues = [];
// Keep each published issue durable even if a later GitHub operation fails.
// The next attempt must not recreate an issue outside the list window.
const progressPath = join(dirname(requestPath), "repository_delivery_progress.json");
let previousProgress = null;
try { previousProgress = JSON.parse(await readFile(progressPath, "utf8")); } catch {}
const knownIssues = [];
const savedIssues = [
  ...(req.existingDelivery?.issues || []),
  ...(previousProgress?.runId === req.runId && previousProgress?.project === req.project
    && previousProgress?.repository === repository && previousProgress?.branch === prBranch
    && previousProgress?.pullRequest?.number === pullRequest.number ? previousProgress.issues || [] : []),
];
async function recordProgress() {
  const dir = await mkdtemp(join(dirname(requestPath), ".delivery-progress-"));
  try {
    const path = join(dir, "progress.json");
    const published = [...new Map([...knownIssues, ...issues].map((issue) => [issue.number, issue])).values()];
    await writeFile(path, JSON.stringify({ project:req.project, runId:req.runId, repository, branch:prBranch, commit, pullRequest, issues:published }), { mode:0o600 });
    await rename(path, progressPath);
  } finally { await rm(dir, { recursive:true, force:true }); }
}
if (req.classification === "partial") {
  if (beforePush?.number !== pullRequest.number) holdPartial(pullRequest);
  // A journal entry proves that an issue was created. Its current state
  // and PR link must still be checked, even outside the list window.
  const linked = item => String(item.body || "").split(/\r?\n/)[1] === `Related PR: ${pullRequest.url}`;
  const summary = ({ number, title, url }) => ({ number, title, url });
  const existing = JSON.parse(run("gh", ["issue", "list", "--state", "open", "--limit", "100", "--json", "number,title,url,body"]))
    .filter(linked).map(summary);
  for (const number of new Set(savedIssues.map(item => item.number))) {
    if (!Number.isSafeInteger(number) || number < 1) continue;
    const listed = existing.find(item => item.number === number);
    if (listed) { knownIssues.push(listed); continue; }
    const current = JSON.parse(run("gh", ["issue", "view", String(number), "--json", "number,title,url,body,state"]));
    if (current.number !== number || !["OPEN","CLOSED"].includes(current.state)) throw new Error("delivery_issue_lookup_incomplete");
    if (current.state !== "OPEN" || !linked(current)) continue;
    knownIssues.push(summary(current));
    existing.push(summary(current));
  }
  for (const finding of req.findings || []) {
    const clean = safe(finding).replace(/^\[(?:critical|high|medium|low)\]\s*/i, "");
    if (!clean) continue;
    const fullTitle = `Follow-up: ${clean}`;
    const title = fullTitle.length <= 120 ? fullTitle
      : `${fullTitle.slice(0, 108)} [${createHash("sha256").update(clean).digest("hex").slice(0, 8)}]`;
    const exact = existing.find((item) => String(item.title || "").toLowerCase() === title.toLowerCase());
    if (exact) {
      issues.push(exact);
      await recordProgress();
      continue;
    }
    const body = [
      `Created from development-cycle run ${req.runId}.`,
      `Related PR: ${pullRequest.url}`,
      "",
      "Finding:",
      finding,
      "",
      "Acceptance criteria:",
      "- Inspect the preserved branch against this task and the approved plan; retain completed work and finish only the remaining scope.",
      "- Add or update meaningful validation where the behavior is not already covered.",
      "- Re-run the relevant development-cycle validation before closing.",
    ].join("\n");
    const bodyDir = await mkdtemp(join(tmpdir(), "development-cycle-issue-body-"));
    let url;
    try {
      const path = join(bodyDir, "issue.md");
      await writeFile(path, body, { mode:0o600 });
      url = run("gh", ["issue", "create", "--title", title, "--body-file", path]);
    } finally { await rm(bodyDir, { recursive:true, force:true }); }
    const number = Number((url.match(/\/(\d+)$/) || [])[1] || 0);
    const issue = { number, url, title };
    issues.push(issue);
    existing.push(issue);
    await recordProgress();
  }
  if (issues.length) {
    run("gh", [
      "pr", "comment", String(pullRequest.number),
      "--body", `Residual follow-ups: ${issues.map((item) => `#${item.number}`).join(", ")}`,
    ]);
  }
}

if (req.classification === "success" && pullRequest?.isDraft) {
  run("gh", ["pr", "ready", String(pullRequest.number)]);
  // Persist the state after the transition, including when a caller disables
  // automatic merge. The pre-transition response still describes a draft.
  const ready = findPullRequest();
  checkFollowUp(ready, true);
  if (!ready || ready.number !== pullRequest.number || ready.headRefOid !== commit || ready.isDraft !== false) {
    throw new Error("pull_request_readiness_not_confirmed");
  }
  pullRequest = ready;
}

// When a follow-up run succeeds, the PR now carries the whole delivery: give
// it a success title and close the issues it resolved when it merges.
const closesIssues = (req.closesIssues || []).filter((number) => Number.isInteger(number) && number > 0);
if (targetBranch && req.classification === "success") {
  const current = JSON.parse(run("gh", ["pr", "view", String(pullRequest.number), "--json", "body"]));
  // Update only the generated draft summary. A maintainer can replace the
  // description or append review notes. Preserve those edits across retries.
  const lines = String(current.body || "").split(/\r?\n/);
  if (lines[0].startsWith("Development-cycle run: ") && lines[1] === "Classification: partial"
    && lines[2]?.startsWith("Source phase: ") && lines[3] === "" && [draftNotice, deliveryNotice].includes(lines[4])) {
    lines.splice(0, 5, `Development-cycle run: ${req.runId}`, "Classification: success",
      `Source phase: ${req.sourcePhase}`, "", `Continues partial delivery from ${lines[0].slice("Development-cycle run: ".length)}.`);
  }
  const completion = `Completed by follow-up run ${req.runId}.`;
  const closing = [...new Set(closesIssues)].map((number) => `Closes #${number}`).filter(line => !lines.includes(line));
  const body = [lines.join("\n").trim(), lines.includes(completion) ? "" : completion, closing.join("\n")]
    .filter(Boolean).join("\n\n");
  const bodyDir = await mkdtemp(join(tmpdir(), "development-cycle-pr-edit-"));
  const editPath = join(bodyDir, "edit.json");
  try {
    await writeFile(editPath, JSON.stringify({
      title: `${req.project}: delivery ${req.runId}`,
      body,
    }));
    run("gh", ["api", "-X", "PATCH", `repos/${repository}/pulls/${pullRequest.number}`, "--input", editPath]);
  } finally {
    await rm(bodyDir, { recursive: true, force: true });
  }
}

const pendingDecisions = Array.isArray(req.pendingDecisions) ? req.pendingDecisions : [];
if (pendingDecisions.length && pullRequest?.state === "OPEN") {
  const commentDir = await mkdtemp(join(tmpdir(), "development-cycle-pr-decision-"));
  const commentPath = join(commentDir, "decision.md");
  try {
    await writeFile(commentPath, [
      "Decision pending before merge. The implementation left a question it was not allowed to decide:",
      ...pendingDecisions.map((decision) => [
        "",
        `**${safe(decision.id)}**: ${String(decision.question || "")}`,
        ...(decision.options || []).map((option) => `- ${String(option)}`),
      ].join("\n")),
    ].join("\n"));
    run("gh", ["pr", "comment", String(pullRequest.number), "--body-file", commentPath]);
    // An earlier delivery may have queued auto-merge on this PR.
    const { autoMergeRequest } = JSON.parse(run("gh", ["pr", "view", String(pullRequest.number), "--json", "autoMergeRequest"]));
    if (autoMergeRequest) run("gh", ["pr", "merge", String(pullRequest.number), "--disable-auto"]);
  } finally {
    await rm(commentDir, { recursive: true, force: true });
  }
}

let merged = pullRequest?.state === "MERGED";
let mergeQueued = false;
if (req.classification === "success" && req.autoMerge && !merged) {
  run("gh", ["pr", "merge", String(pullRequest.number), "--squash", "--auto", "--match-head-commit", commit]);
  mergeQueued = true;
  try {
    const after = JSON.parse(run("gh", ["pr", "view", String(pullRequest.number), "--json", "state,mergedAt"]));
    merged = after.state === "MERGED" || Boolean(after.mergedAt);
  } catch {}
}

process.stdout.write(JSON.stringify({
  ok: true,
  repository,
  branch: prBranch,
  baseBranch: pullRequest.baseRefName || req.baseBranch || "main",
  commit,
  pullRequest,
  issues,
  merged,
  mergeQueued,
}));
