# Supervised Factory

Use one approved functional specification when the desired behavior and
acceptance checks are clear. The cycle owns the run, limits, decisions and
repository delivery. Octopus prepares scenarios, Tangle implements and
Factory evaluates the resulting checkout. This is an opt-in alternative
to the existing implementation-plan workflow.

## Decision path

An incomplete evaluation can be repeated on the same validated output.
A failed evaluation requires a change to the work. With repository delivery
enabled, eligible revisions stay on the same PR.

```mermaid
flowchart TD
    A[Approved specification and project checks] --> B[Prepare scenarios once]
    B --> C[One supervised Tangle implementation]
    C --> D{Project checks and native review}
    D -->|Pass| E{Factory evaluation}
    D -->|Revision| P[Preserve draft PR and list remaining work]
    E -->|Incomplete| R[Hold for explicit retry]
    R -->|Same validated checkout| E
    E -->|Below target or any holdout missed| P
    E -->|Passed| F{Council required?}
    F -->|Yes| G[Council review]
    F -->|No| H{Final decision}
    G -->|Go| H
    G -->|Revise| P
    G -->|Stop| S[Hold for operator]
    H -->|Stop| S
    H -->|Revise| P
    H -->|Go| I[Deliver under repository policy]
    P -->|Approved continuation within limits| C
```

## Prerequisites

- A clean Git checkout and a separate trusted project documentation directory.
- An Octopus installation configured through `DEVELOPMENT_CYCLE_OCTOPUS_ROOT`
  with `scripts/orchestrate.sh factory-prepare` and `factory-evaluate`,
  `scripts/lib/factory-stage.py inspect`, version 1 manifests and the
  normal Tangle output handoff. Check the two
  commands with `--help`. A checkout with only the autonomous `factory`
  command cannot run this workflow. The cycle reports `factory_stages_unavailable`
  if the staged interface is missing. This check consumes no attempt and
  does not start the elapsed time allowance. If support disappears mid-run,
  the original clock continues and the same output can be evaluated when
  support returns. The cycle never substitutes a second implementation.
- Project-owned tests and a reviewed `validation.json` under
  `$DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT/<project>/`. Only trusted operators
  should edit the policy. Run project tests and implementation in an isolated
  environment appropriate for the checkout.

Start with [the example specification](../examples/greeting-spec.md) and
[the matching validation configuration](../examples/factory-validation.json).
Adapt the files to your project, including its existing test commands. Put the
specification in the project documentation directory. Give the implementer
access only to the intended code and documentation. Keep independent tests
outside the approved edit scope.

## Input and policy

Use one nonempty Markdown section for each of `## Purpose`, `## Actors`,
`## Behaviors`, `## Constraints`, `## Dependencies` and `## Acceptance`
(or `## Acceptance criteria`). Give every acceptance criterion a unique
uppercase ID such as `- [AC-1] MUST display a greeting.` At least one MUST
is required. Give each MUST a command or set a project-wide default in
`validation.json`. For example, when the project's existing test suite covers
all mandatory behaviors, this policy can be reused across specifications.

```json
{
  "commands": ["git diff --check", "npm test"],
  "factory": { "allowedPaths": ["src/"], "checks": { "*": "npm test" } }
}
```

An explicit criterion ID overrides `*`. Approval freezes the resolved mapping.
The same command runs once, even if it is also in `commands`. Each covered
criterion references that shared result. A suite pass alone cannot establish
that it exercises a specific behavior. Independent evaluation still runs.
SHOULD criteria may be assessed without a separate command. All configured
commands must pass, including any you assign to SHOULD criteria. Executable
checks come from the trusted configuration. The specification supplies text.
Use a standalone `Satisfaction Target: 0.90` line to request a higher floor.

