import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { writeCanonicalRoutingConfig } from "./helpers/octopus-routing.mjs";

const execFileAsync = promisify(execFile);
function detailsOf(result) { return result?.details ?? result; }
async function git(cwd, ...args) { return String((await execFileAsync("git", args, { cwd })).stdout || "").trim(); }
function planText(projectRoot, wikiPath) {
  return [
    "# Implementation plan",
    "",
    "## Ordered implementation tasks",
    "- Produce a partial Octopus delivery when possible.",
    "",
    "## Validation checks",
    "- Reconcile the exact attempt output manifest.",
    "",
    "## Stop conditions",
    "- Stop when no materialized output exists.",
    "",
    "## Expected artifacts",
    "- Partial output only when a validated worktree exists.",
    "",
    "## Project paths",
    `- projectWikiPath: ${wikiPath}`,
    `- projectRoot: ${projectRoot}`,
  ].join("\n");
}

async function setup(t, label, pluginPath = "../dist/index.js", adapter = "octopus") {
  const root = join(tmpdir(), `development-cycle-octopus-failure-${label}-${process.pid}-${Date.now()}`);
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  writeCanonicalRoutingConfig(home);
  const checkout = join(root, "checkout");
  const project = `octopus-failure-${label}`;
  const runId = `run-octopus-failure-${label}`;
  const projectWikiPath = join(root, "docs", project);
  const supervisorPath = join(root, "runner-supervisor.py");
  const octopusRoot = join(root, "octopus");
  const deliveryCommand = join(root, "delivery-runner.sh");
  const deliveryMarker = join(root, "delivery-called.json");
  await mkdir(checkout, { recursive: true });
  await git(checkout, "init");
  await git(checkout, "config", "user.email", "test@example.com");
  await git(checkout, "config", "user.name", "Test Runner");
  await writeFile(join(checkout, "README.md"), "source\n");
  await git(checkout, "add", "README.md");
  await git(checkout, "commit", "-m", "initial");
  await mkdir(join(octopusRoot, "scripts"), { recursive: true });
  await writeFile(join(octopusRoot, "scripts", "orchestrate.sh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(supervisorPath, [
    "import json, os, sys",
    "cmd = sys.argv[-1] if len(sys.argv) else ''",
    "pid = os.getppid()",
    "if cmd == 'ping': print(json.dumps({'ok': True, 'subreaper': True, 'pid': pid}))",
    "elif len(sys.argv) >= 3 and sys.argv[-3] == 'launch': print(json.dumps({'ok': True, 'pid': pid, 'pgid': os.getpgid(pid), 'supervisorPid': pid}))",
    "else: print(json.dumps({'ok': False, 'argv': sys.argv}))",
  ].join("\n"));
  await writeFile(deliveryCommand, `#!/bin/sh\ncp "$1" "${deliveryMarker}"\nprintf '%s\\n' '{"ok":true,"merged":false,"url":"https://example.invalid/pr/1"}'\n`, { mode: 0o755 });

  const command = join(root, "implementation.sh");
  if (adapter === "command") {
    await git(checkout, "switch", "-c", "feat/upgrade");
    await writeFile(command, '#!/bin/sh\necho "work from the stable release" > partial.txt\nexit 8\n', { mode: 0o755 });
  }
  Object.assign(process.env, {
    DEVELOPMENT_CYCLE_IMPLEMENTATION_COMMAND: command,
    DEVELOPMENT_CYCLE_IMPLEMENTATION_ADAPTER: adapter,
    HOME: home,
    DEVELOPMENT_CYCLE_STATE_ROOT: join(root, "state"),
    DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT: join(root, "docs"),
    DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED: "false",
    DEVELOPMENT_CYCLE_OBSERVER_ENABLED: "false",
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ENABLED: "true",
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_COMMAND: deliveryCommand,
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ARGS_JSON: "[]",
    DEVELOPMENT_CYCLE_OCTOPUS_ROOT: octopusRoot,
    DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_PATH: supervisorPath,
    DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_SOCKET: join(root, "runner-supervisor.sock"),
  });

  const { default: plugin } = await import(`${pluginPath}?octopus-failure-delivery=${label}-${Date.now()}-${Math.random()}`);
  let tool;
  plugin.register({ pluginConfig: {}, registerTool(v) { tool = v; } });
  const params = { project, runId, projectRoot: checkout, projectWikiPath };
  detailsOf(await tool.execute(`request-${label}`, { action: "request_plan", ...params }, undefined, undefined));
  detailsOf(await tool.execute(`record-${label}`, { action: "record_plan", ...params, planText: planText(checkout, projectWikiPath) }, undefined, undefined));
  const launched = detailsOf(await tool.execute(`launch-${label}`, { action: "start_implementation", ...params, implementationAdapter: adapter }, undefined, undefined));
  assert.equal(launched.ok, true, JSON.stringify(launched));
  return { root, home, checkout, project, runId, projectWikiPath, tool, params, launched, deliveryMarker };
}

