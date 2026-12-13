# Partial delivery and continuation

A failed process does not establish that no implementation exists. Before
publishing a terminal Octopus attempt, the cycle inventories its exact attempt
manifest, linked repository, checked-out branch, captured source commit, current
commit and dirty/untracked work. A source checkout that advanced independently
does not turn a pristine attempt into progress. Missing, unrelated, mismatched
or pristine output is held with diagnostic evidence in `outputRecovery`.

When repository delivery is enabled, stopped, failed and review-infrastructure
attempts with verified progress can publish a **partial draft PR**. The cycle verifies
artifact identity here. Product acceptance remains pending. The sensitive-path
check covers dirty files and every commit since the captured baseline, including
merged histories and paths renamed or removed before delivery. Active providers still
writing outside the observed tree block publication, including explicit
`finalize_delivery`. No clean, reset, forced push or automatic merge is part of
partial preservation. A previously queued auto-merge is disabled.

The command adapter records its initial Git commit before the first launch.
Retries and corrections retain that starting point. For an older run or a
checkout without an initial commit, the GitHub runner checks every commit
that is not already tracked on `origin`. If no remote references are
available, it checks the full history.

The draft links the remaining work through issues:

- Verified remaining review findings each become an issue, without a twelve-item
  cap. Long findings receive distinct stable titles. If a stop occurs after
  verification and before the correction summary, recovery reads the verified
  findings directly from that attempt's manifest and report.
- When concrete verified residue is unavailable, issues require comparing the
  branch against every approved acceptance criterion, completing missing scope,
  recording mechanical validation, and completing independent review as needed.
- An incomplete verifier result is unfinished validation. Its candidates are not
  published as confirmed product defects.
- An interrupted command runner without a native report gets one task to
  finish and validate the approved work. Its runner logs remain private.
- The publisher records issue identities after each successful creation. A later
  operation can fail without the next publication duplicating those issues.

## What retry means

`start_followup` reads the PR and its issues again. Only still-open issues become
tasks, with their complete acceptance criteria. It checks that the preserved
checkout is clean and exactly matches the open PR head. It keeps the existing
implementation, uses the original approved plan as acceptance context, and
pushes new commits to the **same PR branch, fast-forward only**. It does not
assume that the interrupted run implemented the whole original plan.

The GitHub runner looks up the original PR by number and checks its URL,
head branch, base branch, repository and commit before pushing. It checks
again before updating the PR. A renamed or reused branch stops delivery.
For an older draft with no recorded base in the PR result, recovery reads
the initial publication request for that PR. A change to the default branch
does not redirect a continuation. If the original target is unavailable,
restore the matching delivery record before continuing.

Both explicit and automatic continuations stay blocked while independent
verification is incomplete. A pending verifier, an incomplete findings
document or an unverified finding takes precedence over a missing or
contradictory manifest verdict. A manifest that claims completion needs a
readable report with a verifier verdict for every finding. A missing file,
an absent report path or legacy findings with no verdict keep the hold in
place. An older attempt which never declared verification and supplied no
report remains unknown and receives an independent review task.

After independent verification finishes on the unchanged draft, call
`recheck_verification` with the original project and run ID. It checks the
current attempt's completed review manifest, the referenced findings
document under the trusted results directory, the clean checkout and the
live PR identity and head. Closing an issue alone cannot release the hold.
A successful refresh leaves the run in `closed_partial` and records
`verification_recheck.json`. The refresh saves confirmed blocking findings
and disputed findings as tasks, including locations and details. Dismissed
findings and nits are excluded. Explicit `start_followup` adds the saved tasks
to the open issues on that draft. A verified task can remain after a generic
review issue was closed. Later partial deliveries retain those tasks across
generations, once per distinct task. Check against the current branch and
keep any fixes already made. No automatic launch or extra remote write occurs
during recheck.

Eligible failed implementations and review non-convergence can use the existing
automatic follow-up policy. `DEVELOPMENT_CYCLE_FOLLOWUP_AUTO_START=false` disables
it; `DEVELOPMENT_CYCLE_FOLLOWUP_MAX_GENERATIONS` bounds it (default two). Exhausting
the limit leaves the PR and issues visible for an operator decision.

| Condition | Continuation |
| --- | --- |
| Preserved progress and actionable unfinished work | Continue open issues on the same PR when policy allows |
| Manual stop | Preserve the draft; an explicit continuation is required |
| Authentication, quota, runtime or other policy blocker | Preserve progress; resolve the blocker before authorizing another attempt |
| Incomplete independent verification | Preserve the draft and validation issue; fix review infrastructure before continuation |
| PR head moved or checkout changed | Hold instead of overwriting someone else's work |

The dedicated `resume_finalization` path remains available for an eligible review
infrastructure failure after its partial PR is published. It revalidates the
same attempt, requires fresh mechanical validation and independent final review,
and retains the recovery audit. It does not relaunch implementation.
Fresh acceptance targets the existing draft and its issues. The earlier
partial classification remains in the audit history.

A continuation reaches successful delivery only through the normal fresh
validation and review gates. The runner then marks the draft ready; configured
successful-delivery merge policy applies. A partial PR never qualifies for
automatic merge merely because preserving it succeeded.

## Upgrading existing runs

A command-adapter run from v0.2.1 can continue from its existing checkout.
Keep the state directory, project documentation, delivery configuration and
checkout together across the upgrade. Inspect the run with `status` before
calling `reconcile`. A delivered draft needs open work items to continue.

Octopus sessions created by the v0.2.1 tag predate attempt IDs. If recovery
reports `octopus_attempt_id_missing`, inspect and preserve the original
worktree separately. The cycle never guesses which checkout to publish.
After checking the old work, explicitly start a new implementation in the
same failed run if appropriate. It uses the original plan, produces an
identified attempt and can use the normal draft and verification workflow.
Sessions with an existing persisted attempt ID can recover directly.

To test both upgrade paths, build the v0.2.1 tag and the pre-change main
revision in separate directories. Set `DEVELOPMENT_CYCLE_TEST_STABLE_PLUGIN`
and `DEVELOPMENT_CYCLE_TEST_PREVIOUS_PLUGIN` to the respective absolute
`dist/index.js` paths. Run `npm run build` and
`node --test tests/octopus-failure-delivery.test.mjs` in the upgraded checkout.
The tests use disposable Git repositories and a local repository adapter.
