import { open } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { cleanId } from "../core/ids.js";
import { inferDeliveryClassification } from "../core/delivery-classification.js";
import { captureCheckoutIdentity, validationEvidenceMatches } from "../runtime/validation-evidence.js";
import { execSupervisedCommand } from "../runtime/processes.js";
import { excerpt } from "./files.js";
import { factoryError, inspectFactoryCheckout, readContract, verifiedFactoryResult, type FactoryCheckoutDeps } from "./factory-contract.js";
import type { createCycleStore } from "./cycle-store.js";
import type { createPinnedFs } from "./pinned-fs.js";
import type { createOctopusOutput } from "./octopus-output.js";
import type { DevelopmentCycleConfig } from "../config.js";

export interface RepositoryDeliveryDeps extends FactoryCheckoutDeps {
  cycleRoot: string;
  repositoryDeliveryConfig: DevelopmentCycleConfig["repositoryDelivery"];
  loadJson: ReturnType<typeof createCycleStore>["loadJson"];
  saveJson: ReturnType<typeof createCycleStore>["saveJson"];
  cycleStatus: ReturnType<typeof createCycleStore>["cycleStatus"];
  pinTrustedProjectRoot: ReturnType<typeof createPinnedFs>["pinTrustedProjectRoot"];
  pinAllowedCanonicalPlan: ReturnType<typeof createPinnedFs>["pinAllowedCanonicalPlan"];
  execGit: ReturnType<typeof createOctopusOutput>["execGit"];
  effectiveImplementationRoot: ReturnType<typeof createOctopusOutput>["effectiveImplementationRoot"];
  repositoryDeliveryMissingRequiredOutput: ReturnType<typeof createOctopusOutput>["repositoryDeliveryMissingRequiredOutput"];
  inventoryPreservedOctopusOutput: ReturnType<typeof createOctopusOutput>["inventoryPreservedOctopusOutput"];
}