| Field in `factory` | Default | Effect |
| --- | --- | --- |
| `allowedPaths` | Required | Exact repository-relative file names or directory prefixes ending in `/`. No globs. Existing protected and forbidden paths still apply. |
| `checks` | Required | Criterion ID to project command. `*` covers other MUSTs. Unknown IDs are rejected. Duplicate commands run once. |
| `risk` | `standard` | `low`, `standard` or `high`. High risk always requires an explicit final decision after Council. |
| `skipLowRiskCouncil` | `false` | Allow low-risk work to skip Council with complete native review and a passing specification quality score. |
| `autoAccept` | `false` | Allow an automatic go with complete review, passing specification quality, low or standard risk and no pending decision. Required Council must also pass. |
| `minimumScore` | 0.90 | The effective target is the higher of this value and the specification target, at most 1. |
| `holdoutRatio` | 0.20 | Fraction strictly between 0 and 1. Factory retains at least one visible and one reserved scenario. |
| `maxImplementations` | 2 | Includes the original launch and subsequent launches in this lineage, up to 10. |
| `maxEvaluations` | 3 | Includes failed dispatches and retries across the lineage, up to 20. |
| `maxElapsedSeconds` | 14400 | Shared elapsed time from first preparation, up to seven days. Time spent waiting for input also consumes this allowance. |
| `stageTimeoutSeconds` | 600 | Per Factory command, up to an hour, capped by remaining time. |

The specification, project commands, policy and original Git base are frozen
at approval. With `commands: "auto"`, the cycle discovers the commands in
the approved source before launching an implementation. A missing test
script fails validation. The commands still execute the delivered code,
so keep independent tests outside the edit scope. A policy edit applies
to a new run. The elapsed time allowance
limits new implementation, validation, evaluation and Council work. It does
not estimate provider charges or expire manual decisions. The usual delivery
and follow-up configuration still applies.

## Run the cycle

Start from an existing approved specification or first call `request_plan`
with `planKind=functional_specification` and `direction`. This optional step
asks the planner for one behavioral document. The run remembers the requested
kind when you record the approved document.

The lines below are calls to the `development_cycle` tool. Replace the
example paths and reuse the returned run ID.

```text
development_cycle action=record_plan project=demo planKind=functional_specification projectRoot=/project/demo projectWikiPath=/docs/demo planPath=/docs/demo/greeting-spec.md
development_cycle action=start_implementation project=demo runId=<id>
development_cycle action=reconcile project=demo runId=<id> autoRunFinalValidation=true autoRunCouncilReview=true autoFinalizeDelivery=true
```

1. `record_plan` validates the approval. There is no separate technical plan
   to generate. `start_implementation` authorizes provider work and prepares
   the specification. A quality score below 75 blocks launch. A score of
   75–84 requires Council and explicit approval.
2. A scenario copied into both partitions blocks implementation even if it
   was renumbered, recased or reformatted. This check covers textual copies.
   It cannot rule out semantic overlap. Tangle receives the approved scope
   and visible scenarios. The cycle turns off the outer approval loop and
   allows at most one native correction round
   per implementation. Factory does no implementation or correction itself.
3. Reconcile checks out no other branch. It validates the exact Tangle
   worktree, including the original base, attempt, repository, branch, all
   changed paths and non-ignored untracked files. Mechanical tests run there
   before evaluation. The cycle uses Factory's `inspect` before and after the
   tests so the evaluator checks the same file bytes. Stop background writers
   before handing the worktree to Factory. Each criterion records its check
   index and result.
   A completed native review needs a readable verifier report. Confirmed or
   disputed blocking findings become draft tasks even when the verifier
   finished successfully. A claimed review with a missing report blocks
   acceptance. If Tangle declares no review at all, Council and explicit
   approval are required even for low-risk work.
4. `evaluate_factory` uses the frozen split. The cycle checks the receipt,
   the checkout fingerprint, all scenario IDs and the weighted score
   (40% behavior, 20% constraints, 25% holdouts, 15% quality). A score below
   target or **any** partial or failed holdout requires revision. When the
   reviewer cites an approved criterion at the start of its evidence, the
   follow-up issue names that criterion. The next attempt receives the
   original approved specification. Test inputs and verdict text stay private.
   Without a matching ID the issue requests a general specification review.