async function forceNonZero(launched) {
  const session = JSON.parse(await readFile(launched.directImplementationStatus, "utf8"));
  await writeFile(session.exitCodePath, "8\n");
  await writeFile(session.exitedAtPath, "2026-08-30T06:30:00Z\n");
  await writeFile(launched.directImplementationStatus, JSON.stringify({ ...session, status: "failed", launchState: "exited", exitCode: 8, exitedAt: "2026-08-30T06:30:00Z" }, null, 2));
}

test("failed Octopus attempt without output suppresses automatic repository delivery", async (t) => {
  const ctx = await setup(t, "no-output");
  await forceNonZero(ctx.launched);
  const reconciled = detailsOf(await ctx.tool.execute("reconcile-no-output", {
    action: "reconcile", ...ctx.params, notifyMain: false, autoStopStalled: false, autoRunFinalValidation: false, autoRunCouncilReview: false,
  }, undefined, undefined));
  assert.equal(reconciled.status.phase, "implementation_failed");
  assert.equal(reconciled.status.outputPath ?? null, null);
  assert.equal(reconciled.status.implementationOutputHandoff.ok, false);
  assert.equal(reconciled.status.implementationOutputHandoff.error, "octopus_output_manifest_missing");
  assert.equal(reconciled.status.repositoryDeliverySuppressed.reason, "octopus_output_path_missing");
  assert.equal(reconciled.automaticRepositoryDelivery, null);
  await assert.rejects(access(ctx.deliveryMarker));

  const finalized = detailsOf(await ctx.tool.execute("finalize-no-output", { action: "finalize_delivery", ...ctx.params }, undefined, undefined));
  assert.equal(finalized.ok, false);
  assert.equal(finalized.phase, "closed_invalid");
  assert.equal(finalized.delivery.reason, "octopus_output_path_missing");
  await assert.rejects(access(ctx.deliveryMarker));
  const request = JSON.parse(await readFile(join(reconciled.dir, "repository_delivery_request.json"), "utf8"));
  assert.equal(request.projectRoot, "");
  assert.equal(request.sourceProjectRoot, ctx.checkout);
  assert.equal(request.outputPath, null);
  assert.equal(request.classification, "invalid");
});

async function preservedAttempt(ctx, { attemptId = ctx.launched.implementationAttemptId, pristine = false, foreign = false, reviewVerification = "unknown" } = {}) {
  const outputPath = join(ctx.home, ".claude-octopus", "worktrees", "tangle", attemptId, "integration");
  const runBranch = `octopus/run/${attemptId}/integration`;
  const baseline = await git(ctx.checkout, "rev-parse", "HEAD");
  await mkdir(join(outputPath, ".."), { recursive:true });
  if (foreign) {
    await git(ctx.checkout, "clone", "--quiet", ctx.checkout, outputPath);
    await git(outputPath, "checkout", "-b", runBranch);
  } else await git(ctx.checkout, "worktree", "add", "-b", runBranch, outputPath);
  if (!pristine) await writeFile(join(outputPath, "partial.txt"), "preserve completed work\n");
  const results = join(ctx.home, ".claude-octopus", "results");
  await mkdir(results, { recursive:true });
  await writeFile(join(results, `.tangle-${attemptId}-git.json`), JSON.stringify({ sourceRepository:ctx.checkout, sourceCommit:baseline, runWorktree:outputPath, runBranch, reviewVerification }));
  return { outputPath, baseline };
}

async function stoppedState(ctx, patch = {}) {
  await forceNonZero(ctx.launched);
  const before = detailsOf(await ctx.tool.execute("read-state", { action:"status", ...ctx.params }, undefined, undefined));
  const path = join(before.dir, "status.json");
  await writeFile(path, JSON.stringify({ ...before.status, phase:"stopped", exitCode:143, outputPath:null, ...patch }));
}

async function reconcile(ctx) {
  return detailsOf(await ctx.tool.execute("recover", { action:"reconcile", ...ctx.params, notifyMain:false, autoStopStalled:false, autoRunFinalValidation:false, autoRunCouncilReview:false }, undefined, undefined));
}

test("a stopped attempt recovers dirty work and publishes a partial draft without restarting", async t => {
  const ctx = await setup(t, "stopped-progress");
  const { outputPath, baseline } = await preservedAttempt(ctx);
  await stoppedState(ctx, { validationEvidence:{ old:true } });
  const out = await reconcile(ctx);
  assert.equal(out.status.phase, "closed_partial");
  assert.equal(out.status.outputRecovery.sourcePhase, "stopped");
  assert.equal(out.status.outputPath, outputPath);
  assert.equal(out.status.validationEvidence, null);
  assert.equal(out.automaticFollowUp, null);
  const request = JSON.parse(await readFile(ctx.deliveryMarker, "utf8"));
  assert.equal(request.draft, true); assert.equal(request.autoMerge, false);
  assert.equal(request.preservedBaseline, baseline);
  assert.equal(request.findings.length, 3);
  assert.match(request.findings.join("\n"), /acceptance criterion/);
  assert.equal(await readFile(join(outputPath,"partial.txt"),"utf8"), "preserve completed work\n");
});

