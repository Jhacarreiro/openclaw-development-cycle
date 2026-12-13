import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { sha256, verifyEvaluation, verifyPreparation, type Criterion, type FactoryPolicy, type FactoryPreparation } from "../core/functional-specification.js";
import { validationRuleMatches, type ValidationConfig } from "../core/validation-config.js";
import { validationEvidenceMatches } from "../runtime/validation-evidence.js";
import { execFileAsync } from "./exec.js";
import type { createOctopusOutput } from "./octopus-output.js";

export interface FactoryCheckoutDeps {
  resolveOctopusAttemptOutput: ReturnType<typeof createOctopusOutput>["resolveOctopusAttemptOutput"];
  implementationConfig: { octopusRoot: string };
}

export interface FactoryContract {
  specHash: string;
  sourceRoot: string;
  base: string;
  target: number;
  policy: FactoryPolicy;
  criteria: Criterion[];
  validation: ValidationConfig;
}

export interface FactoryState {
  key: string;
  contractHash: string;
  stage: "approved" | "preparing" | "prepared" | "preparation_blocked" | "implementing" | "validated" | "validation_blocked"
    | "evaluating" | "evaluation_blocked" | "evaluated" | "revision_required" | "awaiting_decision" | "decided";
  startedAt?: number;
  implementations: number;
  preparations: number;
  evaluations: number;
  pending?: { stage: "preparing" | "evaluating"; id: string; digest?: string };
  preparation?: { id: string; digest: string };
  evaluation?: {
    id: string;
    digest: string;
    attemptId: string;
    base: string;
    validatedAt: string;
    councilRequired: boolean;
    automatic: boolean;
    summary: ReturnType<typeof verifyEvaluation>;
  };
  decision?: "go" | "revise" | "stop";
  decisionSource?: "policy" | "evaluation" | "external";
  revisionHash?: string;
  error?: string;
}

export function evidenceRoot(cycleRoot: string, state: FactoryState, id?: string) {
  const keys = [state.key, ...(id === undefined ? [] : [id])];
  if (!keys.every(k => typeof k === "string" && /^[0-9a-f-]{36}$/.test(k))) throw new Error("factory_invalid_artifact_id");
  return join(cycleRoot, "factory", ...keys);
}

export async function readEvidence(path: string, expected?: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 2 * 1024 * 1024) throw new Error("factory_artifact_invalid");
    const bytes = await file.readFile();
    if (bytes.length !== info.size || (expected && sha256(bytes) !== expected)) throw new Error("factory_artifact_changed");
    return new TextDecoder("utf8", { fatal: true }).decode(bytes);
  } finally { await file.close(); }
}

export async function readContract(root: string, state: FactoryState): Promise<FactoryContract> {
  const dir = evidenceRoot(root, state);
  if (!state.contractHash) throw new Error("factory_contract_required");
  const contract = JSON.parse(await readEvidence(join(dir, "contract.json"), state.contractHash));
  await readEvidence(join(dir, "spec.md"), contract.specHash);
  return contract;
}

