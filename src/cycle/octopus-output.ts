import { realpath } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { cleanId } from "../core/ids.js";
import { execFileAsync } from "./exec.js";
import { readJsonIfExists, textTail } from "./files.js";
import type { createPinnedFs } from "./pinned-fs.js";

export interface OctopusOutputDeps {
  wikiRoot: string;
  runtimeHome: string;
  pinTrustedProjectRoot: ReturnType<typeof createPinnedFs>["pinTrustedProjectRoot"];
}

export function createOctopusOutput(deps: OctopusOutputDeps) {
  const { wikiRoot, runtimeHome, pinTrustedProjectRoot } = deps;

  async function execGit(args: string[], cwd = wikiRoot, timeout = 10000) {
    try {
      const res = await execFileAsync("git", args, { cwd, timeout, maxBuffer: 1024 * 1024 });
      return { ok: true, stdout: String(res.stdout || ""), stderr: String(res.stderr || "") };
    } catch (err: any) {
      return { ok: false, stdout: String(err?.stdout || ""), stderr: String(err?.stderr || ""), error: String(err?.message || err) };
    }
  }

  function effectiveImplementationRoot(status: any, params: any = {}) {
    return String(status?.outputPath || params?.projectRoot || status?.projectRoot || "").trim();
  }

  function octopusDeliveryRequiresOutputPath(status: any) {
    return String(status?.implementationAdapter || "").trim() === "octopus";
  }

  function hasMaterializedImplementationOutput(status: any) {
    return Boolean(String(status?.outputPath || "").trim());
  }

  function repositoryDeliveryMissingRequiredOutput(status: any) {
    return octopusDeliveryRequiresOutputPath(status) && (!hasMaterializedImplementationOutput(status) || status?.outputRecovery?.ok === false);
  }

  async function reviewDocument(reported: string) {
    const resultsDir = join(runtimeHome, ".claude-octopus", "results");
    let findingsPath = "";
    if (reported) {
      try {
        const [real, realDir] = await Promise.all([realpath(reported), realpath(resultsDir)]);
        const rel = relative(realDir, real);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) findingsPath = real;
      } catch {}
    }
    const doc = findingsPath ? await readJsonIfExists(findingsPath) : null;
    const verified = (f: any) => ["confirmed", "false-positive", "needs-debate"].includes(f?.verdict);
    // Older reports have neither field. Once a verifier declares a state,
    // pending, unknown or inconsistent results cannot release a continuation.
    const incomplete = (doc?.verification_status !== undefined && doc.verification_status !== "complete")
      || Boolean(doc?.error || doc?.warning)
      || (doc != null && !Array.isArray(doc.findings))
      || (Array.isArray(doc?.findings) && doc.findings.some((f: any) =>
        (f?.verdict !== undefined || doc.verification_status === "complete") && !verified(f)));
    const complete = !incomplete && Array.isArray(doc?.findings) && doc.findings.every(verified);
    return { findingsPath, doc, incomplete, complete };
  }

  function verifiedReviewTasks(doc: any) {
    return doc.findings
      .filter((f: any) => f.severity === "normal" && f.verdict !== "false-positive")
      .map((f: any) => {
        const location = f.file ? ` (${f.file}${Number(f.line) > 0 ? ":" + Number(f.line) : ""})` : "";
        const task = f.verdict === "confirmed" ? "Resolve confirmed finding" : "Investigate disputed finding";
        const detail = [f.title, f.detail].filter(Boolean).join(" — ") || "Check the reviewed code against the original acceptance criteria.";
        return `${task}${location}: ${detail}`.replace(/\s+/g, " ").trim();
      }) as string[];
  }

  async function resolveOctopusAttemptOutput(projectRoot: string, attemptId: string) {
    const safeAttemptId = cleanId(attemptId || "", "attempt");
    const manifestPath = join(runtimeHome, ".claude-octopus", "results", `.tangle-${safeAttemptId}-git.json`);
    if (!safeAttemptId) return { ok: false, error: "octopus_attempt_id_missing", manifestPath };
    const manifest = await readJsonIfExists(manifestPath);
    if (!manifest) return { ok: false, error: "octopus_output_manifest_missing", manifestPath, attemptId: safeAttemptId };

    const manifestSource = String(manifest.sourceRepository || "").trim();
    const runWorktree = String(manifest.runWorktree || "").trim();
    const runBranch = String(manifest.runBranch || "").trim();
    const expectedBranch = `octopus/run/${safeAttemptId}/integration`;
    if (!manifestSource || !runWorktree || !runBranch) {
      return { ok: false, error: "octopus_output_manifest_incomplete", manifestPath, attemptId: safeAttemptId };
    }

    const sourcePinned = await pinTrustedProjectRoot(projectRoot);
    const manifestSourcePinned = await pinTrustedProjectRoot(manifestSource);
    const outputPinned = await pinTrustedProjectRoot(runWorktree);
    try {
      if (!sourcePinned || !manifestSourcePinned || !outputPinned) {
        return { ok: false, error: "octopus_output_manifest_untrusted_checkout", manifestPath, attemptId: safeAttemptId };
      }
      if (sourcePinned.realPath !== manifestSourcePinned.realPath) {
        return { ok: false, error: "octopus_output_source_mismatch", manifestPath, attemptId: safeAttemptId, expectedSource: sourcePinned.realPath, manifestSource: manifestSourcePinned.realPath };
      }
      if (runBranch !== expectedBranch) {
        return { ok: false, error: "octopus_output_branch_mismatch", manifestPath, attemptId: safeAttemptId, expectedBranch, manifestBranch: runBranch };
      }
      const top = await execGit(["rev-parse", "--show-toplevel"], outputPinned.procPath, 10000);
      const branch = await execGit(["symbolic-ref", "--quiet", "--short", "HEAD"], outputPinned.procPath, 10000);
      if (!top.ok || !branch.ok) {
        return { ok: false, error: "octopus_output_git_probe_failed", manifestPath, attemptId: safeAttemptId };
      }
      const topReal = await realpath(String(top.stdout || "").trim()).catch(() => "");
      const actualBranch = String(branch.stdout || "").trim();
      if (!topReal || topReal !== outputPinned.realPath) {
        return { ok: false, error: "octopus_output_worktree_mismatch", manifestPath, attemptId: safeAttemptId, expectedWorktree: outputPinned.realPath, gitTopLevel: topReal || null };
      }
      if (actualBranch !== runBranch) {
        return { ok: false, error: "octopus_output_checked_out_branch_mismatch", manifestPath, attemptId: safeAttemptId, manifestBranch: runBranch, actualBranch };
      }
      const review = await reviewDocument(String(manifest.reviewFindings || ""));
      // A completion flag alone cannot certify a missing or unverified report.
      // Older attempts with neither a state nor a report remain unknown.
      const claimed = manifest.reviewVerification;
      const needsReport = claimed === "complete" || Boolean(manifest.reviewFindings);
      const reviewVerification = (needsReport && !review.complete) ||
        (claimed != null && !["complete", "unknown"].includes(claimed))
        ? "incomplete" : claimed === "complete" ? "complete" : "unknown";
      const verified = review.complete && reviewVerification !== "incomplete";
      return { ok: true, attemptId: safeAttemptId, manifestPath, outputPath: outputPinned.realPath, sourceRepository: sourcePinned.realPath, sourceCommit: String(manifest.sourceCommit || "").trim() || null, runBranch,
        verifiedFindingsPath: verified ? review.findingsPath : null, reviewVerification,
        verifiedTasks: verified ? verifiedReviewTasks(review.doc) : null };
    } finally {
      await sourcePinned?.handle.close().catch(() => null);
      await manifestSourcePinned?.handle.close().catch(() => null);
      await outputPinned?.handle.close().catch(() => null);
    }
  }

  // A terminal runner can leave useful dirty or committed work behind before
  // emitting its final handoff. Inventory that exact attempt without changing
  // files, rebasing, cleaning, or claiming that the product passed validation.
  async function inventoryPreservedOctopusOutput(status: any) {
    const attemptId = String(status?.correctionsAttemptId || status?.implementationAttemptId || "").trim();
    if (!attemptId) return { ok: false as const, error: "octopus_attempt_id_missing" };
    const handoff = await resolveOctopusAttemptOutput(String(status?.projectRoot || ""), attemptId);
    if (!handoff.ok || !handoff.outputPath || !handoff.sourceRepository) return { ok: false as const, error: "octopus_output_handoff_unavailable", handoff };
    const baseline = handoff.sourceCommit || "";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseline)) return { ok: false as const, error: "octopus_output_baseline_missing", handoff };
    const pinned = await pinTrustedProjectRoot(handoff.outputPath);
    const source = await pinTrustedProjectRoot(handoff.sourceRepository);
    try {
      if (!pinned || !source) return { ok: false as const, error: "octopus_output_checkout_untrusted", handoff };
      const [head, dirty, ancestor, common, sourceCommon] = await Promise.all([
        execGit(["rev-parse", "HEAD"], pinned.procPath),
        execGit(["status", "--porcelain", "--untracked-files=all"], pinned.procPath),
        execGit(["merge-base", "--is-ancestor", baseline, "HEAD"], pinned.procPath),
        execGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], pinned.procPath),
        execGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], source.procPath),
      ]);
      if (![head, dirty, ancestor, common, sourceCommon].every((probe) => probe.ok)) return { ok: false as const, error: "octopus_output_inventory_failed", handoff };
      const [commonReal, sourceCommonReal] = await Promise.all([
        realpath(common.stdout.trim()), realpath(sourceCommon.stdout.trim()),
      ]);
      if (commonReal !== sourceCommonReal) return { ok: false as const, error: "octopus_output_repository_mismatch", handoff };
      const committedProgress = head.stdout.trim() !== baseline;
      const dirtyProgress = Boolean(dirty.stdout.trim());
      if (!committedProgress && !dirtyProgress) return { ok: false as const, error: "octopus_output_pristine", handoff };
      return { ok: true as const, handoff, attemptId, sourcePhase: String(status?.phase || ""),
        head: head.stdout.trim(), baseline, committedProgress, dirtyProgress,
        reviewVerification: status?.reviewNonConvergence?.reviewVerification === "incomplete"
          || (status?.outputRecovery?.attemptId === attemptId && status.outputRecovery.reviewVerification === "incomplete")
          ? "incomplete" : handoff.reviewVerification, validationRequired: true };
    } catch { return { ok: false as const, error: "octopus_output_inventory_failed", handoff }; }
    finally {
      await pinned?.handle.close().catch(() => null);
      await source?.handle.close().catch(() => null);
    }
  }

  async function detectOctopusReviewInfrastructureFailure(stdoutPath: string, stderrPath: string) {
    const stdout = stdoutPath ? await textTail(stdoutPath, 60000) : "";
    const stderr = stderrPath ? await textTail(stderrPath, 30000) : "";
    const text = `${stdout}\n${stderr}`;
    const lower = text.toLowerCase();
    const noChangesIndex = lower.lastIndexOf("no changes found to review");
    if (noChangesIndex < 0) return { ok: false, resumeEligible: false, contraindication: null };

    // Octopus review output is not stable enough to require one literal heading.
    // Prefer the nearest known review boundary before the final no-changes verdict.
    const reviewBoundaries = [
      lower.lastIndexOf("contextual code review", noChangesIndex),
      lower.lastIndexOf("quality gate:", noChangesIndex),
      lower.lastIndexOf("/octo:review", noChangesIndex),
      lower.lastIndexOf("proof packet:", noChangesIndex),
    ].filter((index) => index >= 0);
    const reviewMarker = reviewBoundaries.length ? Math.max(...reviewBoundaries) : Math.max(0, noChangesIndex - 12000);
    const reviewText = text.slice(reviewMarker);
    const noChanges = reviewText.match(/No changes found to review/i);
    const reviewEvidence = reviewText.match(/Contextual code review|\/octo:review|Quality Gate:|Proof packet:|This is NOT a clean review|zero providers returned results/i);
    const contraindication = reviewText.match(/(?:\b401\b|\b403\b|unauthori[sz]ed|missing bearer|authentication (?:failed|error)|oauth (?:failed|error)|\b429\b|rate[ -]?limit|quota|insufficient_quota|billing|payment required|timed out|timeout (?:exceeded|after|while|waiting|reached)|exit(?:ed)?(?: code)? 124|provider (?:failed|error)|network (?:failed|error)|connection (?:failed|reset|refused))/i);
    if (!noChanges || !reviewEvidence || contraindication) {
      return {
        ok: false,
        resumeEligible: false,
        contraindication: contraindication
          ? { name: "review_resume_contraindication", pattern: "auth_quota_timeout_provider_network", match: contraindication[0] }
          : null,
      };
    }
    return {
      ok: true,
      resumeEligible: true,
      failureClass: "review_infrastructure_failed",
      reason: "octopus_contextual_review_reported_no_changes",
      matched: { name: "octopus_contextual_review_no_changes", pattern: "No changes found to review", match: noChanges[0] },
      stdoutPath: stdoutPath || null,
      stderrPath: stderrPath || null,
    };
  }

  // Octopus stops its review/correction loop at a fixed round ceiling and names
  // the last findings file in the error line. It can also give up earlier, when
  // a correction round stalls or its retries cannot be supervised, after a
  // review already left blocking findings. Either way those findings are the
  // residue the cycle hands on as follow-up issues, so read them from the
  // trusted results dir.
  async function detectOctopusReviewNonConvergence(stderrPath: string) {
    const stderr = (stderrPath ? await textTail(stderrPath, 30000) : "").replace(/\x1b\[[0-9;]*m/g, "");
    const ceiling = stderr.match(/Correction loop hit the absolute round ceiling \((\d+)\) with (\d+) blocking finding\(s\) remaining: (\S+\.json)/);
    let rounds = 0, blockingCount = 0, reported = "", matched: any = null;
    if (ceiling) {
      rounds = Number(ceiling[1]); blockingCount = Number(ceiling[2]); reported = ceiling[3];
      matched = { name: "octopus_correction_round_ceiling", pattern: "Correction loop hit the absolute round ceiling", match: ceiling[0].slice(0, 220) };
    } else {
      const reviews = [...stderr.matchAll(/Contextual code review findings: (\S+\.json) \(normal=(\d+)\)/g)];
      const last = reviews[reviews.length - 1];
      // Only a correction that stalled or whose retries could not be supervised
      // counts; any other failure after the review is that failure, not the
      // review failing to converge.
      const stopped = last ? stderr.slice((last.index || 0) + last[0].length).match(/Correction round \d+ stalled[^\n]*|Tangle retry supervision failed after correction[^\n]*/) : null;
      if (!last || !stopped || Number(last[2]) <= 0) return { ok: false };
      const correctionRounds = [...stderr.matchAll(/Applying contextual review corrections \(round=(\d+)/g)];
      rounds = correctionRounds.length ? Number(correctionRounds[correctionRounds.length - 1][1]) : 0;
      blockingCount = Number(last[2]); reported = last[1];
      matched = { name: "octopus_stopped_with_review_findings", pattern: "Correction stalled or retry supervision failed after a review left blocking findings", match: stopped[0].slice(0, 220) };
    }
    const { findingsPath, doc, incomplete } = await reviewDocument(reported);
    if (incomplete) return { ok: false, reviewVerification: "incomplete", findingsPath };
    const remaining = (Array.isArray(doc?.findings) ? doc.findings : [])
      .filter((f: any) => String(f?.severity || "") === "normal" && f?.verdict !== "false-positive")
      .map((f: any) => ({
        file: String(f?.file || ""),
        line: Number.isFinite(Number(f?.line)) ? Number(f.line) : null,
        category: String(f?.category || ""),
        title: String(f?.title || "").trim(),
        detail: String(f?.detail || "").trim(),
      }))
      .filter((f: any) => f.title);
    return {
      ok: true,
      failureClass: "review_non_convergence",
      roundCeiling: rounds,
      blockingCount,
      findingsPath: findingsPath || null,
      remaining,
      matched,
    };
  }

  async function octopusAttemptPristine(status: any) {
    const attemptId = cleanId(status?.implementationAttemptId || "", "attempt");
    const projectRoot = String(status?.projectRoot || "").trim();
    if (!attemptId || !projectRoot) return { pristine: false, reason: "attempt_or_project_root_missing" };
    const worktreePath = join(runtimeHome, ".claude-octopus", "worktrees", "tangle", attemptId, "integration");
    const sourcePinned = await pinTrustedProjectRoot(projectRoot);
    const worktreePinned = await pinTrustedProjectRoot(worktreePath);
    try {
      if (!sourcePinned || !worktreePinned) return { pristine: false, reason: "worktree_missing_or_untrusted", worktreePath };
      const [sourceHead, worktreeHead, worktreeStatus] = await Promise.all([
        execGit(["rev-parse", "HEAD"], sourcePinned.procPath, 10000),
        execGit(["rev-parse", "HEAD"], worktreePinned.procPath, 10000),
        execGit(["status", "--porcelain"], worktreePinned.procPath, 10000),
      ]);
      if (!sourceHead.ok || !worktreeHead.ok || !worktreeStatus.ok) return { pristine: false, reason: "git_probe_failed", worktreePath };
      const source = String(sourceHead.stdout || "").trim();
      const head = String(worktreeHead.stdout || "").trim();
      const dirty = String(worktreeStatus.stdout || "").trim();
      return {
        pristine: Boolean(source && head && source === head && !dirty),
        reason: source !== head ? "worktree_has_commits" : dirty ? "worktree_dirty" : "pristine",
        worktreePath: worktreePinned.realPath,
        sourceHead: source,
        worktreeHead: head,
      };
    } finally {
      await sourcePinned?.handle.close().catch(() => null);
      await worktreePinned?.handle.close().catch(() => null);
    }
  }

  return { execGit, effectiveImplementationRoot, repositoryDeliveryMissingRequiredOutput, resolveOctopusAttemptOutput, inventoryPreservedOctopusOutput, detectOctopusReviewInfrastructureFailure, detectOctopusReviewNonConvergence, octopusAttemptPristine };
}