test("an unchanged attempt stays pristine even when the canonical checkout advances", async t => {
  const ctx = await setup(t, "pristine-manifest");
  await preservedAttempt(ctx, { pristine:true });
  await writeFile(join(ctx.checkout,"source-update.txt"),"unrelated source update\n");
  await git(ctx.checkout,"add","source-update.txt"); await git(ctx.checkout,"commit","-m","source update");
  await stoppedState(ctx);
  const out = await reconcile(ctx);
  assert.equal(out.status.outputRecovery.error, "octopus_output_pristine");
  assert.equal(out.status.outputPath, null);
  await assert.rejects(access(ctx.deliveryMarker));
});

test("committed work is inventoried relative to the captured baseline", async t => {
  const ctx = await setup(t, "committed-progress");
  const { outputPath, baseline } = await preservedAttempt(ctx);
  await git(outputPath,"add","partial.txt"); await git(outputPath,"commit","-m","preserved progress");
  await stoppedState(ctx);
  const out = await reconcile(ctx);
  assert.equal(out.status.outputRecovery.committedProgress, true);
  assert.equal(out.status.outputRecovery.dirtyProgress, false);
  assert.equal(out.status.outputRecovery.baseline, baseline);
  assert.equal(out.status.phase, "closed_partial");
});

test("a similarly named branch in another repository cannot replace the linked worktree", async t => {
  const ctx = await setup(t, "foreign-progress");
  await preservedAttempt(ctx, { foreign:true });
  await stoppedState(ctx);
  const out = await reconcile(ctx);
  assert.equal(out.status.outputRecovery.error, "octopus_output_repository_mismatch");
  await assert.rejects(access(ctx.deliveryMarker));
});

test("recovery uses the current corrections attempt after a stop", async t => {
  const ctx = await setup(t, "corrections-stop");
  await preservedAttempt(ctx);
  const latest = await preservedAttempt(ctx, { attemptId:"corrections-current" });
  await stoppedState(ctx, { correctionsAttemptId:"corrections-current" });
  const out = await reconcile(ctx);
  assert.equal(out.status.outputPath, latest.outputPath);
  assert.equal(out.status.outputRecovery.attemptId, "corrections-current");
});

test("incomplete verification opens validation work instead of candidate-defect issues", async t => {
  const ctx = await setup(t, "unverified-progress");
  await preservedAttempt(ctx, { reviewVerification:"incomplete" });
  await stoppedState(ctx, { councilReviewFindings:["Speculative defect"], reviewNonConvergence:{ ok:true, remaining:[{ title:"Unverified candidate" }] } });
  const out = await reconcile(ctx);
  const request = JSON.parse(await readFile(ctx.deliveryMarker,"utf8"));
  assert.equal(out.status.failureClass,"review_infrastructure_failed");
  assert.equal(request.findings.length,3);
  assert.match(request.findings.join("\n"),/Complete independent review/);
  assert.doesNotMatch(request.findings.join("\n"),/Speculative defect|Unverified candidate/);
  assert.equal(out.automaticFollowUp,null);
  const explicit = detailsOf(await ctx.tool.execute("continue", {
    action:"start_followup", project:ctx.project, fromRunId:ctx.runId,
  }, undefined, undefined));
  assert.equal(explicit.error,"followup_verification_incomplete");
  assert.equal(explicit.runId,null);
  assert.deepEqual(JSON.parse(await readFile(ctx.deliveryMarker,"utf8")),request);
});

test("application rate-limit review prose cannot cancel progress; incomplete review still preserves remaining validation", async t => {
  const ctx = await setup(t,"causal-replay");
  await preservedAttempt(ctx,{reviewVerification:"incomplete"});
  const session = JSON.parse(await readFile(ctx.launched.directImplementationStatus,"utf8"));
  await writeFile(session.stdoutPath,"Review finding: matching has no concurrency or rate limits. HTTP 429 handling belongs to the application.\n");
  const active = await reconcile(ctx);
  assert.equal(active.status.phase,"implementation_launched");
  assert.notEqual(active.status.failureClass,"rate_limited");
  assert.equal(active.automaticRepositoryDelivery,null);
  const policyStop = detailsOf(await ctx.tool.execute("policy-stop",{action:"stop_implementation",...ctx.params,stopIntent:"failure-policy"},undefined,undefined));
  assert.equal(policyStop.error,"automatic_stop_not_recommended");
  await forceNonZero(ctx.launched);
  const partial = await reconcile(ctx);
  assert.equal(partial.status.phase,"closed_partial");
  assert.equal(partial.status.failureClass,"review_infrastructure_failed");
  assert.equal(partial.automaticFollowUp,null);
  const request = JSON.parse(await readFile(ctx.deliveryMarker,"utf8"));
  assert.equal(request.draft,true);
  assert.match(request.findings.join("\n"),/Complete independent review/);
});

