import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEVELOPMENT_CYCLE_BIN_DIR } from "../adapters/implementation.js";
import type { DevelopmentCycleConfig } from "../config.js";
import { parseFactoryPolicy, parseFunctionalSpecification, sha256, verifyEvaluation } from "../core/functional-specification.js";
import { execSupervisedCommand } from "../runtime/processes.js";
import { validationEvidenceMatches } from "../runtime/validation-evidence.js";
import type { createCouncil } from "./council.js";
import type { createCycleStore } from "./cycle-store.js";
import type { createFinalValidation } from "./final-validation.js";
import type { createPinnedFs } from "./pinned-fs.js";
import {
  evidenceRoot, factoryError, factoryReviewPolicy, inspectFactoryCheckout, readContract, readEvidence, readPreparation,
  remainingTime, sourceHead, verifiedFactoryResult, type FactoryContract, type FactoryState, type ResolveHandoff,
} from "./factory-contract.js";

interface FactoryDeps {
  resolveOctopusAttemptOutput: ResolveHandoff;
  maybeRunCouncilEndgate: ReturnType<typeof createCouncil>["maybeRunCouncilEndgate"];
  cycleRoot: string;
  implementationConfig: DevelopmentCycleConfig["implementation"];
  cycleStatus: ReturnType<typeof createCycleStore>["cycleStatus"];
  saveJson: ReturnType<typeof createCycleStore>["saveJson"];
  pinTrustedProjectRoot: ReturnType<typeof createPinnedFs>["pinTrustedProjectRoot"];
  loadProjectValidationConfig: ReturnType<typeof createFinalValidation>["loadProjectValidationConfig"];
  inferValidationCommands: ReturnType<typeof createFinalValidation>["inferValidationCommands"];
}