export function createRepositoryDelivery(deps: RepositoryDeliveryDeps) {
  const { repositoryDeliveryConfig, loadJson, saveJson, cycleStatus, pinTrustedProjectRoot, pinAllowedCanonicalPlan, execGit, effectiveImplementationRoot, repositoryDeliveryMissingRequiredOutput, resolveOctopusAttemptOutput, inventoryPreservedOctopusOutput } = deps;

  async function recoverPreservedAttemptStatus(dir: string, status: any) {
    if (status?.implementationAdapter !== "octopus" || !["stopped", "implementation_failed", "corrections_failed", "review_infrastructure_failed"].includes(String(status?.phase || ""))) return status;
    const recovery = await inventoryPreservedOctopusOutput(status);
    return cycleStatus(dir, {
      outputRecovery: { ...recovery,
        ...(status?.phase === "review_infrastructure_failed" ? { reviewVerification: "incomplete" } : {}),
        inventoriedAt: new Date().toISOString() },
      outputPath: recovery.ok ? recovery.handoff.outputPath : null,
      ...(recovery.ok ? {
        implementationOutputHandoff: recovery.handoff,
        requiredMechanicalValidation: true,
        validationEvidence: null,
        repositoryDeliverySuppressed: null,
        nextAction: "Preserve this partial output in a draft PR with remaining-work issues. Continue from that PR after resolving the blocker; validation is still required.",
      } : {}),
    });
  }

  // A refresh can only release a continuation hold. It never certifies the
  // product or authorizes a new implementation.
  async function recheckVerification(dir: string, status: any) {
    const previous = status.outputRecovery;
    if (status.phase !== "closed_partial" || !previous?.ok || previous.reviewVerification !== "incomplete"
      || status.followUpRunId || status.reviewInfrastructureResumeEligible || status.implementationAdapter !== "octopus") {
      return { ok: false, error: "verification_recheck_not_eligible" };
    }
    const current = await inventoryPreservedOctopusOutput({ ...status, reviewNonConvergence: null, outputRecovery: null });
    const delivery = status.repositoryDelivery;
    if (!current.ok || current.attemptId !== previous.attemptId || current.baseline !== previous.baseline ||
        current.handoff.outputPath !== status.outputPath || current.dirtyProgress || current.head !== delivery?.commit ||
        !delivery?.ok || !delivery.pullRequest?.number || !delivery.branch) {
      return { ok: false, error: "verification_recheck_output_changed" };
    }
    if (current.reviewVerification !== "complete" || !current.handoff.verifiedFindingsPath) {
      return { ok: false, error: "followup_verification_incomplete" };
    }
    const live = await readRepositoryFollowUps(dir, status.outputPath, [], delivery.pullRequest.number);
    const pr = live?.pullRequest;
    if (!live?.ok || pr?.state !== "OPEN" || pr.number !== delivery.pullRequest.number ||
        !delivery.pullRequest.url || pr.url !== delivery.pullRequest.url || pr.headRefName !== delivery.branch ||
        !delivery.baseBranch || pr.baseRefName !== delivery.baseBranch || pr.isCrossRepository !== false || pr.headRefOid !== current.head) {
      return { ok: false, error: "verification_recheck_pull_request_changed" };
    }
    // Draft issues were necessarily generic while the verifier was pending.
    // Freeze verified tasks before releasing the hold, even if the original
    // report is subsequently changed or rotated away.
    const verificationTasks = current.handoff.verifiedTasks;
    if (!verificationTasks) return { ok: false, error: "followup_verification_incomplete" };
    const checkedAt = new Date().toISOString();
    await saveJson(join(dir, "verification_recheck.json"), { checkedAt, previous, current, pullRequest: pr, verificationTasks });
    const next = await cycleStatus(dir, {
      outputRecovery: { ...current, sourcePhase: previous.sourcePhase, inventoriedAt: checkedAt },
      implementationOutputHandoff: current.handoff, reviewNonConvergence: null,
      verificationRecheckedAt: checkedAt, verificationTasks, followUpBlocked: null, requiredMechanicalValidation: true, validationEvidence: null,
      nextAction: "Verification is complete. Use start_followup to continue the remaining open issues on the same PR.",
    });
    return { ok: true, phase: next.phase, status: next };
  }

  async function resumeReviewInfrastructureFinalization(dir: string, status: any) {
    if (String(status?.phase || "") !== "review_infrastructure_failed" && !(status?.phase === "closed_partial" && status?.reviewInfrastructureResumeEligible === true)) {
      return { ok: false, error: "review_infrastructure_phase_required" };
    }
    if (status?.reviewInfrastructureResumeEligible !== true) {
      return { ok: false, error: "review_infrastructure_resume_not_eligible", hint: "Resolve the review blocker or start a new clean implementation handoff." };
    }
    if (String(status?.implementationAdapter || "") !== "octopus") {
      return { ok: false, error: "octopus_adapter_required" };
    }
    const attemptId = String(status?.implementationAttemptId || status?.implementationOutputHandoff?.attemptId || "").trim();
    const projectRoot = String(status?.projectRoot || "").trim();
    if (!attemptId || !projectRoot) return { ok: false, error: "review_resume_identity_missing", attemptId: attemptId || null, projectRoot: projectRoot || null };

    const outputHandoff = await resolveOctopusAttemptOutput(projectRoot, attemptId);
    if (!outputHandoff?.ok) return { ok: false, error: "octopus_output_revalidation_failed", outputHandoff };
    const previousOutputPath = String(status?.outputPath || "").trim();
    if (previousOutputPath && previousOutputPath !== outputHandoff.outputPath) {
      return { ok: false, error: "octopus_output_path_changed", previousOutputPath, revalidatedOutputPath: outputHandoff.outputPath };
    }

    const previousDelivery = status.phase === "closed_partial" ? status.repositoryDelivery : null;
    if (previousDelivery && !previousDelivery.localOnly && (!previousDelivery.ok || !previousDelivery.branch || !previousDelivery.baseBranch ||
        !previousDelivery.pullRequest?.number || !previousDelivery.pullRequest.url || !previousDelivery.commit)) {
      return { ok: false, error: "review_resume_delivery_identity_missing" };
    }
    if (status.followUpRunId) return { ok: false, error: "followup_already_started" };
    const recoveredAt = new Date().toISOString();
    const recoveryPath = join(dir, "review_infrastructure_recovery.json");
    const recovery = {
      schemaVersion: 1,
      recoveredAt,
      fromPhase: "review_infrastructure_failed",
      attemptId,
      projectRoot,
      outputPath: outputHandoff.outputPath,
      outputHandoff,
      failure: status?.reviewInfrastructureFailure || null,
      nextRequiredAction: "run_final_validation",
    };
    await saveJson(recoveryPath, recovery);
    const next = await cycleStatus(dir, {
      phase: "implementation_delivered",
      owner: "main",
      ok: true,
      error: null,
      failureClass: null,
      failureSeverity: null,
      failureHumanRequired: null,
      failureSafeToAutoRetry: null,
      failureAutoStopRecommended: null,
      failureRecommendedAction: null,
      failureMatched: null,
      outputPath: outputHandoff.outputPath,
      implementationOutputHandoff: outputHandoff,
      reviewInfrastructureResumeEligible: false,
      reviewInfrastructureRecoveredAt: recoveredAt,
      reviewInfrastructureRecovery: recoveryPath,
      outputRecovery: null,
      resumedDelivery: previousDelivery || null,
      repositoryDelivery: null,
      repositoryDeliverySourcePhase: null,
      externalValidation: null,
      externalValidationDecision: null,
      councilDecision: null,
      resumedFromPhase: "review_infrastructure_failed",
      requiredMechanicalValidation: true,
      validationEvidence: null,
      nextAction: "Run run_final_validation against the preserved Octopus output before final review or repository delivery.",
    });
    return { ok: true, phase: next.phase, recoveryPath, outputHandoff, status: next };
  }

  function repositoryFindings(status: any, sourcePhase: string) {
    if (status?.factory && (sourcePhase === "council_review_failed" || sourcePhase === "council_review_waiting_human")) {
      return ["Complete the required Council review of this branch before acceptance. The previous review returned no usable verdict."];
    }
    const residue = status?.outputRecovery?.reviewVerification !== "incomplete" && status?.reviewNonConvergence?.ok && Array.isArray(status.reviewNonConvergence.remaining) ? status.reviewNonConvergence.remaining : null;
    // When corrections did not converge, the council findings were their input and the review's residue is what is
    // left of them, so only the residue becomes issues.
    const raw = residue || status?.outputRecovery?.reviewVerification === "incomplete" ? [] : [...(status?.councilReviewFindings || [])];
    if (residue) {
      // One issue per finding the review left blocking.
      for (const f of residue) raw.push(`${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}${f.detail ? `: ${f.detail}` : ""}`);
      // Octopus reported blocking findings but its findings file could not be
      // read: keep one follow-up so the residue is never dropped silently.
      if (!residue.length && Number(status.reviewNonConvergence.blockingCount) > 0) {
        raw.push(`Review stopped after ${status.reviewNonConvergence.roundCeiling} correction round(s) with ${status.reviewNonConvergence.blockingCount} blocking finding(s) left, but the findings file could not be read: re-review this branch.`);
      }
    }
    // A stop can occur between verifier completion and the non-convergence
    // summary. The exact attempt's completed report already has the tasks.
    const recovery = status?.outputRecovery;
    if (recovery?.ok && recovery.reviewVerification !== "incomplete" && !residue?.length &&
        Array.isArray(recovery.handoff?.verifiedTasks)) raw.push(...recovery.handoff.verifiedTasks);
    if (!raw.length && status?.outputRecovery?.ok) {
      raw.push("Compare the preserved branch with every acceptance criterion in the approved plan; retain completed work and implement only the remaining scope.");
      raw.push("Run the approved mechanical validation on the preserved branch, resolve failures, and record fresh evidence for its exact commit.");
      if (status.outputRecovery.reviewVerification !== "complete") raw.push("Complete independent review of the preserved branch with complete verifier inputs; validate candidate findings before treating them as defects.");
    }
    if (status?.factory) {
      if (!recovery && status.validationConfigError === "factory_review_blocked") {
        raw.push(...(status.implementationOutputHandoff?.verifiedTasks || []));
      }
      for (const criterion of status.criterionEvidence || []) {
        if (criterion.passed === false) raw.push(`Resolve the unmet acceptance criterion ${criterion.id} and run its approved check again.`);
      }
      if (sourcePhase === "factory_evaluation_failed") {
        raw.push("Complete the independent functional evaluation on the preserved branch before accepting this work.");
      } else if (status.factory.revisionHash) {
        raw.push("Apply the requested final review changes within the approved scope and rerun acceptance.");
      } else if (status.factory.evaluation?.summary?.passed === false) {
        const ids = status.factory.evaluation.summary.failedCriterionIds;
        if (ids?.length) {
          for (const id of ids) raw.push(`Correct the behavior specified by ${id} in the approved specification and repeat independent evaluation.`);
        } else {
          raw.push("Review the implementation against the approved specification and visible scenarios. Run the independent evaluation again after correction.");
        }
      } else if (!raw.length && status.externalValidationDecision === "revise") {
        raw.push("Resolve the failing project checks and repeat the approved validation on the updated branch.");
      } else if (!raw.length && status.councilDecision === "revise") {
        raw.push("Address the revision requested in the independent review and repeat validation.");
      }
    }
    // A failure's recommended action is an instruction for whoever runs the
    // cycle, not work left in the code, so it never becomes an issue.
    const out: string[] = [];
    for (const value of raw) {
      const text = String(value || "").trim().replace(/\s+/g, " ");
      if (!text || out.includes(text)) continue;
      out.push(text);
    }
    // A command adapter can leave a branch with no native review report.
    // The real publisher creates issues only for tasks it actually receives.
    if (!out.length && status.implementationAdapter === "command" &&
        ["implementation_failed", "corrections_failed", "stopped"].includes(sourcePhase)) {
      out.push("Finish the remaining approved work on the preserved branch and rerun its validation checks.");
    }
    return out;
  }

  async function requiredValidationError(status: any, delivery = false): Promise<string | null> {
    if (!status?.factory && !status?.requiredMechanicalValidation && !status?.validationEvidence) return null;
    if (delivery && status?.factory && status.factory.decision !== "go") return "factory_final_decision_required";
    if (status?.externalValidationDecision !== "go" || !status?.validationEvidence) return "mechanical_validation_required";
    const pinned = await pinTrustedProjectRoot(effectiveImplementationRoot(status));
    if (!pinned) return "validation_checkout_untrusted";
    try {
      if (status.factory) {
        try {
          const { councilRequired } = await verifiedFactoryResult(deps.cycleRoot, status, pinned.procPath, deps);
          if (councilRequired && status.councilDecision !== "go") return "factory_council_required";
          return null;
        } catch (error) { return factoryError(error); }
      }
      const identity = await captureCheckoutIdentity(pinned.procPath);
      const attemptId = String(status?.correctionsAttemptId || status?.implementationAttemptId || "");
      return validationEvidenceMatches(status.validationEvidence, attemptId, pinned.realPath, identity) ? null : "validation_evidence_stale";
    } catch { return "validation_identity_unreadable"; }
    finally { await pinned.handle.close(); }
  }

  async function runRepositoryDeliveryAdapter(dir: string, status: any, params: any) {
    const project = cleanId(params.project || status?.project || "default");
    const runId = cleanId(params.runId || status?.runId || "run");
    const missingRequiredOutput = repositoryDeliveryMissingRequiredOutput(status);
    const projectRoot = missingRequiredOutput ? "" : effectiveImplementationRoot(status, params);
    const sourceProjectRoot = String(params.projectRoot || status?.projectRoot || "");
    const sourcePhase = String(status?.phase || "");
    const requestPath = join(dir, "repository_delivery_request.json");
    const previousRequest = await loadJson(requestPath);
    const operation = params.repositoryDeliveryOperation || "publish";
    const classificationPhase = sourcePhase === "repository_delivery_failed" || sourcePhase === "delivery_published"
      ? String(status?.repositoryDeliverySourcePhase || previousRequest.acceptedSourcePhase || previousRequest.sourcePhase || "") : sourcePhase;
    const classification = missingRequiredOutput
      ? "invalid"
      : operation === "status" ? String(status?.repositoryDelivery?.classification || "invalid")
      : inferDeliveryClassification(classificationPhase, params.deliveryClassification || status?.repositoryDelivery?.classification);
    // A draft preserves only work inside the original approval. Incomplete
    // review can be held on a draft without granting product acceptance.
    let approvedBaseline: string | null = null;
    if (status.factory && classification !== "invalid" && operation !== "status") {
      const pinned = await pinTrustedProjectRoot(projectRoot);
      if (!pinned) return { ok: false, classification, error: "factory_output_untrusted" };
      try {
        const contract = await readContract(deps.cycleRoot, status.factory);
        if (classification === "partial") await inspectFactoryCheckout(status, contract, pinned.procPath, deps, true);
        approvedBaseline = contract.base;
      } catch (error) {
        return { ok: false, classification, error: factoryError(error) };
      } finally { await pinned.handle.close(); }
    }
    if (classification === "success" && operation !== "status") {
      const validationError = await requiredValidationError(status, true);
      if (validationError) return { ok: false, classification, error: validationError };
    }
    const resultPath = join(dir, "repository_delivery.json");
    const resume = status?.resumedDelivery;
    const target = resume?.branch ? { ...resume,
      issues: [...(status?.followUp?.issues || []), ...(resume.issues || [])],
    } : status?.followUp;
    if (target && !target.baseBranch) return { ok: false, classification, error: "followup_target_missing" };
    const request = {
      schemaVersion: 1,
      operation,
      project,
      runId,
      projectRoot,
      sourceProjectRoot,
      outputPath: status?.outputPath || null,
      sourcePhase,
      acceptedSourcePhase: classificationPhase,
      classification,
      draft: classification === "partial",
      preservedBaseline: approvedBaseline || (status?.outputRecovery?.ok ? status.outputRecovery.baseline
        : status?.implementationAdapter === "command" ? status.commandBaseline || null
        : status?.implementationOutputHandoff?.sourceCommit || null),
      baseBranch: String(target ? target.baseBranch : params.repositoryBaseBranch || repositoryDeliveryConfig.baseBranch),
      // A decision the implementation left for a person keeps the PR open for them to merge after answering.
      autoMerge: operation !== "status" && classification === "success" && repositoryDeliveryConfig.autoMergeSuccessful && status?.pendingDecision?.status !== "pending",
      pendingDecisions: status?.pendingDecision?.status === "pending"
        ? [{ id: String(status.pendingDecision.id), question: String(status.pendingDecision.question), options: status.pendingDecision.options || [] }] : [],
      findings: repositoryFindings(status, classificationPhase),
      ...(target?.branch ? {
        targetBranch: String(target.branch),
        targetPullRequest: target.pullRequest,
        targetCommit: target.commit,
        closesIssues: (target.issues || []).map((issue: any) => Number(issue?.number)).filter((n: number) => Number.isInteger(n) && n > 0),
      } : {}),
      existingDelivery: status?.repositoryDelivery || resume || null,
      createdAt: new Date().toISOString(),
    };
    await saveJson(requestPath, request);
    if (classification === "invalid") {
      const result = { ok: false, skipped: true, classification, reason: missingRequiredOutput ? "octopus_output_path_missing" : "delivery_classified_invalid", requestPath, projectRoot, sourceProjectRoot, outputPath: status?.outputPath || null };
      await saveJson(resultPath, result);
      return { ...result, resultPath };
    }
    if (!repositoryDeliveryConfig.enabled) {
      const result = {
        ok: true,
        skipped: true,
        localOnly: true,
        classification,
        reason: "repository_delivery_disabled",
        requestPath,
        completedAt: new Date().toISOString(),
      };
      await saveJson(resultPath, result);
      return { ...result, resultPath };
    }
    if (!projectRoot) return { ok: false, classification, error: "projectRoot_missing", requestPath, resultPath };
    if (!repositoryDeliveryConfig.command) return { ok: false, classification, error: "repository_delivery_command_missing", requestPath, resultPath };
    let execResult: any;
    try {
      execResult = await execSupervisedCommand(repositoryDeliveryConfig.command, [...repositoryDeliveryConfig.args, requestPath], {
        cwd: projectRoot,
        timeout: Number(params.repositoryDeliveryTimeoutMs || 120000),
        maxBuffer: 2 * 1024 * 1024,
      });
    } catch (err: any) {
      const result = {
        ok: false,
        classification,
        error: String(err?.message || err),
        stdout: excerpt(err?.stdout || "", 4000),
        stderr: excerpt(err?.stderr || "", 4000),
        requestPath,
      };
      await saveJson(resultPath, result);
      return { ...result, resultPath };
    }
    let parsed: any = null;
    try { parsed = JSON.parse(String(execResult.stdout || "").trim()); } catch {}
    const result = parsed && typeof parsed === "object" ? { ...parsed, classification, requestPath, completedAt: new Date().toISOString() } : {
      ok: false,
      classification,
      error: "repository_delivery_invalid_json",
      stdout: excerpt(execResult.stdout || "", 4000),
      stderr: excerpt(execResult.stderr || "", 4000),
      requestPath,
    };
    await saveJson(resultPath, result);
    return { ...result, resultPath };
  }

  // Current state of the issues and PR a partial delivery left, read through
  // the same adapter from the delivered checkout.
  async function readRepositoryFollowUps(dir: string, cwd: string, issueNumbers: number[], pullRequest: number) {
    if (!repositoryDeliveryConfig.enabled) return { ok: false, error: "repository_delivery_disabled" };
    if (!repositoryDeliveryConfig.command) return { ok: false, error: "repository_delivery_command_missing" };
    const requestPath = join(dir, "followup_issues_request.json");
    await saveJson(requestPath, { schemaVersion: 1, operation: "issues", projectRoot: cwd, issueNumbers, pullRequest, createdAt: new Date().toISOString() });
    try {
      const execResult = await execSupervisedCommand(repositoryDeliveryConfig.command, [...repositoryDeliveryConfig.args, requestPath], {
        cwd,
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = JSON.parse(String(execResult.stdout || "").trim());
      return parsed && typeof parsed === "object" ? parsed : { ok: false, error: "repository_issues_invalid_json" };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err), stderr: excerpt(err?.stderr || "", 2000) };
    }
  }

  async function finalizeRepositoryDeliveryState(dir: string, status: any, params: any) {
    status = await recoverPreservedAttemptStatus(dir, status);
    if (!["repository_delivery_failed", "delivery_published"].includes(String(status?.phase || ""))) {
      await cycleStatus(dir, { repositoryDeliverySourcePhase: status.phase });
    }
    const delivery = await runRepositoryDeliveryAdapter(dir, status, params);
    if (delivery.localOnly) {
      const phase = delivery.classification === "success" ? "closed_success" : "closed_partial";
      const next = await cycleStatus(dir, {
        phase,
        owner: "main",
        ok: true,
        repositoryDelivery: delivery,
        nextAction: "none",
      });
      return { ok: true, phase: next.phase, status: next, delivery };
    }
    if (!delivery.ok) {
      const phase = delivery.skipped ? "closed_invalid" : "repository_delivery_failed";
      const next = await cycleStatus(dir, {
        phase,
        owner: "main",
        ok: false,
        repositoryDelivery: delivery,
        nextAction: delivery.skipped ? "none" : "Fix repository delivery and retry finalize_delivery.",
      });
      return { ok: false, phase: next.phase, status: next, delivery };
    }
    const phase = delivery.classification === "success"
      ? (delivery.merged ? "merged" : "delivery_published")
      : "closed_partial";
    const next = await cycleStatus(dir, {
      phase,
      owner: "main",
      ok: true,
      repositoryDelivery: delivery,
      nextAction: phase === "delivery_published" ? "Wait for repository checks/auto-merge."
        : phase === "closed_partial" ? "Work is preserved in the delivery PR. Resolve the blocker, then use start_followup to continue its open issues on the same branch." : "none",
    });
    return { ok: true, phase: next.phase, status: next, delivery };
  }

  async function reconcileRepositoryDeliveryState(dir: string, status: any, params: any) {
    if (!repositoryDeliveryConfig.enabled || String(status?.phase || "") !== "delivery_published") return null;
    const checked = await runRepositoryDeliveryAdapter(dir, status, { ...params, repositoryDeliveryOperation: "status" });
    if (!checked.ok) return { ok: false, status, delivery: checked };
    if (!checked.merged) return { ok: true, status: { ...status, repositoryDelivery: checked }, delivery: checked };
    const next = await cycleStatus(dir, {
      phase: "merged",
      owner: "main",
      ok: true,
      repositoryDelivery: checked,
      nextAction: "none",
    });
    return { ok: true, status: next, delivery: checked };
  }

  async function autoCommitCanonicalPlan(project: string, runId: string, canonicalPlan: string) {
    const pinned = await pinAllowedCanonicalPlan(canonicalPlan);
    if (!pinned) return { ok: false, skipped: true, reason: "canonical_plan_path_not_allowlisted", canonicalPlan };
    const { rel, wiki } = pinned;
    try {
      const fileHandle = await open(`${wiki.procPath}/${rel}`, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => null);
      if (!fileHandle) return { ok: false, skipped: true, reason: "canonical_plan_missing", canonicalPlan };
      try {
        const st = await fileHandle.stat();
        if (!st.isFile()) return { ok: false, skipped: true, reason: "canonical_plan_missing", canonicalPlan };
      } finally {
        await fileHandle.close().catch(() => null);
      }

      const stagedBefore = await execGit(["diff", "--cached", "--name-only"], wiki.procPath);
      if (!stagedBefore.ok) return { ok: false, skipped: true, reason: "git_staged_check_failed", detail: excerpt(`${stagedBefore.error || ""}\n${stagedBefore.stderr || ""}`, 2000) };
      const staged = stagedBefore.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const foreignStaged = staged.filter((x) => x !== rel);
      if (foreignStaged.length) return { ok: false, skipped: true, reason: "foreign_staged_changes_present", staged: foreignStaged.slice(0, 20) };

      const add = await execGit(["add", "--", rel], wiki.procPath);
      if (!add.ok) return { ok: false, skipped: true, reason: "git_add_failed", detail: excerpt(`${add.error || ""}\n${add.stderr || ""}`, 2000), canonicalPlan };

      const status = await execGit(["status", "--short", "--", rel], wiki.procPath);
      if (!status.ok) return { ok: false, skipped: true, reason: "git_status_failed", detail: excerpt(`${status.error || ""}\n${status.stderr || ""}`, 2000), canonicalPlan };
      if (!status.stdout.trim()) return { ok: true, skipped: true, reason: "no_plan_changes_to_commit", canonicalPlan, relativePath: rel };

      const stagedAfter = await execGit(["diff", "--cached", "--name-only"], wiki.procPath);
      if (!stagedAfter.ok) return { ok: false, skipped: true, reason: "git_staged_after_check_failed", detail: excerpt(`${stagedAfter.error || ""}\n${stagedAfter.stderr || ""}`, 2000), canonicalPlan };
      const stagedAfterFiles = stagedAfter.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const unexpected = stagedAfterFiles.filter((x) => x !== rel);
      if (unexpected.length) return { ok: false, skipped: true, reason: "unexpected_staged_changes_present", staged: unexpected.slice(0, 20), canonicalPlan };

      const message = `development-cycle: track approved plan for ${cleanId(project)} ${cleanId(runId)}`;
      const commit = await execGit(["commit", "-m", message, "--", rel], wiki.procPath, 20000);
      if (!commit.ok) return { ok: false, skipped: true, reason: "git_commit_failed", detail: excerpt(`${commit.error || ""}\n${commit.stdout || ""}\n${commit.stderr || ""}`, 3000), canonicalPlan, relativePath: rel };

      const rev = await execGit(["rev-parse", "--short", "HEAD"], wiki.procPath);
      return { ok: true, skipped: false, commit: rev.ok ? rev.stdout.trim() : "", message, canonicalPlan, relativePath: rel };
    } finally {
      await wiki.handle.close().catch(() => null);
    }
  }

  return { recoverPreservedAttemptStatus, recheckVerification, resumeReviewInfrastructureFinalization, requiredValidationError, readRepositoryFollowUps, finalizeRepositoryDeliveryState, reconcileRepositoryDeliveryState, autoCommitCanonicalPlan };
}