// A local repository adapter commits the draft and reports the same PR on
// publication, verification refresh and issue lookup.
async function useDraftAdapter(ctx, issueState = "OPEN", existingBranch = "", base = "main", legacy = false) {
  await writeFile(join(ctx.root, "delivery-runner.sh"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const req = JSON.parse(fs.readFileSync(process.argv[2]));
fs.writeFileSync(${JSON.stringify(ctx.deliveryMarker)}, JSON.stringify(req));
const git = (...args) => String(execFileSync("git", args)).trim();
if (req.operation !== "issues" && git("status", "--porcelain")) {
  git("add", "-A");
  git("commit", "-qm", "draft");
}
const commit = git("rev-parse", "HEAD");
const branch = ${JSON.stringify(existingBranch)} || git("branch", "--show-current");
const refs = ${legacy} ? {} : { headRefName:branch, baseRefName:${JSON.stringify(base)} };
const pullRequest = { number:7, url:"https://example.invalid/pull/7", state:"OPEN", headRefOid:commit, ...refs };
const issues = [{number:11,title:"Finish review",body:"Review remaining work",url:"https://example.invalid/issues/11",state:${JSON.stringify(issueState)}}];
process.stdout.write(JSON.stringify({ok:true, commit, branch, pullRequest, issues}));
`);
}

test("an interrupted command session requests a real continuation issue without publishing runner output", async t => {
  const ctx = await setup(t, "command-task", process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN, "command");
  await useDraftAdapter(ctx);
  const baseline = await git(ctx.checkout, "rev-parse", "HEAD");
  await git(ctx.checkout, "commit", "--allow-empty", "-m", "in-progress command work");
  await writeFile(join(ctx.checkout, "partial.txt"), "preserve this work\n");
  await forceNonZero(ctx.launched);
  const partial = await reconcile(ctx);
  assert.equal(partial.status.phase, "closed_partial");
  const request = JSON.parse(await readFile(ctx.deliveryMarker, "utf8"));
  assert.equal(request.preservedBaseline, baseline);
  assert.notEqual(request.preservedBaseline, await git(ctx.checkout, "rev-parse", "HEAD"));
  assert.deepEqual(request.findings, ["Finish the remaining approved work on the preserved branch and rerun its validation checks."]);
  assert.equal(request.draft, true);
  assert.equal(request.autoMerge, false);
  assert.equal(await git(ctx.checkout, "show", "HEAD:partial.txt"), "preserve this work");
});

const completedReport = {
  verification_status: "complete",
  findings: [
    { severity: "normal", verdict: "confirmed", file: "src/hello.ts", line: 42, title: "Handle a blank name", detail: "Trim whitespace before choosing the greeting." },
    { severity: "normal", verdict: "false-positive", title: "Dismissed report" },
    { severity: "nit", verdict: "confirmed", title: "Optional formatting" },
  ],
};

async function checkContinuation(t, label, partial, continued) {
  const session = JSON.parse(await readFile(continued.directImplementationStatus, "utf8"));
  const prompt = await readFile(session.promptPath, "utf8");
  assert.match(prompt, /Resolve confirmed finding \(src\/hello.ts:42\): Handle a blank name/);
  assert.match(prompt, /Trim whitespace before choosing the greeting/);
  assert.doesNotMatch(prompt, /Dismissed report|Optional formatting/);
  assert.equal(continued.followUp.verificationTasks.length, 1);
  t.diagnostic(JSON.stringify({ origin: label, phase: partial.status.phase,
    before: partial.status.outputRecovery.reviewVerification, draft: partial.status.repositoryDelivery.pullRequest.number,
    sameCommit: partial.status.repositoryDelivery.commit === continued.followUp.commit,
    continuation: continued.phase, confirmedTaskInPrompt: continued.followUp.verificationTasks[0] }));
}

test("recheck requires a complete verifier document bound to the preserved attempt and PR", async t => {
  const ctx = await setup(t,"verification-refresh", process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN);
  await useDraftAdapter(ctx);
  const { outputPath } = await preservedAttempt(ctx,{ reviewVerification:"incomplete" });
  await stoppedState(ctx);
  const partial = await reconcile(ctx);
  const manifestPath = partial.status.implementationOutputHandoff.manifestPath;
  const manifest = JSON.parse(await readFile(manifestPath,"utf8"));
  const invoke = async () => detailsOf(await ctx.tool.execute("recheck",{ action:"recheck_verification", ...ctx.params }));
  assert.equal((await invoke()).error, "followup_verification_incomplete");
  const findings = join(ctx.home, ".claude-octopus", "results", "verified.json");
  await writeFile(manifestPath, JSON.stringify({ ...manifest, reviewVerification:"complete", reviewFindings:findings }));
  await writeFile(findings, JSON.stringify({ findings:[{verdict:"unverified"}] }));
  assert.equal((await invoke()).error, "followup_verification_incomplete");
  await writeFile(findings, JSON.stringify({ verification_status: "pending", findings:[{verdict:"confirmed"}] }));
  assert.equal((await invoke()).error, "followup_verification_incomplete");
  await writeFile(findings, JSON.stringify(completedReport));
  await writeFile(join(outputPath, "changed.txt"), "not reviewed\n");
  assert.equal((await invoke()).error, "verification_recheck_output_changed");
  await rm(join(outputPath, "changed.txt"));
  await useDraftAdapter(ctx, "OPEN", "", "changed-base");
  assert.equal((await invoke()).error, "verification_recheck_pull_request_changed");
  await useDraftAdapter(ctx);
  // A pre-upgrade publisher saved the requested base only in the initial request.
  const legacy = structuredClone(partial.status);
  delete legacy.repositoryDelivery.pullRequest.baseRefName;
  await writeFile(join(ctx.launched.dir, "status.json"), JSON.stringify(legacy));
  await useDraftAdapter(ctx, "OPEN", "", "changed-base");
  assert.equal((await invoke()).error, "verification_recheck_pull_request_changed");
  // A legacy adapter returns the recorded PR number, URL and head OID.
  await useDraftAdapter(ctx, "OPEN", "", "main", true);
  const restored = await invoke();
  assert.equal(restored.ok,true,JSON.stringify(restored));
  assert.equal(restored.status.phase,"closed_partial");
  assert.equal(restored.status.outputRecovery.reviewVerification,"complete");
  const refreshed = JSON.parse(await readFile(join(ctx.launched.dir, "verification_recheck.json"), "utf8"));
  assert.equal(refreshed.pullRequest.headRefName, undefined);
  assert.equal(refreshed.pullRequest.headRefOid, partial.status.repositoryDelivery.commit);
  assert.equal(restored.status.validationEvidence,null);
  await rm(findings); // only the frozen recheck can supply these tasks now
  await useDraftAdapter(ctx, "CLOSED");
  assert.equal((await reconcile(ctx)).automaticFollowUp,null);
  const continued = detailsOf(await ctx.tool.execute("continue",{ action:"start_followup", project:ctx.project, fromRunId:ctx.runId }));
  assert.equal(continued.ok,true,JSON.stringify(continued));
  assert.equal(continued.followUp.pullRequest.number,7);
  assert.deepEqual(continued.followUp.issues, []);
  await checkContinuation(t, "current", partial, continued);

  // The verifier task has no corresponding open issue. Interrupt this first
  // follow-up on a later commit before it addresses the original finding.
  await useDraftAdapter(ctx, "CLOSED", continued.followUp.branch);
  const retry = { ...ctx, runId: continued.runId, checkout: outputPath, launched: continued,
    params: { ...ctx.params, runId: continued.runId, projectRoot: outputPath } };
  const again = await preservedAttempt(retry);
  await writeFile(join(again.outputPath, "additional.txt"), "more partial progress\n");
  await stoppedState(retry);
  const preserved = await reconcile(retry);
  assert.equal(preserved.status.phase, "closed_partial");
  const second = detailsOf(await ctx.tool.execute("second", { action:"start_followup", project:ctx.project, fromRunId:continued.runId }));
  assert.equal(second.ok, true, second.error);
  assert.equal(second.followUp.generation, 2);
  assert.equal(second.followUp.pullRequest.number, 7);
  assert.deepEqual(second.followUp.issues, []);
  assert.notEqual(second.followUp.commit, continued.followUp.commit);
  assert.equal(second.followUp.originalPlan, continued.followUp.originalPlan);
  await checkContinuation(t, "second interruption", preserved, second);
});

test("resuming a published review failure validates and completes the same draft by default", async t => {
  const ctx = await setup(t,"draft-resume", process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN);
  // Exercise an older delivery adapter that omitted the PR base.
  ctx.params.repositoryBaseBranch = "release";
  await useDraftAdapter(ctx, "OPEN", "", null);
  await preservedAttempt(ctx);
  const session = JSON.parse(await readFile(ctx.launched.directImplementationStatus,"utf8"));
  await writeFile(session.stdoutPath,"Contextual code review\nNo changes found to review\nThis is NOT a clean review\n");
  await forceNonZero(ctx.launched);
  const partial = await reconcile(ctx);
  assert.equal(partial.status.phase,"closed_partial");
  assert.equal(partial.status.repositoryDelivery.classification,"partial");
  const invoke = async (action,extra={}) => detailsOf(await ctx.tool.execute(action,{ action, ...ctx.params, ...extra }));
  delete ctx.params.repositoryBaseBranch;
  await useDraftAdapter(ctx, "OPEN", "", "release");
  const resumed = await invoke("resume_finalization");
  assert.equal(resumed.ok,true,JSON.stringify(resumed));
  assert.equal(resumed.status.resumedDelivery.pullRequest.number,7);
  assert.equal(resumed.status.resumedDelivery.baseBranch, "release");
  assert.equal((await invoke("request_final_validation")).error,"mechanical_validation_required");
  assert.equal((await invoke("run_final_validation")).ok,true);
  assert.equal((await invoke("request_final_validation")).ok,true);
  const accepted = await invoke("record_final_validation",{validationText:"go"});
  assert.equal(accepted.phase,"delivery_published",JSON.stringify(accepted));
  const request = JSON.parse(await readFile(ctx.deliveryMarker,"utf8"));
  assert.equal(request.classification,"success");
  assert.equal(request.targetPullRequest.number,7);
  assert.equal(request.baseBranch, "release");
  assert.equal(request.targetCommit,partial.status.repositoryDelivery.commit);
  assert.equal(request.targetBranch,partial.status.repositoryDelivery.branch);
  assert.deepEqual(request.closesIssues,[11]);
});

// Set this to a built plugin entry point from before recovery support.
// The prior plugin writes real state. Only the external processes and PR are fixtures.
if (process.env.DEVELOPMENT_CYCLE_TEST_PREVIOUS_PLUGIN) {
  test("a previously launched interrupted run survives an upgrade, verification and continuation on its draft", async t => {
    const ctx = await setup(t, "previous-plugin", process.env.DEVELOPMENT_CYCLE_TEST_PREVIOUS_PLUGIN);
    const attempt = ctx.launched.implementationAttemptId;
    assert.ok(attempt, "This upgrade fixture requires the prior plugin's persisted Octopus attempt ID");
    await useDraftAdapter(ctx);
    const { outputPath } = await preservedAttempt(ctx);
    const manifestPath = join(ctx.home, ".claude-octopus", "results", `.tangle-${attempt}-git.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const findings = join(ctx.home, ".claude-octopus", "results", "pending-review.json");
    await writeFile(manifestPath, JSON.stringify({ ...manifest, reviewVerification: "complete", reviewFindings: findings }));
    await writeFile(findings, JSON.stringify({ verification_status: "pending", findings: [] }));
    await forceNonZero(ctx.launched);
    const statusPath = join(ctx.launched.dir, "status.json");
    const previous = await readFile(statusPath, "utf8");
    const { default: plugin } = await import(`${process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN || "../dist/index.js"}?upgrade=${Date.now()}`);
    plugin.register({ pluginConfig: {}, registerTool(v) { ctx.tool = v; } });
    const invoke = async (action, params = ctx.params) => detailsOf(await ctx.tool.execute(action, { action, ...params }));
    assert.equal((await invoke("status")).status.implementationAttemptId, attempt);
    assert.equal(await readFile(statusPath, "utf8"), previous);
    const partial = await reconcile(ctx);
    assert.equal(partial.status.phase, "closed_partial");
    assert.equal(partial.status.outputRecovery.reviewVerification, "incomplete");
    assert.equal(partial.status.repositoryDelivery.pullRequest.number, 7);
    assert.equal(await readFile(join(outputPath, "partial.txt"), "utf8"), "preserve completed work\n");
    const followup = { project: ctx.project, fromRunId: ctx.runId };
    assert.equal((await invoke("start_followup", followup)).error, "followup_verification_incomplete");
    assert.equal((await invoke("recheck_verification")).error, "followup_verification_incomplete");
    await writeFile(findings, JSON.stringify(completedReport));
    const released = await invoke("recheck_verification");
    assert.equal(released.ok, true, released.error);
    assert.equal(released.status.validationEvidence, null);
    assert.equal((await reconcile(ctx)).automaticFollowUp, null);
    const next = await invoke("start_followup", followup);
    assert.equal(next.ok, true, next.error);
    assert.equal(next.followUp.pullRequest.number, 7);
    assert.equal(next.followUp.commit, partial.status.repositoryDelivery.commit);
    assert.equal(next.followUp.issues[0].number, 11);
    await checkContinuation(t, "pre-PR main", partial, next);
    assert.equal((await invoke("start_followup", followup)).error, "followup_already_started");
  });
}

