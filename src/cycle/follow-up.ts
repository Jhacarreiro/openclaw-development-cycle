import { join } from "node:path";
import { sha256 } from "../core/functional-specification.js";
import { factoryError, readContract, readEvidence, readPreparation, remainingTime, type FactoryState } from "./factory-contract.js";
import { cleanId } from "../core/ids.js";
import { readTextIfExists } from "./files.js";
import type { createCycleStore } from "./cycle-store.js";
import type { createPinnedFs } from "./pinned-fs.js";
import type { createOctopusOutput } from "./octopus-output.js";
import type { createRepositoryDelivery } from "./repository-delivery.js";
import type { DevelopmentCycleConfig } from "../config.js";

export interface FollowUpDeps {
  cycleRoot: string;
  repositoryDeliveryConfig: DevelopmentCycleConfig["repositoryDelivery"];
  cycleDir: ReturnType<typeof createCycleStore>["cycleDir"];
  loadJson: ReturnType<typeof createCycleStore>["loadJson"];
  execGit: ReturnType<typeof createOctopusOutput>["execGit"];
  pinTrustedProjectRoot: ReturnType<typeof createPinnedFs>["pinTrustedProjectRoot"];
  readRepositoryFollowUps: ReturnType<typeof createRepositoryDelivery>["readRepositoryFollowUps"];
}

export function shouldAutoContinuePartialDelivery(status: any) {
  // There is no remote PR to continue after a local-only close.
  if (status?.repositoryDelivery?.localOnly === true) return false;
  if (status?.failureHumanRequired === true || status?.pendingDecision?.status === "pending") return false;
  if (status?.outputRecovery?.reviewVerification === "incomplete" || status?.verificationRecheckedAt) return false;
  // A manual cancellation stays cancelled. An explicit start_followup can
  // continue its PR once the operator resolves the reason for stopping.
  if (status?.outputRecovery?.sourcePhase === "stopped" || status?.repositoryDeliverySourcePhase === "stopped") return false;
  // Non-convergence already has an explicit bounded follow-up policy. Its
  // prohibition on re-running the failed attempt does not prohibit that path.
  if (status?.failureClass === "review_non_convergence") return true;
  if (status?.failureSafeToAutoRetry === false) return false;
  if (status?.factory && (status.factory.stage === "revision_required" ||
    status.repositoryDeliverySourcePhase === "external_validation_needs_revision" ||
    (status.repositoryDeliverySourcePhase === "council_review_needs_corrections" && status.councilDecision === "revise"))) return true;
  return status?.outputRecovery?.ok === true
    && ["implementation_failed", "corrections_failed"].includes(String(status.outputRecovery.sourcePhase || ""));
}

// The plan a follow-up run executes: the open issues a partial delivery left,
// on top of the code that delivery already holds. The original plan travels
// along as fenced context so its own headings and paths stay out of this plan.
export function buildFollowUpPlan(input: {
  sourceRunId: string;
  pullRequestUrl: string;
  branch: string;
  projectRoot: string;
  projectWikiPath: string;
  issues: Array<{ number: number; title: string; body: string; url: string }>;
  verificationTasks?: string[];
  revision?: string;
  originalPlan: string;
}) {
  const tasks = input.issues.map((issue, index) => {
    const finding = String(issue.body || "").split(/\n\s*Finding:\s*\n/)[1]?.split(/\n\s*Acceptance criteria:/)[0]?.trim()
      || String(issue.title || "").replace(/^Follow-up:\s*/i, "");
    return `${index + 1}. Resolve issue #${issue.number} (${issue.url}): ${finding.replace(/\s+/g, " ")}`;
  });
  return [
    `# Follow-up plan for ${input.sourceRunId}`,
    "",
    `The previous run left a partial delivery on ${input.pullRequestUrl} (branch \`${input.branch}\`), and projectRoot is a checkout of that branch. Inspect and retain its completed work; resolve the open issues below, including any acceptance criteria they identify as unfinished.`,
    "",
    "## Ordered implementation tasks",
    "",
    ...tasks,
    ...(input.verificationTasks || []).map((task, i) => `${tasks.length + i + 1}. ${task}`),
    ...(input.verificationTasks?.length ? ["Check these findings against the preserved branch first. Keep existing fixes and address only the items still outstanding."] : []),
    "",
    ...(input.revision ? ["## Final review instructions within the approved scope", "", input.revision, ""] : []),
    "## Remaining issue details and acceptance criteria",
    "",
    ...input.issues.map((issue) => `### Issue #${issue.number}\n\n\`\`\`\`text\n${String(issue.body || issue.title).trim()}\n\`\`\`\`\n`),
    "",
    "## Validation checks",
    "",
    "- Each issue above is resolved in code and covered where the original plan's tests already reach that behaviour.",
    "- The validation checks of the original approved plan still pass.",
    "",
    "## Stop conditions",
    "",
    "- Stop and report before risky, destructive or protected changes, or when an issue needs a product decision the original plan does not settle.",
    "- Keep working implementations; do not repeat completed tasks or assume unchecked acceptance criteria are complete.",
    "",
    "## Expected artifacts",
    "",
    `- Commits on top of \`${input.branch}\` that resolve the issues above.`,
    "",
    "## Project paths",
    "",
    `- projectRoot: ${input.projectRoot}`,
    `- projectWikiPath: ${input.projectWikiPath}`,
    "",
    "## Original approved plan (acceptance context; completion must be checked)",
    "",
    "````markdown",
    String(input.originalPlan || "").trim(),
    "````",
    "",
  ].join("\n");
}