5. Council reviews the cumulative diff when required. An explicit decision
   uses `request_final_validation` then `record_final_validation` with
   `validationText` starting with `go`, `revise` or `stop`. Use
   `finalize_delivery` for a local terminal decision when repository delivery
   is disabled. A go follows the configured repository delivery policy.
   Enabling automatic acceptance alone does not publish to a repository.

For manual supervision, turn off automatic final steps in the run driver,
use `reconcile` to collect the output and call `run_final_validation` then
`evaluate_factory`. If Council is required, use `reconcile` with
`autoRunCouncilReview=true`. The driver or a caller can request all three
automatic steps. `autoRunFinalValidation` includes evaluation after the
mechanical checks. `autoFinalizeDelivery` cannot override an approval hold.

## Recovery

| Situation | Next action |
| --- | --- |
| Stage unavailable | Restore the staged interface, then repeat `start_implementation` or `evaluate_factory` for the step that was held. |
| Specification rejected | Inspect `status.factory.error` and approve a revised specification in a new run. Preparation is limited to two dispatches per run. |
| Incomplete native review | Complete the original verifier report, then run `run_final_validation` again. An interrupted attempt already preserved on a draft uses `recheck_verification` as described below. |
| Missing, truncated or inconsistent evaluation | Fix the interruption and explicitly retry `evaluate_factory` on unchanged output. The implementation and split are reused. |
| Checkout changed after validation | Run `run_final_validation` again on the same attempt, then repeat evaluation and any required review. Previous approval evidence is invalid. |
| Out-of-scope change | Inspect the stopped worktree. Even a draft cannot publish an unauthorized path, including a removed path in an earlier commit. |
| Inconclusive Council | Reconcile once more with Council enabled. After two inconclusive reviews or a configuration hold, the driver pauses. Use `finalize_delivery` to preserve an eligible draft with an outstanding review task, then explicitly continue once the problem is resolved. |
| Failed test, failed holdout or Council revision | Preserve the partial PR and address open issues with `start_followup`. Automatic continuation requires the normal follow-up policy and remaining budget. A manual stop stays stopped. |
| Budget exhausted | Use `finalize_delivery` to preserve eligible work as a draft after an evaluation failure. An exhausted evaluation budget also blocks starting another implementation. Approval of a new run is a separate decision. |

See [partial delivery and continuation](partial-delivery-recovery.md) for
verification holds. A follow-up keeps the original specification, split,
base, limits and draft PR. It includes open issues and any verified tasks
retained by a verification recheck. The latest private revision instructions
remain available after another interruption. Each continuation checks the
original response digest before including the instructions in the prompt.
There is no second Council correction loop or manual `record_delivery` bypass.

## Evidence and isolation

`status.factory` exposes stage, counters, hashes, summary and decision.
`validation_result.json` records mechanical evidence and `factory_result.json`
records the functional result. Raw scenarios and evaluator output stay under
`$DEVELOPMENT_CYCLE_STATE_ROOT/factory/` outside the run directory and the
worktrees. They are excluded from implementation prompts, review packs and
issue text. Separate files avoid accidental disclosure. Use filesystem
isolation to prevent an implementer running as the same user from reading
them directly. A digest detects changes to stored evidence. It does not
turn a model verdict into proof that the software works.

## Offline verification

Run `npm test` for the standard fixtures. With a checkout containing the staged
interface, set `DEVELOPMENT_CYCLE_TEST_OCTOPUS_ROOT` to its absolute path
and run `npm run build` followed by `node --test tests/supervised-factory.test.mjs`.
The optional test runs the native scenario and scoring functions against a
real Git worktree with deterministic provider responses and no API calls.