if (process.env.DEVELOPMENT_CYCLE_TEST_STABLE_PLUGIN) {
  async function upgrade(ctx) {
    const { default: plugin } = await import(`${process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN || "../dist/index.js"}?stable=${Date.now()}`);
    plugin.register({ pluginConfig: {}, registerTool(v) { ctx.tool = v; } });
    return async (action, params = ctx.params) => detailsOf(await ctx.tool.execute(action, { action, ...params }));
  }

  test("v0.2.1 interrupted command delivery preserves its files, settings and original plan through continuation", async t => {
    const ctx = await setup(t, "stable-command", process.env.DEVELOPMENT_CYCLE_TEST_STABLE_PLUGIN, "command");
    await useDraftAdapter(ctx);
    const session = JSON.parse(await readFile(ctx.launched.directImplementationStatus, "utf8"));
    const exit = await new Promise((resolveExit, reject) => {
      const child = spawn(session.runnerPath, [], { detached: true, stdio: "ignore", timeout: 10000 });
      child.once("error", reject);
      child.once("close", resolveExit);
    });
    assert.equal(exit, 8);
    const path = join(ctx.launched.dir, "status.json");
    const previous = await readFile(path, "utf8");
    const original = JSON.parse(previous);
    const plan = await readFile(original.plan, "utf8");
    const invoke = await upgrade(ctx);
    for (const params of [{ project: ctx.project }, ctx.params]) {
      const loaded = await invoke("status", params);
      assert.equal(loaded.runId, ctx.runId);
      assert.deepEqual(loaded.status, original);
      assert.equal(await readFile(path, "utf8"), previous);
    }
    const partial = await reconcile(ctx);
    assert.equal(partial.status.phase, "closed_partial", partial.status.nextAction);
    assert.equal(partial.status.projectRoot, ctx.checkout);
    assert.equal(partial.status.projectWikiPath, ctx.projectWikiPath);
    assert.equal(partial.status.implementationAdapter, "command");
    assert.equal(partial.status.repositoryDelivery.branch, "feat/upgrade");
    assert.equal(partial.status.repositoryDelivery.classification, "partial");
    assert.equal(await git(ctx.checkout, "show", "HEAD:partial.txt"), "work from the stable release");
    const request = JSON.parse(await readFile(ctx.deliveryMarker, "utf8"));
    assert.equal(request.draft, true);
    assert.equal(request.autoMerge, false);
    assert.equal(request.findings.length, 1);
    assert.match(request.findings[0], /preserved branch.*validation checks/);
    const followup = await invoke("start_followup", { project: ctx.project, fromRunId: ctx.runId });
    assert.equal(followup.ok, true, followup.error);
    assert.equal(followup.implementationAdapter, "command");
    assert.equal(followup.followUp.commit, partial.status.repositoryDelivery.commit);
    assert.equal(followup.followUp.pullRequest.number, 7);
    assert.equal(followup.followUp.issues[0].number, 11);
    assert.equal(await readFile(followup.followUp.originalPlan, "utf8"), plan);
    const continued = await invoke("status", { project: ctx.project, runId: followup.runId });
    assert.equal(continued.status.projectWikiPath, ctx.projectWikiPath);
    assert.equal(continued.status.projectRoot, ctx.checkout);
    assert.equal((await invoke("status")).status.followUpRunId, followup.runId);
    t.diagnostic(JSON.stringify({ origin: "v0.2.1 command", exit, phase: partial.status.phase,
      adapter: continued.status.implementationAdapter, branch: partial.status.repositoryDelivery.branch,
      preservedFile: await git(ctx.checkout, "show", "HEAD:partial.txt"),
      draft: request.draft, pullRequest: followup.followUp.pullRequest.number, issue: followup.followUp.issues[0].number,
      planUnchanged: plan === await readFile(followup.followUp.originalPlan, "utf8"), continuation: continued.status.phase }));
  });

  test("v0.2.1 Octopus sessions without attempt IDs never borrow a later worktree", async t => {
    const ctx = await setup(t, "stable-octopus", process.env.DEVELOPMENT_CYCLE_TEST_STABLE_PLUGIN);
    assert.equal(ctx.launched.implementationAttemptId, undefined);
    await preservedAttempt(ctx, { attemptId: "unrelated" });
    await forceNonZero(ctx.launched);
    const invoke = await upgrade(ctx);
    const held = await reconcile(ctx);
    assert.equal(held.status.outputRecovery.error, "octopus_attempt_id_missing");
    assert.equal(held.status.phase, "implementation_failed");
    assert.equal(held.automaticRepositoryDelivery, null);
    await assert.rejects(access(ctx.deliveryMarker));
    // An explicitly authorized new attempt in the same run has a verifiable
    // identity. The original plan and settings remain those of the old run.
    await useDraftAdapter(ctx);
    const originalPlan = await readFile(held.status.plan, "utf8");
    ctx.launched = await invoke("start_implementation");
    assert.equal(ctx.launched.ok, true, ctx.launched.error);
    assert.ok(ctx.launched.implementationAttemptId);
    await preservedAttempt(ctx, { reviewVerification: "incomplete" });
    await forceNonZero(ctx.launched);
    const partial = await reconcile(ctx);
    assert.equal(partial.status.phase, "closed_partial");
    assert.equal(partial.status.outputRecovery.attemptId, ctx.launched.implementationAttemptId);
    assert.equal((await invoke("recheck_verification")).error, "followup_verification_incomplete");
    const manifestPath = partial.status.implementationOutputHandoff.manifestPath;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const findings = join(ctx.home, ".claude-octopus", "results", "verified.json");
    await writeFile(findings, JSON.stringify(completedReport));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, reviewVerification: "complete", reviewFindings: findings }));
    assert.equal((await invoke("recheck_verification")).ok, true);
    const followup = await invoke("start_followup", { project: ctx.project, fromRunId: ctx.runId });
    assert.equal(followup.ok, true, followup.error);
    assert.equal(followup.followUp.pullRequest.number, 7);
    assert.equal(followup.followUp.commit, partial.status.repositoryDelivery.commit);
    assert.equal(await readFile(followup.followUp.originalPlan, "utf8"), originalPlan);
    await checkContinuation(t, "v0.2.1 Octopus plus explicit retry", partial, followup);
  });
}