export function createFactory(deps: FactoryDeps) {
  const { cycleRoot, implementationConfig, cycleStatus, saveJson, pinTrustedProjectRoot, loadProjectValidationConfig } = deps;
  const scripts = join(implementationConfig.octopusRoot, "scripts");
  const executable = join(scripts, "orchestrate.sh");

  // Only the project owner's validation configuration supplies executable checks.
  // Never read this configuration from the generated worktree.
  async function approveSpecification(project: string, projectRoot: string, projectWikiPath: string, text: string) {
    const { criteria, target } = parseFunctionalSpecification(text);
    const pinned = await pinTrustedProjectRoot(projectRoot);
    if (!pinned) throw new Error("factory_source_untrusted");
    try {
      const loaded = await loadProjectValidationConfig(project, { projectRoot, projectWikiPath }, {}, pinned);
      if (loaded.error || loaded.path === "default") throw new Error("factory_project_validation_required");
      const { factory, ...validation } = loaded.config;
      const policy = parseFactoryPolicy(factory, criteria);
      // Resolve "auto" on the approved source. Removing a test entry point
      // from the implementation cannot remove the obligation to run it.
      const base = await sourceHead(pinned.procPath);
      validation.commands = await deps.inferValidationCommands(pinned.procPath, validation);
      if (await sourceHead(pinned.procPath) !== base) throw new Error("factory_source_changed");
      const contract: FactoryContract = {
        specHash: sha256(text), sourceRoot: pinned.realPath, base,
        target: Math.max(target, policy.minimumScore), policy, criteria, validation,
      };
      const serialized = JSON.stringify(contract);
      const state: FactoryState = {
        key: randomUUID(), contractHash: sha256(serialized), stage: "approved",
        implementations: 0, evaluations: 0, preparations: 0,
      };
      const dir = evidenceRoot(cycleRoot, state);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, "spec.md"), text, { flag: "wx", mode: 0o600 });
      await writeFile(join(dir, "contract.json"), serialized, { flag: "wx", mode: 0o600 });
      return { state, contract };
    } finally { await pinned.handle.close(); }
  }

  // A checkout without the staged interface cannot dispatch any work.
  // Check before starting the clock or reserving a bounded attempt.
  async function requireStages() {
    if (!implementationConfig.octopusRoot) throw new Error("factory_stages_unavailable");
    try {
      await access(join(scripts, "lib", "factory-stages.sh"), constants.R_OK);
      await access(executable, constants.X_OK);
    } catch { throw new Error("factory_stages_unavailable"); }
  }

  async function runStage(command: "factory-prepare" | "factory-evaluate", cwd: string,
    state: FactoryState, contract: FactoryContract, out: string, args: string[]) {
    const timeout = Math.min(remainingTime(state, contract), contract.policy.stageTimeoutSeconds * 1000);
    try {
      await execSupervisedCommand(executable, ["--dir", cwd, command, "--ci", "--out", out, ...args], {
        cwd, timeout, maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env, PATH: `${DEVELOPMENT_CYCLE_BIN_DIR}:${process.env.PATH || ""}`,
          OCTOPUS_FACTORY_SATISFACTION_TARGET: String(contract.target), OCTOPUS_FACTORY_MAX_RETRIES: "0",
          OCTOPUS_CODEX_SANDBOX: implementationConfig.octopusSandbox, OCTOPUS_OVERSIZE_STRATEGY: "fail",
        },
      });
    } catch (error: any) {
      if (command === "factory-prepare" && error.code === 65) throw new Error("factory_specification_rejected");
      throw new Error(error.code === 124 || error.killed ? "factory_stage_timeout" : "factory_stage_failed");
    }
  }

  // Reserve a bounded attempt before dispatch. Record the digest only after
  // a successful exit. On restart consume the completed receipt once, or hold
  // an interrupted stage for an explicit retry. Never accept a stray file.
  async function stageReceipt(dir: string, state: FactoryState, contract: FactoryContract,
    stage: "preparing" | "evaluating", root: string, args: string[]) {
    const prepare = stage === "preparing";
    const id = state.pending?.id || randomUUID();
    const out = evidenceRoot(cycleRoot, state, id);
    const path = join(out, prepare ? "preparation.json" : "evaluation.json");
    if (state.pending) {
      if (state.pending.stage !== stage || !state.pending.digest) throw new Error("factory_stage_interrupted");
      const raw = await readEvidence(path, state.pending.digest);
      return { id, raw, digest: state.pending.digest };
    }
    if (prepare && state.preparations >= 2) throw new Error("factory_preparation_limit");
    if (!prepare && state.evaluations >= contract.policy.maxEvaluations) throw new Error("factory_evaluation_limit");
    if (!prepare) await requireStages();
    remainingTime(state, contract);
    if (prepare) state.preparations++;
    else state.evaluations++;
    state.stage = stage;
    state.pending = { stage, id };
    await cycleStatus(dir, { factory: state, nextAction: prepare
      ? "Factory is checking the specification and splitting scenarios."
      : "Factory is checking the validated checkout against the original scenarios." });
    await runStage(prepare ? "factory-prepare" : "factory-evaluate", root, state, contract, out, args);
    const raw = await readEvidence(path);
    const digest = sha256(raw);
    state.pending = { stage, id, digest };
    await cycleStatus(dir, { factory: state });
    return { id, raw, digest };
  }

  async function prepareImplementation(dir: string, status: any, plan: string, projectRoot: string, adapter: string) {
    let state: FactoryState = { ...status.factory, error: undefined };
    try {
      const contract = await readContract(cycleRoot, state);
      const { policy } = contract;
      if (adapter !== "octopus" || projectRoot !== status.projectRoot ||
          (!status.followUp && projectRoot !== contract.sourceRoot) ||
          sha256(plan) !== (status.followUp?.planHash || contract.specHash)) throw new Error("factory_input_changed");
      if (state.implementations >= policy.maxImplementations) throw new Error("factory_implementation_limit");
      if (state.evaluations >= policy.maxEvaluations) throw new Error("factory_evaluation_limit");
      if (await sourceHead(projectRoot) !== (status.followUp?.commit || contract.base)) throw new Error("factory_source_changed");
      await requireStages();
      if (!state.startedAt) state.startedAt = Date.now();
      remainingTime(state, contract);
      let preparation = state.preparation;
      if (!preparation) {
        const { id, digest } = await stageReceipt(dir, state, contract, "preparing", projectRoot, [
          "--spec", join(evidenceRoot(cycleRoot, state), "spec.md"), "--holdout-ratio", String(policy.holdoutRatio),
        ]);
        preparation = { id, digest };
      }
      // Never retain an invalid split as the approved one. Retry a failed
      // initial preparation only while no implementation has seen it.
      const { visible } = await readPreparation(cycleRoot, { ...state, preparation }, contract);
      state = { ...state, preparation, pending: undefined };
      if (Buffer.byteLength(plan + visible) > 96000) throw new Error("factory_prompt_too_large");
      if (await sourceHead(projectRoot) !== (status.followUp?.commit || contract.base)) throw new Error("factory_source_changed");
      const seconds = Math.floor(remainingTime(state, contract) / 1000);
      state = { ...state, stage: "implementing", implementations: state.implementations + 1, evaluation: undefined, decision: undefined, decisionSource: undefined, revisionHash: undefined };
      await cycleStatus(dir, { factory: state, externalValidation: null, outputPath: null, implementationOutputHandoff: null });
      const prompt = [
        "Implement the approved functional specification. Use the existing architecture and make only the changes needed for acceptance.",
        "Stop for a new decision before changing any other path or exceeding the approved constraints.",
        "Allowed paths: " + JSON.stringify(policy.allowedPaths),
        plan, "## Visible scenarios", visible,
      ].join("\n\n");
      return { ok: true as const, prompt, seconds };
    } catch (error) {
      const code = factoryError(error);
      await cycleStatus(dir, { factory: { ...state, stage: "preparation_blocked", pending: undefined, error: code },
        nextAction: `Implementation held (${code}). Restore the approved inputs or record a new specification in a new run.` });
      return { ok: false as const, error: code };
    }
  }

  async function evaluateFactory(dir: string, status: any) {
    let state: FactoryState = { ...status.factory, error: undefined };
    const pinned = await pinTrustedProjectRoot(String(status.outputPath || ""));
    try {
      if (!pinned) throw new Error("factory_output_untrusted");
      const contract = await readContract(cycleRoot, state);
      const prepared = await readPreparation(cycleRoot, state, contract);
      const snapshot = await inspectFactoryCheckout(status, contract, pinned.procPath, deps.resolveOctopusAttemptOutput);
      if (status.externalValidationDecision !== "go" ||
        !validationEvidenceMatches(status.validationEvidence, status.implementationAttemptId, pinned.realPath, snapshot)) {
        throw new Error("validation_evidence_stale");
      }
      if (state.evaluation) {
        await verifiedFactoryResult(cycleRoot, status, pinned.procPath, deps.resolveOctopusAttemptOutput);
        if (status.phase === "factory_evaluation_failed") {
          status = await cycleStatus(dir, { ok: true, factory: { ...state, stage: "evaluated" },
            phase: status.councilDecision === "go" ? "council_validated" : "external_validation_passed",
            nextAction: "Reconcile the verified result or request a final decision." });
        }
        return { ok: true, phase: status.phase, status, reused: true };
      }
      const { policy } = contract;
      const { id, digest, raw } = await stageReceipt(dir, state, contract, "evaluating", pinned.realPath, [
        "--prepared", prepared.dir, "--digest", state.preparation!.digest, "--base", contract.base, "--head", snapshot.head,
      ]);
      const summary = verifyEvaluation(JSON.parse(raw), prepared.record, state.preparation!.digest, snapshot);
      await readPreparation(cycleRoot, state, contract);
      const after = await inspectFactoryCheckout(status, contract, pinned.procPath, deps.resolveOctopusAttemptOutput);
      if (after.fingerprint !== snapshot.fingerprint) throw new Error("validation_evidence_stale");
      const { automatic, councilRequired } = factoryReviewPolicy(policy, prepared.record, status);
      const evaluation = { id, digest, base: contract.base, attemptId: status.implementationAttemptId,
        validatedAt: status.validationEvidence.generatedAt, councilRequired, automatic, summary };
      state = { ...state, pending: undefined, evaluation, stage: summary.passed ? "evaluated" : "revision_required", decision: summary.passed ? undefined : "revise",
        decisionSource: summary.passed ? undefined : "evaluation" };
      const phase = summary.passed ? "external_validation_passed" : "final_revised";
      const nextAction = !summary.passed ? "Preserve the partial delivery and correct the unmet functional criteria."
        : councilRequired ? "Reconcile with autoRunCouncilReview enabled for independent review."
        : automatic ? "Reconcile with autoFinalizeDelivery enabled or request final review." : "Request a final decision.";
      await saveJson(join(dir, "factory_result.json"), { ...evaluation, preparationSha256: state.preparation!.digest, checkout: snapshot,
        criteria: status.validationEvidence.criterionEvidence });
      const next = await cycleStatus(dir, { factory: state, phase, nextAction, ok: summary.passed });
      return { ok: summary.passed, phase, status: next, summary };
    } catch (error) {
      const code = factoryError(error);
      const next = await cycleStatus(dir, { factory: { ...state, pending: undefined, stage: "evaluation_blocked", error: code },
        phase: "factory_evaluation_failed", ok: false,
        nextAction: code === "factory_stages_unavailable"
          ? "Restore Factory stage support and retry evaluate_factory on the validated output."
          : ["factory_evaluation_limit", "factory_time_limit"].includes(code)
          ? `Evaluation held (${code}). Preserve the branch with finalize_delivery and review the remaining work.`
          : `Evaluation held (${code}). Retry evaluate_factory on the validated output or repeat mechanical validation if it changed.` });
      return { ok: false, error: code, phase: next.phase, status: next };
    } finally { await pinned?.handle.close(); }
  }

  async function advanceFactory(dir: string, initial: any, params: any, superseded: () => Promise<boolean>) {
    let status = initial;
    let evaluation = null;
    let council: Awaited<ReturnType<FactoryDeps["maybeRunCouncilEndgate"]>> = null;
    if (status.phase === "external_validation_passed" && !status.factory.evaluation &&
        params.autoRunFinalValidation === true && !await superseded()) {
      evaluation = await evaluateFactory(dir, status);
      status = evaluation.status;
    }
    const result = () => ({ status, evaluation, council });
    if (!status.factory.evaluation?.summary?.passed ||
        !["external_validation_passed", "council_review_failed", "council_validated"].includes(status.phase) ||
        (params.autoRunCouncilReview !== true && params.autoFinalizeDelivery !== true) || await superseded()) return result();
    const pinned = await pinTrustedProjectRoot(String(status.outputPath || ""));
    try {
      if (!pinned) throw new Error("factory_output_untrusted");
      const { contract, councilRequired, automatic } = await verifiedFactoryResult(cycleRoot, status, pinned.procPath, deps.resolveOctopusAttemptOutput);
      if (councilRequired && status.phase !== "council_validated") {
        if (params.autoRunCouncilReview !== true || await superseded()) return result();
        // One correction authority. A revision continues from the preserved PR.
        council = await deps.maybeRunCouncilEndgate(dir, status, {
          ...params, implementationAdapter: "octopus", autoCouncilCorrections: false,
          councilTimeoutMs: Math.min(Number(params.councilTimeoutMs || 900000), remainingTime(status.factory, contract)),
        });
        status = council?.status || status;
        if (status.phase !== "council_validated") return result();
        await verifiedFactoryResult(cycleRoot, status, pinned.procPath, deps.resolveOctopusAttemptOutput);
      }
      if (councilRequired && status.councilDecision !== "go") return result();
      if (automatic && params.autoFinalizeDelivery === true && status.pendingDecision?.status !== "pending" && !await superseded()) {
        status = await cycleStatus(dir, { phase: "final_validated", owner: "main", ok: true,
          factory: { ...status.factory, stage: "decided", decision: "go", decisionSource: "policy" }, nextAction: "Finalize the validated delivery." });
      } else if (status.factory.stage !== "awaiting_decision") {
        status = await cycleStatus(dir, { factory: { ...status.factory, stage: "awaiting_decision" },
          nextAction: "Request final validation and record a go, revise or stop decision." });
      }
    } catch (error) {
      const code = factoryError(error);
      status = await cycleStatus(dir, { phase: "factory_evaluation_failed", ok: false,
        factory: { ...status.factory, stage: "evaluation_blocked", error: code },
        nextAction: `Evidence held (${code}). Revalidate the checkout before continuing.` });
    } finally { await pinned?.handle.close(); }
    return result();
  }

  return { approveSpecification, prepareImplementation, evaluateFactory, advanceFactory };
}