export async function readPreparation(root: string, state: FactoryState, contract: FactoryContract) {
  if (!state.preparation?.digest) throw new Error("factory_preparation_required");
  const dir = evidenceRoot(root, state, state.preparation.id);
  const record: FactoryPreparation = JSON.parse(await readEvidence(join(dir, "preparation.json"), state.preparation.digest));
  verifyPreparation(record, contract.specHash, contract.target, contract.policy.holdoutRatio);
  const inputs = new Map<string, string>();
  for (const name of ["spec.md", "nqs-scores.json", "scenarios-all.md", "scenarios-visible.md", "scenarios-holdout.md"]) {
    if (!/^[a-f0-9]{64}$/.test(record.hashes[name])) throw new Error("factory_missing_digest");
    inputs.set(name, await readEvidence(join(dir, name), record.hashes[name]));
  }
  const nqs = JSON.parse(inputs.get("nqs-scores.json")!);
  if (!Number.isInteger(nqs.composite) || nqs.composite < 75 || nqs.composite > 100 ||
      (nqs.composite >= 85 ? "PASS" : "WARN") !== record.quality || nqs.verdict !== record.quality) throw new Error("factory_quality_invalid");
  for (const [name, ids] of [["visible", record.visibleIds], ["holdout", record.holdoutIds]] as const) {
    const actual = [...inputs.get(`scenarios-${name}.md`)!.matchAll(/^### Scenario (\d+):/gm)].map(m => m[1]);
    if (actual.join(",") !== ids.join(",")) throw new Error("factory_scenario_mismatch");
  }
  const all = [...inputs.get("scenarios-all.md")!.matchAll(/^### Scenario (\d+):/gm)].map(m => m[1]);
  if (all.sort().join(",") !== [...record.visibleIds, ...record.holdoutIds].sort().join(",")) {
    throw new Error("factory_scenario_mismatch");
  }
  // Different providers can return a copy of a held-out test under a
  // different number. A matching ID inventory alone cannot detect this.
  const scenarioKeys = (name: string) => inputs.get(`scenarios-${name}.md`)!
    .split(/^### Scenario \d+:/gm).slice(1).map(block => block.split(/\r?\n/).filter(line =>
      line.trim() !== "## Additional Scenarios (Cross-Provider)" && !/^\s*<\/?external-cli-output(?:\s[^>]*)?>\s*$/.test(line))
      .join(" ").trim().toLowerCase().replace(/\s+/g, " "));
  const visible = new Set(scenarioKeys("visible"));
  if (scenarioKeys("holdout").some(key => visible.has(key))) throw new Error("factory_scenario_overlap");
  return { dir, record, visible: inputs.get("scenarios-visible.md")! };
}

async function git(root: string, ...args: string[]) {
  return String((await execFileAsync("git", args, { cwd: root, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout);
}

export async function sourceHead(root: string) {
  if (await realpath(root) !== await realpath((await git(root, "rev-parse", "--show-toplevel")).trim())) {
    throw new Error("factory_source_not_root");
  }
  if ((await git(root, "status", "--porcelain", "--untracked-files=all")).trim()) throw new Error("factory_source_dirty");
  return (await git(root, "rev-parse", "HEAD")).trim();
}

// Follow-ups start at the preserved PR head. Scope and quality still cover
// the whole delivery from the originally approved baseline.
export async function inspectFactoryCheckout(status: any, contract: FactoryContract, root: string,
  deps: FactoryCheckoutDeps, partial = false) {
  const handoff = await deps.resolveOctopusAttemptOutput(status.projectRoot, status.implementationAttemptId);
  const recorded = status.implementationOutputHandoff;
  const source = status.followUp?.commit || contract.base;
  const expectedBranch = `octopus/run/${status.implementationAttemptId}/integration`;
  if (!status.implementationAttemptId || status.implementationAdapter !== "octopus" ||
      !recorded?.ok || recorded.attemptId !== status.implementationAttemptId ||
      !handoff?.ok || handoff.attemptId !== status.implementationAttemptId || handoff.sourceCommit !== source ||
      handoff.sourceRepository !== status.projectRoot || handoff.outputPath !== status.outputPath ||
      handoff.runBranch !== expectedBranch || recorded.sourceCommit !== source || recorded.outputPath !== handoff.outputPath ||
      await realpath(root) !== status.outputPath || (await git(root, "branch", "--show-current")).trim() !== expectedBranch) {
    throw new Error("factory_output_identity_mismatch");
  }
  // A completed verifier may have returned actionable findings. Re-read the
  // report both before validation and when consuming an earlier approval.
  if (handoff.reviewVerification === "incomplete" && !(partial && status.outputRecovery?.reviewVerification === "incomplete")) {
    throw new Error("factory_review_incomplete");
  }
  if (!partial && (handoff.reviewVerification !== recorded.reviewVerification ||
      handoff.verifiedFindingsPath !== recorded.verifiedFindingsPath)) throw new Error("factory_review_changed");
  if (!partial && (handoff.verifiedTasks?.length || recorded.verifiedTasks?.length)) throw new Error("factory_review_blocked");
  const common = async (path: string) => realpath((await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim());
  if (await common(contract.sourceRoot) !== await common(root)) throw new Error("factory_output_repository_mismatch");
  await git(root, "merge-base", "--is-ancestor", contract.base, source);
  await git(root, "merge-base", "--is-ancestor", source, "HEAD");
  // Use the same on-disk identity as the evaluator, including files that Git normalizes.
  const head = (await git(root, "rev-parse", "HEAD")).trim();
  const helper = join(deps.implementationConfig.octopusRoot, "scripts/lib/factory-stage.py");
  const { stdout } = await execFileAsync("python3", ["-I", helper, "inspect", contract.base, head], { cwd: root, timeout: 30000 });
  const { root: inspectedRoot, base, head: inspectedHead, fingerprint, changedFiles } = JSON.parse(stdout);
  if (inspectedRoot !== status.outputPath || base !== contract.base || inspectedHead !== head ||
      !/^[0-9a-f]{64}$/.test(fingerprint) || !Array.isArray(changedFiles)) throw new Error("factory_output_identity_mismatch");
  if (!changedFiles.length) throw new Error("factory_no_changes");
  // A net diff can hide a staged change or a path later deleted on the branch.
  // Include both sides of renames and all parent histories when checking scope.
  const touched = new Set([
    ...changedFiles,
    ...(await git(root, "diff", "--cached", "--no-renames", "--name-only", "-z", "--")).split("\0"),
    ...(await git(root, "log", "--root", "-m", "--full-history", "--no-renames", "--format=", "--name-only",
      "-z", `${contract.base}..HEAD`)).split("\0"),
  ].filter(Boolean));
  if ([...touched].some(path => !validationRuleMatches(path, contract.policy.allowedPaths)
    || validationRuleMatches(path, [...contract.validation.forbiddenPaths, ...contract.validation.protectedDirty]))) {
    throw new Error("factory_scope_exceeded");
  }
  return { root: inspectedRoot, base, head, fingerprint, changedFiles };
}

export function remainingTime(state: FactoryState, contract: FactoryContract) {
  const remaining = Number(state.startedAt) + contract.policy.maxElapsedSeconds * 1000 - Date.now();
  if (!Number.isFinite(remaining) || remaining < 1000) throw new Error("factory_time_limit");
  return remaining;
}

export async function verifiedFactoryResult(cycleRoot: string, status: any, root: string, deps: FactoryCheckoutDeps) {
  const state: FactoryState = status.factory;
  const evaluation = state.evaluation;
  if (!evaluation?.digest || evaluation.attemptId !== status.implementationAttemptId ||
    evaluation.validatedAt !== status.validationEvidence?.generatedAt) throw new Error("factory_evaluation_required");
  const contract = await readContract(cycleRoot, state);
  if (evaluation.base !== contract.base) throw new Error("factory_input_changed");
  await readEvidence(status.plan, status.followUp?.planHash || contract.specHash);
  const evidence = status.validationEvidence;
  if (status.externalValidationDecision !== "go" || evidence?.contractHash !== state.contractHash ||
      contract.criteria.some(c => c.priority === "MUST" && !evidence?.criterionEvidence?.some((result: any) => result.id === c.id && result.passed === true))) {
    throw new Error("factory_mandatory_checks_incomplete");
  }
  const prepared = await readPreparation(cycleRoot, state, contract);
  const snapshot = await inspectFactoryCheckout(status, contract, root, deps);
  if (!validationEvidenceMatches(status.validationEvidence, status.implementationAttemptId, snapshot.root, snapshot)) throw new Error("validation_evidence_stale");
  const path = join(evidenceRoot(cycleRoot, state, evaluation.id), "evaluation.json");
  const record = JSON.parse(await readEvidence(path, evaluation.digest));
  const summary = verifyEvaluation(record, prepared.record, state.preparation!.digest, snapshot, contract.criteria);
  if (!summary.passed) throw new Error("factory_acceptance_failed");
  if (JSON.stringify(summary) !== JSON.stringify(evaluation.summary)) throw new Error("factory_evaluation_changed");
  const policy = factoryReviewPolicy(contract.policy, prepared.record, status);
  if (evaluation.councilRequired !== policy.councilRequired || evaluation.automatic !== policy.automatic) throw new Error("factory_policy_changed");
  return { contract, summary, ...policy };
}

export function factoryReviewPolicy(policy: FactoryPolicy, prepared: FactoryPreparation, status: any) {
  const handoff = status.implementationOutputHandoff;
  const cleanReview = prepared.quality === "PASS" && handoff.reviewVerification === "complete"
    && Boolean(handoff.verifiedFindingsPath) && handoff.verifiedTasks?.length === 0;
  return {
    councilRequired: !(cleanReview && policy.risk === "low" && policy.skipLowRiskCouncil),
    automatic: policy.autoAccept && policy.risk !== "high" && cleanReview,
  };
}

export function factoryError(error: unknown) {
  return error instanceof Error && /^(factory_|validation_evidence_stale)[a-zA-Z0-9_-]*$/.test(error.message)
    ? error.message : "factory_evidence_unavailable";
}