test("initial stopped delivery uses the completed verifier report even before a correction summary exists", async t => {
  const ctx = await setup(t, "verified-before-stop");
  await preservedAttempt(ctx);
  const results = join(ctx.home, ".claude-octopus", "results");
  const path = join(results, `.tangle-${ctx.launched.implementationAttemptId}-git.json`);
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const reviewFindings = join(results, "completed-review.json");
  await writeFile(reviewFindings, JSON.stringify(completedReport));
  await writeFile(path, JSON.stringify({ ...manifest, reviewVerification: "complete", reviewFindings }));
  await stoppedState(ctx);
  const { status, automaticFollowUp } = await reconcile(ctx);
  assert.equal(status.phase, "closed_partial");
  assert.equal(automaticFollowUp, null);
  const request = JSON.parse(await readFile(ctx.deliveryMarker, "utf8"));
  assert.equal(request.draft, true);
  assert.equal(request.autoMerge, false);
  assert.deepEqual(request.findings, ["Resolve confirmed finding (src/hello.ts:42): Handle a blank name — Trim whitespace before choosing the greeting."]);
  t.diagnostic(JSON.stringify({ origin: "completed before stop", phase: status.phase, draft: request.draft, issuesRequested: request.findings }));
});

for (const kind of ["absent path", "missing report", "legacy findings", "partial verdicts", "invalid state"]) {
  test(`a complete manifest needs verified evidence before continuation (${kind})`, async t => {
    const ctx = await setup(t, "evidence-hold", process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN);
    await useDraftAdapter(ctx);
    await preservedAttempt(ctx, { reviewVerification: "complete" });
    const results = join(ctx.home, ".claude-octopus", "results");
    const path = join(results, `.tangle-${ctx.launched.implementationAttemptId}-git.json`);
    const manifest = JSON.parse(await readFile(path, "utf8"));
    const report = join(results, "review.json");
    if (kind !== "absent path") manifest.reviewFindings = report;
    if (kind === "invalid state") manifest.reviewVerification = "failed";
    await writeFile(path, JSON.stringify(manifest));
    if (kind === "legacy findings" || kind === "partial verdicts") {
      const unverified = { severity: "normal", title: "Not verified" };
      await writeFile(report, JSON.stringify({ findings: kind === "partial verdicts"
        ? [completedReport.findings[0], unverified] : [unverified] }));
    } else if (kind === "invalid state") await writeFile(report, JSON.stringify(completedReport));
    await forceNonZero(ctx.launched);
    const partial = await reconcile(ctx);
    assert.equal(partial.status.phase, "closed_partial");
    assert.equal(partial.status.outputRecovery.reviewVerification, "incomplete");
    assert.equal(partial.automaticFollowUp, null);
    const request = JSON.parse(await readFile(ctx.deliveryMarker, "utf8"));
    assert.match(request.findings.join("\n"), /Complete independent review/);
    assert.doesNotMatch(request.findings.join("\n"), /Not verified|Handle a blank name/);
    const run = (action, params) => ctx.tool.execute(action, { action, project: ctx.project, ...params }).then(detailsOf);
    assert.equal((await run("start_followup", { fromRunId:ctx.runId })).error, "followup_verification_incomplete");
    assert.equal((await run("recheck_verification", { runId:ctx.runId })).error, "followup_verification_incomplete");
    await writeFile(report, JSON.stringify(completedReport));
    await writeFile(path, JSON.stringify({ ...manifest, reviewVerification:"complete", reviewFindings:report }));
    const restored = await run("recheck_verification", { runId:ctx.runId });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(restored.status.verificationTasks.length, 1);
    assert.match(restored.status.verificationTasks[0], /Handle a blank name/);
    assert.equal(restored.status.phase, "closed_partial");
  });
}

test("two requests to continue one preserved draft can launch only one implementation", async t => {
  const ctx = await setup(t, "one-continuation", process.env.DEVELOPMENT_CYCLE_TEST_UPGRADED_PLUGIN);
  await useDraftAdapter(ctx);
  await preservedAttempt(ctx);
  await stoppedState(ctx);
  const partial = await reconcile(ctx);
  assert.equal(partial.status.phase, "closed_partial");
  assert.equal(partial.automaticFollowUp, null);
  const attempts = await Promise.all(["first", "second"].map(async runId =>
    detailsOf(await ctx.tool.execute(runId, { action: "start_followup", project: ctx.project, fromRunId: ctx.runId, runId }))));
  assert.equal(attempts.filter(result => result.ok).length, 1);
  const accepted = attempts.find(result => result.ok);
  const refused = attempts.find(result => !result.ok);
  assert.equal(refused.error, "followup_already_started");
  assert.equal(refused.followUpRunId, accepted.runId);
  const source = detailsOf(await ctx.tool.execute("read-source", { action: "status", project: ctx.project, runId: ctx.runId }));
  assert.equal(source.status.followUpRunId, accepted.runId);
  assert.equal(accepted.followUp.commit, partial.status.repositoryDelivery.commit);
});