export function createFollowUp(deps: FollowUpDeps) {
  const { repositoryDeliveryConfig, cycleDir, loadJson, execGit, pinTrustedProjectRoot, readRepositoryFollowUps } = deps;

  // Everything a follow-up run needs from the run whose partial delivery it
  // continues, or the reason it cannot start.
  async function prepareFollowUp(project: string, fromRunId: string, newDir: string) {
    const sourceRunId = cleanId(fromRunId || "", "");
    if (!sourceRunId) return { ok: false as const, error: "fromRunId_required" };
    const sourceDir = cycleDir(project, sourceRunId);
    const source: any = await loadJson(join(sourceDir, "status.json"));
    if (String(source?.phase || "") !== "closed_partial") return { ok: false as const, error: "followup_source_not_closed_partial", phase: source?.phase || null };
    // One follow-up per source: a retried or repeated request gets the linked
    // run instead of a second one working the same checkout and PR branch.
    if (source?.followUpRunId) return { ok: false as const, error: "followup_already_started", followUpRunId: source.followUpRunId };
    if (source?.outputRecovery?.reviewVerification === "incomplete") {
      return { ok: false as const, error: "followup_verification_incomplete" };
    }
    const delivery: any = source?.repositoryDelivery || {};
    const pullRequestNumber = Number(delivery?.pullRequest?.number || 0);
    const branch = String(delivery?.branch || "");
    // A follow-up that did not converge either carries the issues it was given
    // as well as the ones its own delivery opened.
    const issueNumbers = [...new Set([...(source?.followUp?.issues || []), ...(delivery?.issues || [])]
      .map((issue: any) => Number(issue?.number)).filter((n: number) => Number.isInteger(n) && n > 0))];
    if (!delivery?.ok || !pullRequestNumber || !delivery.pullRequest.url || !branch || !delivery.baseBranch || !delivery.commit) return { ok: false as const, error: "followup_source_has_no_delivery_pull_request" };
    // A recheck can produce a task after the draft's issues were created.
    // Later attempts start with the original plan, so keep these tasks in the
    // lineage even when a follow-up stops and all generic issues have closed.
    const verificationTasks = [...new Set<string>([
      ...(Array.isArray(source.followUp?.verificationTasks) ? source.followUp.verificationTasks : []),
      ...(source.verificationRecheckedAt && Array.isArray(source.verificationTasks) ? source.verificationTasks : []),
    ])];
    if (!issueNumbers.length && !verificationTasks.length) return { ok: false as const, error: "followup_source_has_no_issues" };
    const generation = Number(source?.followUp?.generation || 0) + 1;
    if (generation > repositoryDeliveryConfig.followUpMaxGenerations) {
      return { ok: false as const, error: "followup_generation_limit", generation, limit: repositoryDeliveryConfig.followUpMaxGenerations };
    }

    // The delivered checkout must still be at the commit the PR received, so
    // the follow-up builds on exactly what the PR holds.
    // A command-adapter delivery has no separate output path: it delivered from
    // its projectRoot.
    const pinned = await pinTrustedProjectRoot(String(source?.outputPath || source?.projectRoot || ""));
    if (!pinned) return { ok: false as const, error: "followup_delivered_checkout_missing" };
    const projectRoot = pinned.realPath;
    await pinned.handle.close().catch(() => null);
    const head = await execGit(["rev-parse", "HEAD"], projectRoot);
    const clean = await execGit(["status", "--porcelain"], projectRoot);
    if (!head.ok || !clean.ok) return { ok: false as const, error: "followup_delivered_checkout_unreadable" };
    if (clean.stdout.trim()) return { ok: false as const, error: "followup_delivered_checkout_dirty" };
    if (head.stdout.trim() !== delivery.commit) {
      return { ok: false as const, error: "followup_delivered_checkout_moved" };
    }

    const state = await readRepositoryFollowUps(newDir, projectRoot, issueNumbers, pullRequestNumber);
    if (!state?.ok) return { ok: false as const, error: "followup_issue_lookup_failed", detail: state?.error || null };
    const pullRequest = state.pullRequest || {};
    if (pullRequest.state !== "OPEN") return { ok: false as const, error: "followup_pull_request_not_open", pullRequest };
    if (pullRequest.number !== pullRequestNumber || pullRequest.url !== delivery.pullRequest.url ||
        pullRequest.headRefName !== branch || pullRequest.baseRefName !== delivery.baseBranch || pullRequest.isCrossRepository !== false) {
      return { ok: false as const, error: "followup_pull_request_mismatch", pullRequest };
    }
    if (String(pullRequest.headRefOid || "") !== head.stdout.trim()) {
      return { ok: false as const, error: "followup_pull_request_moved", expected: head.stdout.trim(), actual: pullRequest.headRefOid || null };
    }
    const issues = (state.issues || []).filter((issue: any) => String(issue?.state || "").toUpperCase() === "OPEN");
    if (!issues.length && !verificationTasks.length) return { ok: false as const, error: "followup_no_open_issues" };

    const originalPlan = await readTextIfExists(String(source?.followUp?.originalPlan || source?.plan || join(sourceDir, "implementation_plan.md")));
    let factory: FactoryState | undefined;
    let revision: string | undefined;
    let revisionSource: { runId: string; digest: string } | undefined;
    if (source.factory) {
      try {
        const contract = await readContract(deps.cycleRoot, source.factory);
        if (sha256(originalPlan) !== contract.specHash) throw new Error("factory_input_changed");
        if (source.factory.implementations >= contract.policy.maxImplementations) throw new Error("factory_implementation_limit");
        if (source.factory.evaluations >= contract.policy.maxEvaluations) throw new Error("factory_evaluation_limit");
        remainingTime(source.factory, contract);
        await readPreparation(deps.cycleRoot, source.factory, contract);
        // A follow-up can itself stop before finishing the private request.
        // Retain a reference to the latest reviewer instructions, never their
        // text, and verify them again before each continuation.
        revisionSource = source.factory.revisionHash
          ? { runId: sourceRunId, digest: source.factory.revisionHash }
          : source.followUp?.revisionSource;
        if (revisionSource) {
          const { runId, digest } = revisionSource;
          if (!runId || cleanId(runId) !== runId || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("factory_input_changed");
          revision = await readEvidence(join(cycleDir(project, runId), "final_validation_response.md"), digest);
        }
        factory = { ...source.factory, stage: "prepared", evaluation: undefined, decision: undefined, decisionSource: undefined,
          revisionHash: undefined, error: undefined };
      } catch (error) { return { ok: false as const, error: factoryError(error) }; }
    }
    const planText = buildFollowUpPlan({
      sourceRunId,
      pullRequestUrl: pullRequest.url,
      branch,
      projectRoot,
      projectWikiPath: String(source?.projectWikiPath || ""),
      issues,
      verificationTasks,
      revision,
      originalPlan,
    });
    return {
      ok: true as const,
      sourceDir,
      projectRoot,
      projectWikiPath: String(source?.projectWikiPath || ""),
      implementationAdapter: source?.implementationAdapter || null,
      planText,
      factory,
      followUp: {
        fromRunId: sourceRunId,
        rootRunId: String(source?.followUp?.rootRunId || sourceRunId),
        generation,
        branch,
        baseBranch: delivery.baseBranch,
        commit: head.stdout.trim(),
        pullRequest: { number: pullRequestNumber, url: pullRequest.url },
        ...(verificationTasks.length ? { verificationTasks } : {}),
        ...(revisionSource ? { revisionSource } : {}),
        issues: issues.map((issue: any) => ({ number: issue.number, title: issue.title, url: issue.url })),
        originalPlan: String(source?.followUp?.originalPlan || source?.plan || join(sourceDir, "implementation_plan.md")),
      },
    };
  }

  return { prepareFollowUp };
}
