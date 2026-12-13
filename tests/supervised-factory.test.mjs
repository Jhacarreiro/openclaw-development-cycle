import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { writeCanonicalRoutingConfig } from "./helpers/octopus-routing.mjs";
import { parseFactoryPolicy, parseFunctionalSpecification } from "../dist/core/functional-specification.js";

const spec = `# Personal greeting

## Purpose
Greet a user by name.
## Actors
A signed-in user.
## Behaviors
Show the user's name when a profile exists. Use a neutral greeting otherwise.
## Constraints
The greeting must work offline. No external requests.
## Dependencies
Existing profile only.
## Acceptance
- [AC-1] MUST display a greeting with the name for a known user.
- [AC-2] SHOULD use a short message.
Satisfaction Target: 0.90
`;
const text = path => readFile(path, "utf8");
const json = async path => JSON.parse(await text(path));
const write = (path, data) => writeFile(path, JSON.stringify(data));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const success = result => { assert.equal(result.ok, true, result.error || result.status?.nextAction); return result; };

function recordPackageResult(t, evidence) {
  if (process.env.DEVELOPMENT_CYCLE_TEST_PLUGIN) t.diagnostic(JSON.stringify(evidence));
}

async function setup(t, policy = {}, settings = {}, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dc-supervised-"));
  const home = join(root, "home");
  const project = "hello";
  const runId = "greeting";
  const projectRoot = join(root, "repo");
  const projectWikiPath = join(root, "docs", project);
  const stateRoot = join(root, "state");
  const octopusRoot = join(root, "octopus");
  const supervisor = join(root, "supervisor.py");
  writeCanonicalRoutingConfig(home);
  await mkdir(join(projectRoot, "src"), { recursive: true });
  await mkdir(projectWikiPath, { recursive: true });
  await mkdir(join(octopusRoot, "scripts", "lib"), { recursive: true });
  git(projectRoot, "init", "-b", "main");
  git(projectRoot, "config", "user.email", "test@example.com");
  git(projectRoot, "config", "user.name", "Test");
  await writeFile(join(projectRoot, "src/hello.txt"), "Hello!\n");
  git(projectRoot, "add", "src");
  git(projectRoot, "commit", "-m", "baseline");
  const validation = join(projectWikiPath, "validation.json");
  await write(validation, {
    commands: ["git diff --check"],
    factory: { allowedPaths: ["src/"], checks: { "AC-1": "grep -qx 'Hello Ada!' src/hello.txt" },
      risk: "low", skipLowRiskCouncil: true, autoAccept: true, ...policy },
  });
  const configure = value => write(join(octopusRoot, "settings.json"), value);
  await configure(settings);
  const events = async () => (await text(join(octopusRoot, "events")).catch(() => "")).trim().split("\n").filter(Boolean);
  await writeFile(join(octopusRoot, "scripts/lib/factory-stages.sh"), "");
  const helper = join(octopusRoot, "scripts/lib/factory-stage.py");
  const fixture = resolve("tests/helpers/factory-stage-fixture.mjs");
  if (options.script) await copyFile(join(process.env.DEVELOPMENT_CYCLE_TEST_OCTOPUS_ROOT, "scripts/lib/factory-stage.py"), helper);
  else await writeFile(helper, `import os, sys\nos.execv(${JSON.stringify(process.execPath)}, ${JSON.stringify([process.execPath, fixture])} + sys.argv[1:])\n`);
  await writeFile(join(octopusRoot, "scripts/orchestrate.sh"),
    options.script || `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  await writeFile(supervisor, `import json, os, sys
pid = os.getppid()
if sys.argv[-1] == 'ping': print(json.dumps({'ok': True, 'subreaper': True, 'pid': pid}))
elif sys.argv[-3] == 'launch': print(json.dumps({'ok': True, 'pid': pid, 'pgid': os.getpgid(pid), 'supervisorPid': pid}))
else: sys.exit(1)
`);
  const env = {
    HOME: home,
    DEVELOPMENT_CYCLE_STATE_ROOT: stateRoot, DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT: join(root, "docs"),
    DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED: "false", DEVELOPMENT_CYCLE_OBSERVER_ENABLED: "false",
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ENABLED: options.delivery ? "true" : "false",
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_COMMAND: process.execPath,
    DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ARGS_JSON: JSON.stringify([resolve("tests/helpers/factory-delivery-fixture.mjs")]),
    DEVELOPMENT_CYCLE_FOLLOWUP_AUTO_START: String(options.automatic !== false),
    DEVELOPMENT_CYCLE_OCTOPUS_ROOT: octopusRoot, DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_PATH: supervisor,
    DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_SOCKET: join(root, "supervisor.sock"),
  };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const entryPoint = process.env.DEVELOPMENT_CYCLE_TEST_PLUGIN || "../dist/index.js";
  const { default: plugin } = await import(`${entryPoint}?factory=${Math.random()}`);
  let tool;
  plugin.register({ pluginConfig: {}, registerTool(v) { tool = v; } });
  const invoke = async (action, other = {}) => {
    const result = await tool.execute(action, { action, project, runId, notifyMain: false, ...other }, undefined, undefined);
    return result?.details ?? result;
  };
  const record = (other = {}) => invoke("record_plan", {
    planKind: "functional_specification", projectRoot, projectWikiPath, planText: spec, ...other,
  });
  const reconcile = (other = {}) => invoke("reconcile", {
    autoStopStalled: false, autoRunFinalValidation: false, autoRunCouncilReview: false, autoFinalizeDelivery: false, ...other,
  });
  const start = (other = {}) => invoke("start_implementation", { implementationAdapter: "octopus", ...other });
  const deliver = async (args = {}) => {
    const launched = success(args.launched || await start(args.start));
    const { implementationAttemptId: id, directImplementationStatus: path } = launched;
    const session = await json(path);
    const output = join(home, ".claude-octopus", "worktrees", "tangle", id, "integration");
    const branch = `octopus/run/${id}/integration`;
    const source = args.source || projectRoot;
    await mkdir(join(output, ".."), { recursive: true });
    git(source, "worktree", "add", "-b", branch, output);
    await writeFile(join(output, "src/hello.txt"), args.contents || "Hello Ada!\n");
    if (args.edit) await args.edit(output);
    const results = join(home, ".claude-octopus", "results");
    await mkdir(results, { recursive: true });
    const reviewFindings = join(results, `review-${id}.json`);
    await write(reviewFindings, { verification_status: "complete", findings: args.findings || [] });
    await write(join(results, `.tangle-${id}-git.json`), {
      reviewFindings,
      sourceRepository: source, sourceCommit: git(source, "rev-parse", "HEAD"),
      runWorktree: output, runBranch: branch, reviewVerification: args.verification || "complete",
    });
    const exitedAt = new Date().toISOString();
    await writeFile(session.exitCodePath, "0\n");
    await writeFile(session.exitedAtPath, exitedAt);
    await write(path, { ...session, status: "completed", launchState: "exited", exitCode: 0, exitedAt });
    return { output, session, launched };
  };
  return { invoke, record, reconcile, start, deliver, configure, events, home, stateRoot, projectRoot, validation, octopusRoot };
}

async function validated(t, policy, settings, options) {
  const ctx = await setup(t, policy, settings, options);
  success(await ctx.record());
  const delivery = await ctx.deliver();
  const { status, dir } = await ctx.reconcile();
  assert.equal(status.phase, "implementation_delivered", status.nextAction);
  assert.match(status.nextAction, /run_final_validation.*evaluate_factory/);
  const result = await ctx.invoke("run_final_validation");
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 900));
  return { ...ctx, ...delivery, dir, status: (await ctx.invoke("status")).status };
}

test("functional approval starts one supervised implementation and withholds private scenarios", async t => {
  const ctx = await validated(t);
  const prompt = await text(ctx.session.promptPath);
  assert.match(prompt, /named greeting/);
  assert.doesNotMatch(prompt, /secret-canary|scenarios-holdout/);
  assert.equal(ctx.status.validationEvidence.criterionEvidence[0].passed, true);
  assert.match(ctx.status.nextAction, /evaluate_factory/);
  assert.equal((await ctx.invoke("request_final_validation")).ok, false);
  assert.equal((await ctx.invoke("finalize_delivery")).ok, false);
  const evaluation = success(await ctx.invoke("evaluate_factory"));
  assert.equal(evaluation.summary.passed, true);
  assert.equal(Object.hasOwn(evaluation.summary, "failedCriterionIds"), false);
  assert.equal(evaluation.status.factory.evaluation.councilRequired, false);
  assert.equal(evaluation.status.factory.evaluation.automatic, true);
  assert.doesNotMatch(JSON.stringify(evaluation), /secret-canary/);
  assert.equal((await ctx.invoke("evaluate_factory")).reused, true);
  const accepted = await ctx.reconcile({ autoRunFinalValidation: true, autoRunCouncilReview: true, autoFinalizeDelivery: true });
  assert.equal(accepted.status.factory.decision, "go");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("contract requires unique criteria, bounded policy, a real check per MUST and an explicit path list", () => {
  const { criteria, target } = parseFunctionalSpecification(spec);
  assert.equal(target, 0.9);
  assert.deepEqual(criteria.map(c => c.priority), ["MUST", "SHOULD"]);
  assert.throws(() => parseFunctionalSpecification(spec.replace("AC-2", "AC-1")), /invalid_or_duplicate/);
  assert.throws(() => parseFunctionalSpecification(spec.replace("MUST", "SHOULD")), /mandatory_criterion/);
  assert.throws(() => parseFunctionalSpecification(spec.replace("0.90", "NaN")), /invalid_satisfaction_target/);
  assert.throws(() => parseFunctionalSpecification(spec.replace("## Constraints", "## Example")), /missing_constraints/);
  assert.throws(() => parseFunctionalSpecification("```\n" + spec + "\n```"), /missing_purpose/);
  const base = { allowedPaths: ["src/"], checks: { "AC-1": "npm test" } };
  const defaults = parseFactoryPolicy(base, criteria);
  assert.equal(defaults.autoAccept, false);
  assert.equal(defaults.skipLowRiskCouncil, false);
  assert.equal(defaults.maxImplementations, 2);
  assert.throws(() => parseFactoryPolicy({ ...base, checks: {} }, criteria), /missing_check_AC-1/);
  for (const patch of [
    { unknown: true }, { checks: { "AC-1": "" } }, { risk: "safe" }, { maxImplementations: 0 },
    { autoAccept: 1 }, { holdoutRatio: 1 }, { minimumScore: 0 }, { stageTimeoutSeconds: 10000 },
    ...["./", "/", "src/../other", "src//", ".git/config", "a\\b", "*"].map(p => ({ allowedPaths: [p] })),
  ]) assert.throws(() => parseFactoryPolicy({ ...base, ...patch }, criteria), /factory_policy_invalid/);
});

test("a trusted default covers mandatory criteria once and respects explicit checks", async t => {
  const criteria = parseFunctionalSpecification(spec).criteria;
  const policy = { allowedPaths: ["src/"], checks: { "*": "npm test", "AC-1": "npm run greeting" } };
  assert.deepEqual(parseFactoryPolicy(policy, criteria).checks, { "AC-1": "npm run greeting" });
  assert.throws(() => parseFactoryPolicy({ ...policy, checks: { "*": " " } }, criteria), /invalid_checks/);
  const ctx = await setup(t, { checks: { "*": "git diff --check" } });
  success(await ctx.record({ planText: spec.replace("SHOULD", "MUST") }));
  await write(ctx.validation, { factory: { checks: { "*": "exit 1" } } });
  await ctx.deliver();
  const result = await ctx.reconcile({ autoRunFinalValidation: true });
  assert.equal(result.automaticValidation.commandResults.length, 1);
  assert.deepEqual(result.status.criterionEvidence.map(c => [c.id, c.commandIndex, c.passed]),
    [["AC-1", 0, true], ["AC-2", 0, true]]);
});

test("approval freezes project checks, criteria, source and adapter without accepting force overrides", async t => {
  const ctx = await setup(t);
  assert.equal((await ctx.record({ force: true, planText: "draft" })).error, "factory_spec_missing_purpose");
  assert.equal((await ctx.record({ validationConfigPath: ctx.validation })).error, "factory_project_policy_required");
  assert.equal((await ctx.record({ implementationAdapter: "claude" })).error, "factory_project_policy_required");
  const approved = success(await ctx.record());
  assert.equal(approved.criteria.length, 2);
  assert.equal((await ctx.record()).error, "factory_frozen_run");
  assert.equal((await ctx.invoke("request_plan")).error, "factory_frozen_run");
  await writeFile(approved.plan, spec + "\nNew instruction");
  assert.equal((await ctx.start()).error, "factory_input_changed");
  await writeFile(approved.plan, spec);
  await writeFile(join(ctx.projectRoot, "extra"), "unapproved");
  assert.equal((await ctx.start()).error, "factory_source_dirty");
  assert.deepEqual(await ctx.events(), []);
});

test("missing stage support and rejected quality cannot launch the implementation", async t => {
  const ctx = await setup(t, {}, { reject: true });
  success(await ctx.record());
  const library = join(ctx.octopusRoot, "scripts/lib/factory-stages.sh");
  await rm(library);
  for (let i = 0; i < 3; i++) assert.equal((await ctx.start()).error, "factory_stages_unavailable");
  const waiting = (await ctx.invoke("status")).status.factory;
  assert.equal(waiting.preparations, 0);
  assert.equal(waiting.startedAt, undefined);
  assert.deepEqual(await ctx.events(), []);
  await writeFile(library, "");
  assert.equal((await ctx.start()).error, "factory_specification_rejected");
  assert.equal((await ctx.start()).error, "factory_specification_rejected");
  assert.equal((await ctx.start()).error, "factory_preparation_limit");
  assert.equal((await ctx.invoke("status")).status.factory.implementations, 0);
});

test("automatic project check discovery is frozen before implementation can remove the test script", async t => {
  const ctx = await setup(t, { allowedPaths: ["src/", "package.json"] });
  await write(ctx.validation, { ...await json(ctx.validation), commands: "auto" });
  await write(join(ctx.projectRoot, "package.json"), { scripts: { test: "exit 0" } });
  git(ctx.projectRoot, "add", "package.json");
  git(ctx.projectRoot, "commit", "-m", "Approved project test");
  success(await ctx.record());
  await ctx.deliver({ edit: output => write(join(output, "package.json"), { scripts: {} }) });
  const result = await ctx.reconcile({ autoRunFinalValidation: true, autoRunCouncilReview: true });
  assert.equal(result.status.phase, "external_validation_needs_revision");
  assert.match(result.status.nextAction, /finalize_delivery/);
  const check = result.automaticValidation.commandResults.find(r => r.command === "npm test");
  assert.equal(check?.ok, false);
  assert.equal(result.status.factory.evaluation, undefined);
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
});

test("a failed frozen MUST cannot be overridden by later project edits or reach Factory evaluation", async t => {
  const ctx = await setup(t);
  success(await ctx.record());
  await write(ctx.validation, { commands: ["true"], factory: { checks: { "AC-1": "true" } } });
  await ctx.deliver({ contents: "Hello stranger!\n" });
  const result = await ctx.reconcile({ autoRunFinalValidation: true, autoRunCouncilReview: true });
  assert.equal(result.status.phase, "external_validation_needs_revision");
  assert.equal(result.status.factory.evaluation, undefined);
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
  assert.equal((await ctx.invoke("evaluate_factory")).ok, false);
  assert.equal((await ctx.invoke("record_final_validation", { validationText: "go" })).ok, false);
  assert.equal((await ctx.invoke("start_corrections")).ok, false);
});

test("one failed holdout forces revision even with a passing composite and no leaked answer", async t => {
  const ctx = await validated(t, {}, { fail: true });
  const result = await ctx.invoke("evaluate_factory");
  assert.equal(result.ok, false);
  assert.equal(result.summary.score, 0.9375);
  assert.equal(result.summary.verdict, "PASS");
  assert.equal(result.summary.holdoutRate, 0.75);
  assert.deepEqual(result.summary.failedCriterionIds, ["AC-2"]);
  assert.equal(result.phase, "final_revised");
  recordPackageResult(t, { scenario: "failed holdout", score: result.summary.score, holdoutRate: result.summary.holdoutRate, phase: result.phase });
  assert.equal(result.status.factory.decision, "revise");
  assert.doesNotMatch(await text(join(ctx.dir, "factory_result.json")), /secret-canary/);
  assert.equal((await ctx.invoke("evaluate_factory")).ok, false);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("evaluation outages retry the same split and same checkout without extra implementation", async t => {
  const ctx = await validated(t, {}, { outage: true });
  const failed = await ctx.invoke("evaluate_factory");
  assert.equal(failed.phase, "factory_evaluation_failed");
  assert.equal(failed.error, "factory_stage_failed");
  await ctx.configure({ omit: true });
  assert.equal((await ctx.invoke("evaluate_factory")).error, "factory_holdouts_missing");
  await ctx.configure({});
  const result = success(await ctx.invoke("evaluate_factory"));
  assert.deepEqual(result.status.factory.preparation, ctx.status.factory.preparation);
  assert.equal(result.status.factory.evaluations, 3);
  assert.equal(result.status.factory.implementations, 1);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "factory-evaluate", "factory-evaluate"]);
});

test("a missing evaluator cannot spend the last evaluation or force another implementation", async t => {
  const ctx = await validated(t, { maxEvaluations: 1 });
  const library = join(ctx.octopusRoot, "scripts/lib/factory-stages.sh");
  await rm(library);
  const held = await ctx.invoke("evaluate_factory");
  assert.equal(held.error, "factory_stages_unavailable");
  assert.equal(held.status.factory.evaluations, 0);
  assert.equal(held.status.factory.startedAt, ctx.status.factory.startedAt);
  await writeFile(library, "");
  const result = success(await ctx.invoke("evaluate_factory"));
  assert.equal(result.status.factory.evaluations, 1);
  assert.equal(result.status.factory.implementations, 1);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("mismatched and moving outputs remain blocked and consume the evaluation budget", async t => {
  const ctx = await validated(t, { maxEvaluations: 2 }, { stale: true });
  assert.equal((await ctx.invoke("evaluate_factory")).error, "factory_evaluation_identity_mismatch");
  await ctx.configure({ mutate: true });
  assert.equal((await ctx.invoke("evaluate_factory")).error, "validation_evidence_stale");
  await ctx.configure({});
  assert.equal((await ctx.invoke("evaluate_factory")).error, "validation_evidence_stale");
  await writeFile(join(ctx.output, "src/hello.txt"), "Hello Ada!\n");
  assert.equal((await ctx.invoke("evaluate_factory")).error, "factory_evaluation_limit");
  assert.equal((await ctx.invoke("request_final_validation")).ok, false);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "factory-evaluate"]);
});

test("high risk requires an independent council and a fresh explicit decision", async t => {
  const ctx = await validated(t, { risk: "high" });
  const evaluation = success(await ctx.invoke("evaluate_factory"));
  assert.equal(evaluation.status.factory.evaluation.councilRequired, true);
  assert.equal(evaluation.status.factory.evaluation.automatic, false);
  assert.equal((await ctx.invoke("request_final_validation")).error, "factory_council_required");
  assert.equal((await ctx.reconcile({ autoFinalizeDelivery: true })).status.phase, "external_validation_passed");
  const reviewed = await ctx.reconcile({ autoRunCouncilReview: true, autoFinalizeDelivery: true });
  assert.equal(reviewed.status.phase, "council_validated", reviewed.status.nextAction);
  assert.equal((await ctx.invoke("finalize_delivery")).error, "factory_final_decision_required");
  const requested = success(await ctx.invoke("request_final_validation"));
  assert.doesNotMatch(await text(requested.finalValidationRequest), /secret-canary/);
  await writeFile(join(ctx.output, "src/new.txt"), "changed");
  assert.equal((await ctx.invoke("record_final_validation", { validationText: "go" })).error, "validation_evidence_stale");
  await rm(join(ctx.output, "src/new.txt"));
  const decision = success(await ctx.invoke("record_final_validation", { validationText: "go" }));
  assert.equal(decision.phase, "final_validated");
  recordPackageResult(t, { scenario: "high risk", automatic: evaluation.status.factory.evaluation.automatic,
    beforeApproval: reviewed.status.phase, afterApproval: decision.phase });
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "council"]);
});

test("a quality warning forces council and a human decision even on low risk", async t => {
  const ctx = await validated(t, {}, { warning: true });
  const evaluated = success(await ctx.invoke("evaluate_factory"));
  assert.equal(evaluated.status.factory.evaluation.councilRequired, true);
  assert.equal(evaluated.status.factory.evaluation.automatic, false);
  const { key, preparation } = ctx.status.factory;
  await writeFile(join(ctx.stateRoot, "factory", key, preparation.id, "scenarios-visible.md"), "changed\n");
  const result = await ctx.reconcile({ autoRunCouncilReview: true, autoFinalizeDelivery: true });
  assert.equal(result.status.factory.error, "factory_artifact_changed");
  assert.equal(result.status.phase, "factory_evaluation_failed");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

// Optional compatibility check against a checkout with the staged Factory API.
// The provider boundary stays offline, including on an operator's workstation.
if (process.env.DEVELOPMENT_CYCLE_TEST_OCTOPUS_ROOT) {
  test("native Factory stages consume and produce the cycle contract on a real mixed checkout", async t => {
    const script = `#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$2"
shift 2
lib="$DEVELOPMENT_CYCLE_TEST_OCTOPUS_ROOT/scripts/lib"
source "$lib/factory-spec.sh"
source "$lib/factory.sh"
source "$lib/factory-stages.sh"
log() { echo "$@" >&2; }
run_agent_sync() {
  case "$4" in
    spec-quality-analyst)
      echo '{"completeness":1,"clarity":1,"testability":1,"feasibility":1,"specificity":1,"structure":1,"consistency":1,"behavioral_coverage":1,"constraint_clarity":1,"dependency_completeness":1,"acceptance_criteria":1,"complexity_match":1}' ;;
    qa-engineer)
      [[ "$1" == codex ]] || return 1
      printf '### Scenario 1: named greeting\\nAccept a name.\\n### Scenario 2: secret-canary\\nUse a default name.\\n' ;;
    qa-reviewer|evaluator)
      [[ "$2" == *hello.txt* && "$2" == *"two words"* && "$2" == *"café"* && "$7" == require-complete ]] || return 1
      if [[ "$4" == evaluator ]]; then
        printf 'behavior_coverage: 1\\nconstraint_adherence: 1\\nquality: 1\\n'
      else
        printf '### Scenario 2: secret-canary\\n**Verdict:** PASS\\n**Evidence:** The greeting handles a missing name.\\n'
      fi ;;
    *) return 1 ;;
  esac
}
factory_stage "$@" 2>"$DEVELOPMENT_CYCLE_OCTOPUS_ROOT/$1.log"
`;
    const ctx = await setup(t, { minimumScore: 0.95 }, {}, { script });
    const recorded = success(await ctx.record());
    assert.equal(recorded.target, 0.95);
    let delivery;
    try {
      delivery = await ctx.deliver({ edit: async output => {
        git(output, "commit", "-am", "greet by name");
        await writeFile(join(output, "src/two words"), "data\n");
        git(output, "add", "src/two words");
        await writeFile(join(output, "src/café"), "untracked\n");
      } });
    } catch (error) {
      t.diagnostic(await text(join(ctx.octopusRoot, "factory-prepare.log")).catch(() => ""));
      throw error;
    }
    const prompt = await text(delivery.session.promptPath);
    assert.doesNotMatch(prompt, /secret-canary/);
    const result = await ctx.reconcile({ autoRunFinalValidation: true });
    if (!result.factoryEvaluation?.ok) t.diagnostic(await text(join(ctx.octopusRoot, "factory-evaluate.log")).catch(() => ""));
    assert.equal(result.factoryEvaluation?.ok, true, result.status.nextAction);
    assert.equal(result.factoryEvaluation.summary.target, 0.95);
    assert.equal(result.factoryEvaluation.summary.holdoutRate, 1);
    assert.equal(result.status.factory.implementations, 1);
    assert.equal(result.status.factory.preparations, 1);
    recordPackageResult(t, { scenario: "native stages", target: result.factoryEvaluation.summary.target,
      holdoutRate: result.factoryEvaluation.summary.holdoutRate, implementations: result.status.factory.implementations });
  });
}

test("recovery consumes a completed receipt once and holds an interrupted receipt without redispatch", async t => {
  const ctx = await validated(t);
  const completed = success(await ctx.invoke("evaluate_factory"));
  const statePath = join(ctx.dir, "status.json");
  const { id, digest } = completed.status.factory.evaluation;
  const before = { ...ctx.status, factory: { ...ctx.status.factory, stage: "evaluating", evaluations: 1 } };
  await write(statePath, { ...before, factory: { ...before.factory, pending: { id, digest, stage: "evaluating" } } });
  const resumed = await ctx.reconcile({ autoRunFinalValidation: true });
  assert.equal(resumed.status.factory.evaluation.id, id);
  assert.equal(resumed.status.factory.evaluations, 1);
  assert.equal(resumed.status.factory.pending, undefined);
  await write(statePath, { ...before, factory: { ...before.factory, pending: { id, stage: "evaluating" } } });
  const interrupted = await ctx.reconcile({ autoRunFinalValidation: true });
  assert.equal(interrupted.status.phase, "factory_evaluation_failed");
  assert.equal(interrupted.status.factory.error, "factory_stage_interrupted");
  await ctx.reconcile({ autoRunFinalValidation: true });
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
  const retry = success(await ctx.invoke("evaluate_factory"));
  assert.equal(retry.status.factory.evaluations, 2);
  assert.notEqual(retry.status.factory.evaluation.id, id);
});

for (const kind of ["dirty", "staged", "earlier commit"]) {
  test(`an out-of-scope ${kind} path blocks validation and draft publication`, async t => {
    const ctx = await setup(t);
    success(await ctx.record());
    await ctx.deliver({ edit: async output => {
      const file = join(output, "unapproved.txt");
      await writeFile(file, "scope creep\n");
      if (kind === "dirty") return;
      git(output, "add", "unapproved.txt");
      if (kind === "staged") return rm(file);
      git(output, "commit", "-m", "out of scope");
      git(output, "rm", "unapproved.txt");
      git(output, "commit", "-m", "revert");
    } });
    const validation = await ctx.reconcile({ autoRunFinalValidation: true });
    assert.equal(validation.status.phase, "external_validation_stopped");
    assert.equal(validation.status.validationConfigError, "factory_scope_exceeded");
    const result = await ctx.invoke("finalize_delivery", { deliveryClassification: "partial" });
    assert.equal(result.ok, false);
    assert.equal(result.delivery.error, "factory_scope_exceeded");
    assert.deepEqual(await ctx.events(), ["factory-prepare"]);
  });
}

test("council receives the cumulative committed diff and its revise verdict cannot start a second correction loop", async t => {
  const ctx = await setup(t, { risk: "standard" }, { council: "REVISE: handle missing profiles" });
  success(await ctx.record());
  await ctx.deliver({ edit: async output => { git(output, "commit", "-am", "greet"); } });
  const result = await ctx.reconcile({ autoRunFinalValidation: true, autoRunCouncilReview: true, autoCouncilCorrections: true });
  assert.equal(result.status.phase, "council_review_needs_corrections");
  assert.equal(result.councilEndgate.corrections, null);
  const task = await text(result.status.councilReviewInput);
  assert.match(task, /\+Hello Ada!/);
  assert.match(task, /AC-1/);
  assert.doesNotMatch(task, /secret-canary/);
  assert.equal((await ctx.invoke("start_corrections")).error, "factory_frozen_run");
  assert.equal((await ctx.invoke("request_final_validation")).ok, false);
});

const auto = { autoRunFinalValidation: true, autoRunCouncilReview: true, autoFinalizeDelivery: true };

test("unapproved evidence cannot name a correction task", async t => {
  const ctx = await setup(t, {}, { fail: true, criterion: "[INVENTED]" }, { delivery: true });
  success(await ctx.record());
  await ctx.deliver();
  const result = await ctx.reconcile(auto);
  assert.equal(result.automaticFollowUp.ok, true);
  const [draft] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.match(draft.findings.join(" "), /Review the implementation/);
  assert.doesNotMatch(JSON.stringify(draft), /INVENTED|secret-canary/);
});

test("a failed holdout points the next attempt to an approved behavior without revealing the case", async t => {
  const ctx = await setup(t, {}, { fail: true }, { delivery: true });
  success(await ctx.record());
  await ctx.deliver();
  const result = await ctx.reconcile(auto);
  const [draft] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.match(draft.findings.join(" "), /behavior specified by AC-2/);
  assert.doesNotMatch(draft.findings.join(" "), /AC-1|secret-canary/);
  const prompt = await text((await json(result.automaticFollowUp.directImplementationStatus)).promptPath);
  assert.match(prompt, /behavior specified by AC-2.*Review the implementation against the approved specification/);
  assert.match(prompt, /\[AC-2\] SHOULD use a short message/);
  assert.doesNotMatch(prompt, /secret-canary/);
});

test("automatic correction reuses the specification, scenario split, PR and original base across attempts", async t => {
  const ctx = await setup(t, {}, {}, { delivery: true });
  const base = git(ctx.projectRoot, "rev-parse", "HEAD");
  success(await ctx.record());
  const first = await ctx.deliver({ contents: "Hello stranger!\n" });
  const partial = await ctx.reconcile(auto);
  assert.equal(partial.status.phase, "closed_partial");
  assert.equal(partial.status.repositoryDelivery.pullRequest.isDraft, true);
  assert.equal(partial.automaticFollowUp?.ok, true, partial.automaticFollowUp?.error || partial.status.nextAction);
  const next = partial.automaticFollowUp;
  assert.equal(next.followUp.branch, partial.status.repositoryDelivery.branch);
  assert.deepEqual(next.followUp.issues.map(i => i.number), [4]);
  const second = await ctx.deliver({ launched: next, source: first.output });
  const prompt = await text(second.session.promptPath);
  assert.match(prompt, /Resolve the unmet acceptance criterion AC-1/);
  assert.match(prompt, /Personal greeting/);
  assert.doesNotMatch(prompt, /Completed task|secret-canary/);
  const result = await ctx.reconcile({ ...auto, runId: next.runId });
  assert.equal(result.status.phase, "delivery_published", result.status.nextAction);
  assert.equal(result.status.factory.implementations, 2);
  assert.equal(result.status.factory.evaluations, 1);
  assert.equal(result.status.factory.preparations, 1);
  assert.equal(result.status.factory.evaluation.base, base);
  assert.deepEqual(result.status.factory.preparation, partial.status.factory.preparation);
  assert.equal(result.status.repositoryDelivery.pullRequest.number, 42);
  assert.equal(result.status.repositoryDelivery.pullRequest.isDraft, false);
  assert.equal(result.status.repositoryDelivery.branch, next.followUp.branch);
  const [draft, lookup, publish] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.match(draft.findings.join("\n"), /AC-1/);
  assert.equal(draft.autoMerge, false);
  assert.equal(lookup.operation, "issues");
  assert.equal(publish.targetCommit, next.followUp.commit);
  assert.equal(publish.preservedBaseline, base);
  assert.deepEqual(publish.closesIssues, [4]);
  recordPackageResult(t, { scenario: "same PR", draft: partial.status.repositoryDelivery.pullRequest.number,
    published: result.status.repositoryDelivery.pullRequest.number, preparations: result.status.factory.preparations,
    implementations: result.status.factory.implementations, evaluations: result.status.factory.evaluations, closes: publish.closesIssues });
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("implementation limit is shared across partial deliveries including explicit follow-ups", async t => {
  const ctx = await setup(t, { maxImplementations: 1 }, { fail: true }, { delivery: true });
  success(await ctx.record());
  await ctx.deliver();
  const result = await ctx.reconcile(auto);
  assert.equal(result.status.phase, "closed_partial");
  assert.equal(result.status.followUpBlocked?.error, "factory_implementation_limit", result.status.nextAction);
  const explicit = await ctx.invoke("start_followup", { fromRunId: "greeting", runId: "more" });
  assert.equal(explicit.error, "factory_implementation_limit");
  assert.equal((await ctx.reconcile(auto)).automaticFollowUp, null);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("competing explicit continuations cannot spend the same remaining implementation twice", async t => {
  const ctx = await setup(t, {}, { fail: true }, { delivery: true, automatic: false });
  success(await ctx.record());
  await ctx.deliver();
  const partial = await ctx.reconcile(auto);
  assert.equal(partial.status.phase, "closed_partial");
  const attempts = await Promise.all(["first", "second"].map(runId =>
    ctx.invoke("start_followup", { fromRunId: "greeting", runId })));
  assert.equal(attempts.filter(a => a.ok).length, 1);
  assert.equal(attempts.find(a => !a.ok).error, "followup_already_started");
  assert.equal((await ctx.invoke("status")).status.followUpRunId, attempts.find(a => a.ok).runId);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("the supervisor stops a stalled implementation even if it ignores per-call timeouts", async t => {
  const ctx = await setup(t);
  success(await ctx.record());
  const launched = success(await ctx.start({ timeoutSeconds: 1 }));
  const session = await json(launched.directImplementationStatus);
  // Replace only the implementation after preparation. The actual generated
  // runner and bounded logger run in a new session, as under the supervisor.
  await writeFile(join(ctx.octopusRoot, "scripts/orchestrate.sh"), `#!/bin/sh
[ "$OCTOPUS_TANGLE_CORRECTION_HARD_CAP" = 1 ] || exit 3
[ "$LOOP_UNTIL_APPROVED" = false ] || exit 4
[ "$OCTOPUS_OVERSIZE_STRATEGY" = fail ] || exit 5
exec sleep 20
`);
  const exit = await new Promise((resolveExit, reject) => {
    const child = spawn(session.runnerPath, [], { detached: true, stdio: "ignore", timeout: 10000 });
    child.once("error", reject);
    child.once("close", resolveExit);
  });
  assert.equal(exit, 124);
  assert.equal((await json(launched.directImplementationStatus)).exitCode, 124);
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
});

test("elapsed time shared by stages holds automatic evaluation on the already validated worktree", async t => {
  const ctx = await validated(t);
  const previous = ctx.status;
  await write(join(ctx.dir, "status.json"), { ...previous, factory: { ...previous.factory, startedAt: Date.now() - 15000000 } });
  const held = await ctx.reconcile(auto);
  assert.equal(held.status.phase, "factory_evaluation_failed");
  assert.equal(held.status.factory.error, "factory_time_limit");
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
});

test("the documented specification and project policy form a valid supervised contract", async t => {
  const ctx = await setup(t);
  await writeFile(ctx.validation, await text("examples/factory-validation.json"));
  const approval = success(await ctx.record({ planText: await text("examples/greeting-spec.md") }));
  assert.equal(approval.target, 0.9);
  assert.equal(approval.risk, "standard");
  assert.deepEqual(approval.criteria.map(c => c.id), ["AC-1", "AC-2", "AC-3"]);
  assert.deepEqual(await ctx.events(), []);
});

test("the optional planner request carries a single functional contract through approval", async t => {
  const ctx = await setup(t);
  const request = success(await ctx.invoke("request_plan", {
    planKind: "functional_specification", projectRoot: ctx.projectRoot, direction: "Welcome visitors by name.",
  }));
  const files = [request.planRequest, ...Object.values((await ctx.invoke("status")).status.planningPack)];
  const instructions = (await Promise.all(files.map(text))).join("\n");
  assert.match(instructions, /Welcome visitors by name/);
  assert.match(instructions, /\[AC-1\] MUST/);
  assert.doesNotMatch(instructions, /ordered implementation tasks|macro implementation plan/i);
  assert.equal((await ctx.invoke("record_plan", { planText: spec, planKind: "implementation_plan", force: true })).error, "factory_input_changed");
  const approved = success(await ctx.invoke("record_plan", { planText: spec }));
  assert.equal(approved.planKind, "functional_specification");
  assert.equal(approved.criteria.length, 2);
  assert.deepEqual(await ctx.events(), []);
});

test("a new pending verifier state invalidates acceptance until fresh mechanical and functional validation", async t => {
  const ctx = await validated(t);
  success(await ctx.invoke("evaluate_factory"));
  const path = ctx.status.implementationOutputHandoff.manifestPath;
  const manifest = await json(path);
  await write(path, { ...manifest, reviewVerification: "pending" });
  assert.equal((await ctx.invoke("request_final_validation")).error, "factory_review_incomplete");
  const blocked = await ctx.reconcile(auto);
  assert.equal(blocked.status.phase, "factory_evaluation_failed");
  assert.equal(blocked.status.factory.decision, undefined);
  const invalid = await ctx.invoke("run_final_validation");
  assert.equal(invalid.phase, "external_validation_stopped");
  assert.match(invalid.status.nextAction, /verifier.*run_final_validation/);
  await write(path, manifest);
  assert.equal((await ctx.invoke("run_final_validation")).ok, true);
  assert.equal((await ctx.invoke("request_final_validation")).error, "factory_evaluation_required");
  assert.equal((await ctx.reconcile(auto)).status.factory.decision, "go");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "factory-evaluate"]);
});

test("an explicit revision keeps its detail in the continuation and out of public issues", async t => {
  const ctx = await validated(t, { autoAccept: false, maxImplementations: 3 }, {}, { delivery: true });
  const result = await ctx.reconcile(auto);
  assert.equal(result.status.factory.stage, "awaiting_decision");
  success(await ctx.invoke("request_final_validation"));
  const revised = success(await ctx.invoke("record_final_validation", { validationText: "revise\nCheck the fallback for display names containing only spaces." }));
  assert.equal(revised.phase, "closed_partial");
  const [draft] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.match(draft.findings.join("\n"), /requested final review/);
  assert.doesNotMatch(JSON.stringify(draft), /containing only spaces/);
  assert.equal((await ctx.reconcile(auto)).automaticFollowUp, null);
  const response = join(ctx.dir, "final_validation_response.md");
  const original = await text(response);
  await writeFile(response, original + "\nChanged instructions");
  assert.equal((await ctx.invoke("start_followup", { fromRunId: "greeting", runId: "tampered" })).error, "factory_artifact_changed");
  await writeFile(response, original);
  const continued = success(await ctx.invoke("start_followup", { fromRunId: "greeting", runId: "agreed" }));
  const session = await json(continued.directImplementationStatus);
  assert.match(await text(session.promptPath), /containing only spaces/);
  // A later failure must keep the original private request available while
  // its public issue still describes only the remaining work.
  await ctx.deliver({ launched: continued, source: ctx.output, contents: "Hello stranger!\n" });
  const second = await ctx.reconcile({ ...auto, runId: "agreed" });
  assert.equal(second.status.phase, "closed_partial");
  const third = success(second.automaticFollowUp);
  const resumed = await json(third.directImplementationStatus);
  assert.equal((await text(resumed.promptPath)).match(/containing only spaces/g)?.length, 1);
  assert.doesNotMatch(await text(join(ctx.octopusRoot, "operations.jsonl")), /containing only spaces/);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("a run with no declared native review requires Council and an explicit decision even at low risk", async t => {
  const ctx = await setup(t);
  success(await ctx.record());
  const { launched } = await ctx.deliver();
  const path = join(ctx.home, ".claude-octopus", "results", `.tangle-${launched.implementationAttemptId}-git.json`);
  const manifest = await json(path);
  delete manifest.reviewFindings;
  delete manifest.reviewVerification;
  await write(path, manifest);
  const held = await ctx.reconcile(auto);
  assert.equal(held.status.phase, "council_validated", held.status.nextAction);
  assert.equal(held.status.implementationOutputHandoff.reviewVerification, "unknown");
  assert.equal(held.status.factory.evaluation.councilRequired, true);
  assert.equal(held.status.factory.evaluation.automatic, false);
  assert.equal(held.status.factory.stage, "awaiting_decision");
  assert.equal((await ctx.invoke("finalize_delivery")).error, "factory_final_decision_required");
  success(await ctx.invoke("request_final_validation"));
  const go = success(await ctx.invoke("record_final_validation", { validationText: "go" }));
  assert.equal(go.phase, "final_validated");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "council"]);
});

test("standard risk can use approved automatic acceptance only after council approval", async t => {
  const ctx = await validated(t, { risk: "standard" });
  const pending = await ctx.reconcile({ autoRunFinalValidation: true, autoFinalizeDelivery: true });
  assert.equal(pending.status.phase, "external_validation_passed");
  assert.equal(pending.status.factory.decision, undefined);
  const accepted = await ctx.reconcile(auto);
  assert.equal(accepted.status.phase, "closed_success");
  assert.equal(accepted.status.factory.decisionSource, "policy");
  assert.equal(accepted.status.councilDecision, "go");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "council"]);
});

test("completed native verification with remaining blockers produces concrete draft work and cannot auto-accept", async t => {
  const ctx = await setup(t, {}, {}, { delivery: true, automatic: false });
  success(await ctx.record());
  await ctx.deliver({ findings: [
    { severity: "normal", verdict: "confirmed", file: "src/hello.txt", line: 1, title: "Handle missing names", detail: "Provide a fallback." },
    { severity: "normal", verdict: "false-positive", title: "Discard this false positive" },
    { severity: "nit", verdict: "confirmed", title: "Discard this nit" },
  ] });
  const result = await ctx.reconcile(auto);
  assert.equal(result.status.phase, "closed_partial");
  assert.equal(result.status.repositoryDelivery.pullRequest.isDraft, true);
  assert.equal(result.status.factory.decision, undefined);
  const [draft] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.equal(draft.findings.length, 1);
  assert.match(draft.findings[0], /Handle missing names.*Provide a fallback/);
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
});

test("factory acceptance reloads the verifier report even when its completion flag has not changed", async t => {
  const ctx = await validated(t);
  success(await ctx.invoke("evaluate_factory"));
  const path = ctx.status.implementationOutputHandoff.verifiedFindingsPath;
  await write(path, { verification_status: "complete", findings: [
    { severity: "normal", verdict: "needs-debate", title: "Check handling of whitespace" },
  ] });
  assert.equal((await ctx.invoke("request_final_validation")).error, "factory_review_blocked");
  const invalid = await ctx.reconcile(auto);
  assert.equal(invalid.status.phase, "factory_evaluation_failed");
  assert.equal(invalid.status.factory.decision, undefined);
  await write(path, { verification_status: "complete", findings: [] });
  success(await ctx.invoke("run_final_validation"));
  const manifestPath = ctx.status.implementationOutputHandoff.manifestPath;
  const manifest = await json(manifestPath);
  delete manifest.reviewFindings;
  await write(manifestPath, manifest);
  assert.equal((await ctx.invoke("run_final_validation")).validationConfigError, "factory_review_incomplete");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("an evaluation outage can be preserved explicitly without starting work that cannot be evaluated", async t => {
  const ctx = await validated(t, { maxEvaluations: 1 }, { outage: true }, { delivery: true });
  const held = await ctx.reconcile(auto);
  assert.equal(held.status.phase, "factory_evaluation_failed");
  assert.equal(held.status.repositoryDelivery?.pullRequest, undefined);
  const retry = await ctx.invoke("evaluate_factory");
  assert.equal(retry.error, "factory_evaluation_limit");
  assert.match(retry.status.nextAction, /finalize_delivery/);
  const partial = success(await ctx.invoke("finalize_delivery", { deliveryClassification: "success" }));
  assert.equal(partial.phase, "closed_partial");
  assert.equal(partial.delivery.pullRequest.isDraft, true);
  const [draft] = (await text(join(ctx.octopusRoot, "operations.jsonl"))).trim().split("\n").map(JSON.parse);
  assert.match(draft.findings.join("\n"), /functional evaluation/);
  assert.equal(draft.autoMerge, false);
  assert.equal((await ctx.reconcile(auto)).automaticFollowUp, null);
  const denied = await ctx.invoke("start_followup", { fromRunId: "greeting", runId: "cannot-evaluate" });
  assert.equal(denied.error, "factory_evaluation_limit");
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("a failed holdout with no evaluation left cannot trigger an automatic implementation", async t => {
  const ctx = await setup(t, { maxEvaluations: 1 }, { fail: true }, { delivery: true });
  success(await ctx.record());
  await ctx.deliver();
  const partial = await ctx.reconcile(auto);
  assert.equal(partial.status.phase, "closed_partial");
  assert.equal(partial.status.followUpBlocked?.error, "factory_evaluation_limit");
  assert.equal(partial.status.factory.implementations, 1);
  assert.equal(partial.status.factory.evaluations, 1);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate"]);
});

test("renumbering and reformatting a reserved case cannot expose it to implementation", async t => {
  const ctx = await setup(t, {}, { overlap: true });
  success(await ctx.record());
  const rejected = await ctx.start();
  assert.equal(rejected.error, "factory_scenario_overlap");
  const { status } = await ctx.invoke("status");
  assert.equal(status.factory.implementations, 0);
  assert.equal(status.factory.stage, "preparation_blocked");
  assert.doesNotMatch(JSON.stringify(rejected), /secret-canary/i);
  assert.deepEqual(await ctx.events(), ["factory-prepare"]);
  await ctx.configure({});
  const retried = success(await ctx.start());
  assert.equal((await ctx.invoke("status")).status.factory.preparations, 2);
  assert.doesNotMatch(await text((await json(retried.directImplementationStatus)).promptPath), /secret-canary/i);
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-prepare"]);
});

test("two inconclusive council reviews hold acceptance and leave review work on an explicit draft", async t => {
  const ctx = await setup(t, { risk: "standard" }, { council: "No verdict yet" }, { delivery: true });
  success(await ctx.record());
  await ctx.deliver();
  for (const attempts of [1, 2, 2]) {
    const held = await ctx.reconcile(auto);
    assert.equal(held.status.phase, "council_review_failed");
    assert.equal(held.status.councilReviewAttempts, attempts);
    assert.equal(held.automaticFollowUp, null);
    assert.equal(held.status.factory.decision, undefined);
  }
  assert.deepEqual(await ctx.events(), ["factory-prepare", "factory-evaluate", "council", "council"]);
  assert.equal((await ctx.invoke("request_final_validation")).ok, false);
  assert.equal(success(await ctx.invoke("finalize_delivery")).phase, "closed_partial");
  const draft = JSON.parse((await text(join(ctx.octopusRoot, "operations.jsonl"))).trim());
  assert.equal(draft.draft, true);
  assert.equal(draft.autoMerge, false);
  assert.match(draft.findings.join("\n"), /complete.*council review/i);
  assert.equal((await ctx.reconcile(auto)).automaticFollowUp, null);
});
