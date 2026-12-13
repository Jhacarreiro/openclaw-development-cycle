# Configuration

Configuration is read from environment variables when the plugin loads, except for the Gateway connection settings noted below, which are read when notifications are delivered. Empty values are treated as unset.

## Core paths

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_STATE_ROOT` | `$HOME/.openclaw/development-cycle` | Durable run state and artifacts. |
| `DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT` | `<state-root>/projects` | Per-project documentation root. |
| `DEVELOPMENT_CYCLE_PROJECT_DOCS_GIT_ROOT` | empty | Optional Git checkout containing project documentation. Enables scoped plan commits. |

`projectRoot` is always the source checkout. `projectWikiPath` is the tool parameter for the project documentation directory; it must not be used as the source checkout.

## Event history

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_EVENT_LOG_MAX_BYTES` | `8388608` (8 MiB) | Rotate audit JSONL files before the next event exceeds this size. A single larger event is kept intact. |
| `DEVELOPMENT_CYCLE_EVENT_LOG_ARCHIVES_TO_KEEP` | `0` | Number of completed compressed archives to retain per event file. `0` preserves every archive. A positive value explicitly enables deletion of older archives. Invalid values stop plugin loading. |

Rotation serializes writers sharing a state directory and compresses old events into `event-archives/<event-file>/<timestamp>-<id>.jsonl.gz` next to the current log. Run status, validation evidence and notification jobs remain intact. Interrupted compression leaves a readable `.jsonl` archive, which automatic retention never deletes. The plugin does not remove run directories or attempt artifacts.

Archive retention is applied at the next rotation. Choose a finite count only after defining a backup policy for audit history. Defaults preserve all events, so total storage still grows with the number of runs; monitor free space, back up closed runs, and remove old run directories only while the plugin and supervisor are stopped and no notification job refers to them. Restore a backup to its original state-root path before resuming or inspecting artifact paths.

## Implementation adapter

The command adapter is the portable default.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_IMPLEMENTATION_ADAPTER` | `command` | `command` or `octopus`. |
| `DEVELOPMENT_CYCLE_IMPLEMENTATION_COMMAND` | empty | Absolute executable path for the command adapter. |
| `DEVELOPMENT_CYCLE_IMPLEMENTATION_ARGS_JSON` | `[]` | JSON array of fixed string arguments placed before the request path. |
| `DEVELOPMENT_CYCLE_OCTOPUS_ROOT` | empty | Root of an optional Octopus checkout. |
| `DEVELOPMENT_CYCLE_OCTOPUS_SANDBOX` | `danger-full-access` | Codex sandbox value passed by the Octopus adapter. |
| `DEVELOPMENT_CYCLE_OCTOPUS_CONTEXT_BUDGET` | `64000` | Prompt budget in tokens passed to Octopus as `OCTOPUS_CONTEXT_BUDGET` for implementation launches and council reviews. Octopus's own default (12000) makes it truncate planning prompts; it still caps the budget at each known model's context window. |
| `DEVELOPMENT_CYCLE_OCTOPUS_CORRECTION_ROUNDS` | `3` | Maximum Octopus review/correction rounds per implementation launch, passed as `OCTOPUS_TANGLE_CORRECTION_HARD_CAP` (Octopus defaults to 10). When review still has blocking findings at the cap, the cycle delivers the partial output and opens one follow-up issue per remaining finding. |
| `DEVELOPMENT_CYCLE_OCTOPUS_WRITE_SCOPE_MODE` | `adaptive` | Tangle write-scope policy: `adaptive` or `strict`. |
| `DEVELOPMENT_CYCLE_CODEX_APP_SERVER_PREFIX` | empty | JSON array of strings placed before the Codex app-server command by the Codex bridge, to run the app-server in a sandbox such as bwrap. The bridge still reads OpenClaw's login outside it. The prefix must take its descendants down when it is killed (for bwrap, `--unshare-pid` or `--die-with-parent`). See [Codex app-server sandbox](adapters.md#codex-app-server-sandbox). |
| `DEVELOPMENT_CYCLE_LOOP_UNTIL_APPROVED` | `true` | Retry failed Octopus subtasks until the configured quality retry limit is reached. Set `false` only for deliberate one-shot runs. |

Example command adapter:

```bash
export DEVELOPMENT_CYCLE_IMPLEMENTATION_ADAPTER=command
export DEVELOPMENT_CYCLE_IMPLEMENTATION_COMMAND=/opt/dev-runner/bin/implement
export DEVELOPMENT_CYCLE_IMPLEMENTATION_ARGS_JSON='["--format","json"]'
```

Example Octopus adapter:

```bash
export DEVELOPMENT_CYCLE_IMPLEMENTATION_ADAPTER=octopus
export DEVELOPMENT_CYCLE_OCTOPUS_ROOT=$HOME/src/claude-octopus
```

No additional Codex OAuth variable is required for the Octopus adapter. Codex seats reuse the OpenClaw `openai` OAuth profile at launch time through the owned bridge without provider discovery and do not require a persistent `CODEX_HOME/auth.json`.

A tool call may override the configured adapter with `implementationAdapter` and the adapter subcommand with `implementationCommand`.

See [Implementation adapters](adapters.md).

## Functional acceptance

For Octopus functional specifications, put a `factory` object alongside
`commands` in the trusted project `validation.json`. Its `allowedPaths`
and `checks` are required. For a shared project suite use `"checks": {"*": "npm test"}`.
Explicit checks override that default for their criterion. The cycle freezes
the resolved checks at approval. To
use automatic acceptance, opt in with `autoAccept` and allow automatic
final steps. Publication and merging remain separate repository settings.
See [Supervised Factory](supervised-factory.md) for staged interface
requirements, examples, risk levels, budgets and recovery.

## Repository delivery adapter

Repository delivery is opt-in and disabled by default. The core lifecycle writes a durable `repository_delivery_request.json`, then invokes a configured adapter. This keeps forge-specific behavior out of the development-cycle core.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ENABLED` | `false` | Allow `finalize_delivery` to publish repository state. |
| `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_COMMAND` | empty | Executable for the repository-delivery adapter. |
| `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ARGS_JSON` | `[]` | Fixed arguments placed before the request JSON path. |
| `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_AUTO_MERGE_SUCCESSFUL` | `true` | Ask the adapter to auto-merge successful deliveries after repository checks permit it. |
| `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_BASE_BRANCH` | `main` | Default base branch for delivery PRs. |
| `DEVELOPMENT_CYCLE_FOLLOWUP_AUTO_START` | `true` | When review does not converge and the partial delivery opens follow-up issues, start a follow-up run on the delivery PR branch automatically. |
| `DEVELOPMENT_CYCLE_FOLLOWUP_MAX_GENERATIONS` | `2` | Follow-up runs allowed after the first run before the open issues are left for an operator. |
| `DEVELOPMENT_CYCLE_RUN_DRIVER_ENABLED` | `true` | Run a plugin service that reconciles each project's latest open run at gateway start and on an interval: recovery, repository delivery reconciliation and follow-up runs. |
| `DEVELOPMENT_CYCLE_RUN_DRIVER_AUTO_FINAL_STEPS` | `true` | Let the run driver also stop stalled attempts, run final validation and council review, and deliver a council-validated run. Final validation executes the delivered checkout's test and check scripts on the host with the plugin's privileges, as the implementation orchestrator already does; set `false` where implementation output is not trusted to that degree and validate explicitly. |
| `DEVELOPMENT_CYCLE_RUN_DRIVER_INTERVAL_SECONDS` | `120` | Seconds between run driver passes, at most 86400. |
| `DEVELOPMENT_CYCLE_RUN_DRIVER_MAX_IDLE_HOURS` | `24` | A run whose status has not changed for longer than this is left for an operator. |

`finalize_delivery` classifies the outcome from the recorded phase.
A successful outcome requires an accepted run. An explicit request for
success cannot upgrade a failed attempt. Invalid output stays unpublished.

| Outcome | Local delivery (default) | Bundled GitHub publisher |
| --- | --- | --- |
| Partial | `closed_partial` | Preserve eligible work in a draft PR and open issues for remaining findings. |
| Success | `closed_success` | Publish for review or request automatic merge when policy allows it. |

For a published success, `reconcile` reads the PR status and changes
`delivery_published` to `merged` once GitHub confirms the merge.

### GitHub delivery

The bundled `scripts/github-delivery-runner.mjs` requires Git, the GitHub CLI
and an `origin` remote for the intended repository. Supply `GH_TOKEN` through
the trusted runtime. Use a feature branch. The adapter refuses publication
from `main` and `master`, runs `git diff --check` and checks file names in
the working tree and the history selected for publication.

Before updating an existing partial PR, the publisher confirms its draft
state and disables any queued automatic merge. A failed or ambiguous PR
lookup stops publication. Check GitHub access and the recorded PR, branch,
base and commit before retrying. A successful continuation marks the same
draft ready for review and links the issues it resolves for closure on merge.

The example below enables publication and leaves merging to a reviewer.
Set `DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_AUTO_MERGE_SUCCESSFUL` to
`true` to request automatic merge for eligible successful deliveries.
The follow-up setting controls whether to start another implementation.

```bash
export DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ENABLED=true
export DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_COMMAND=node
export DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ARGS_JSON='["/opt/openclaw-development-cycle/scripts/github-delivery-runner.mjs"]'
export DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_AUTO_MERGE_SUCCESSFUL=false
export DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_BASE_BRANCH=main
```

## Run-end command

An optional command the cycle runs once when a run closes (`merged`, `closed_success`, `closed_partial` or `closed_invalid`). It receives the run directory as its last argument and runs with that directory as its working directory, in the background, so closing a run never waits on it. `run_end_command.json` in the run directory records the request as `pending` before the command starts and its outcome (`finished`, exit code and output excerpts) when it ends; a failure is recorded there and does not change the run's state. When the gateway starts, every command still `pending` (for example one interrupted by a restart) runs again if its run is closed, so the command runs at least once per closed run and should be safe to repeat. The request is written just before the closing status, so a stop between the two writes cannot lose it. A finished command, successful or not, is not repeated. While a command runs, the run holds a `run_end_command.claim` file, so gateways sharing the state root never run the same command at the same time. The command is stopped at its time limit even if the gateway that started it dies, so a claim records its own expiry, that limit plus a minute from when it was made; only after it is it taken over, and a command that found a live claim tries again when it expires. The command runs with the plugin's environment and file access, like the repository-delivery adapter, so configure only a command you trust with that.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_RUN_END_COMMAND` | empty | Executable to run when a run closes. Empty turns it off. |
| `DEVELOPMENT_CYCLE_RUN_END_ARGS_JSON` | `[]` | Fixed arguments placed before the run directory. |
| `DEVELOPMENT_CYCLE_RUN_END_TIMEOUT_SECONDS` | `300` | Time limit for one call. |

For example, to keep a decision map with every run, using the `map-run.mjs` script from a separate decision-map tool:

```bash
export DEVELOPMENT_CYCLE_RUN_END_COMMAND=node
export DEVELOPMENT_CYCLE_RUN_END_ARGS_JSON="[\"/path/to/decision-map/map-run.mjs\",\"--adapter\",\"$HOME/.claude-octopus\"]"
```

## Runner

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_PATH` | packaged `runner-supervisor.py` | Persistent Python subreaper supervisor. |
| `DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_SOCKET` | system temp directory | Unix socket used by the supervisor. |
| `DEVELOPMENT_CYCLE_HEARTBEAT_INTERVAL_SECONDS` | `30` | Heartbeat interval for supervised runs. |
| `DEVELOPMENT_CYCLE_DEFAULT_TIMEOUT_SECONDS` | `0` | Default implementation timeout. `0` delegates timeout policy to the implementation orchestrator. |

## OpenClaw notifications

Notifications are disabled unless explicitly enabled. Both a channel and target are required. Delivery invokes the `message` tool with action `send` through the running OpenClaw Gateway's `/tools/invoke` endpoint.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED` | `false` | Enable lifecycle messages. |
| `DEVELOPMENT_CYCLE_NOTIFICATION_CHANNEL` | empty | Channel configured in the Gateway and supported by its `message` tool. |
| `DEVELOPMENT_CYCLE_NOTIFICATION_TARGET` | empty | Channel-specific destination. |
| `DEVELOPMENT_CYCLE_NOTIFICATION_ACCOUNT` | empty | Optional OpenClaw channel account id. |
| `DEVELOPMENT_CYCLE_NOTIFICATION_DELIVERY_JSON` | empty | Optional JSON parsed into the message tool's structured `delivery` argument. Invalid JSON is rejected before queueing. |

Gateway connection settings are read when each queued notification is delivered:

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_GATEWAY_URL` | `OPENCLAW_GATEWAY_URL` or `http://127.0.0.1:18789` | Base URL of the Gateway used for notifications. Takes precedence over `OPENCLAW_GATEWAY_URL`. |
| `OPENCLAW_GATEWAY_URL` | `http://127.0.0.1:18789` | Fallback Gateway base URL when `DEVELOPMENT_CYCLE_GATEWAY_URL` is unset. |
| `OPENCLAW_GATEWAY_TOKEN` | empty | Bearer token sent to the Gateway when set. Must match the Gateway's authentication configuration. |

Messages are persisted under `<state-root>/notification-outbox/`, queued while Development Cycle actions are active, and drained after the active-action count reaches zero. Startup and a 30-second scan recover pending jobs. Delivery retries up to five times with exponential backoff (capped at five minutes); exhausted jobs are retained with `failed: true` and `lastResult`. Gateway delivery failures are recorded without failing the lifecycle action; phase notification results are appended to `phase_notification_events.jsonl`. Recovery provides at least once delivery, so a crash between sending and acknowledgement may cause a duplicate. Gateway tokens are read at delivery time and are not stored in jobs.

The runner supervisor uses the same Gateway URL precedence for its best-effort exit callback. It receives the current connection settings when each runner is launched and sends the callback after cleaning that runner's session.

Per-call values take precedence:

```text
notify
notificationChannel
notificationTarget
notificationAccount
notificationDeliveryJson
notificationDryRun
```

Example:

```bash
export DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED=true
export DEVELOPMENT_CYCLE_NOTIFICATION_CHANNEL=slack
export DEVELOPMENT_CYCLE_NOTIFICATION_TARGET='channel:C0123456789'
```

Targets are examples only. Use destinations that exist in your OpenClaw configuration.

## Optional external gate

Manual planning and final validation do not require an external service. A compatible notice endpoint can be configured to signal an external planning or validation gate.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_EXTERNAL_GATE_URL` | empty | Base URL of a compatible notice API. |
| `DEVELOPMENT_CYCLE_EXTERNAL_GATE_SECRET_PATH` | empty | Env-style file containing `EXTERNAL_GATE_TOKEN` and optionally `EXTERNAL_GATE_URL`. |

When either setting is missing, notices are skipped. A tool call may also set `notifyExternalGate=false`.

## Optional observer

The observer is disabled by default. Enabling it requires a compatible process-observation helper and lifecycle hook.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVELOPMENT_CYCLE_OBSERVER_ENABLED` | `false` | Enable observer integration. |
| `DEVELOPMENT_CYCLE_OBSERVER_ADAPTER_ROOT` | empty | Root used to derive helper paths. |
| `DEVELOPMENT_CYCLE_OBSERVER_HELPER_PATH` | derived or empty | Process observation helper. |
| `DEVELOPMENT_CYCLE_OBSERVER_AGENT_HOOK_PATH` | derived or empty | Agent lifecycle hook. |
| `DEVELOPMENT_CYCLE_OBSERVER_HOOK_LOG_PATH` | derived or empty | Hook log path. |
| `DEVELOPMENT_CYCLE_OBSERVER_SESSIONS_ROOT` | derived or empty | Observer session storage. |
| `DEVELOPMENT_CYCLE_OBSERVER_BASE_URL` | empty | Optional observer UI/API base URL. |
| `DEVELOPMENT_CYCLE_OBSERVER_REPOSITORY` | empty | Repository metadata. |
| `DEVELOPMENT_CYCLE_OBSERVER_BRANCH` | empty | Branch metadata. |
| `DEVELOPMENT_CYCLE_OBSERVER_RUNTIME` | `external` | Runtime label. |
| `DEVELOPMENT_CYCLE_OBSERVER_OWNER` | empty | Operator or team label. |

## Parsing rules

Boolean values accept `1`, `true`, `yes`, or `on`, and `0`, `false`, `no`, or `off`, case-insensitively. Positive integers fall back to defaults when invalid. `DEVELOPMENT_CYCLE_IMPLEMENTATION_ARGS_JSON` must be a JSON array containing only strings; invalid input becomes an empty array.


### Contextual reads for Octopus

`DEVELOPMENT_CYCLE_OCTOPUS_READ_SCOPE_MODE` defaults to `contextual`; `strict`
keeps repository-relative reads only. Invalid values are rejected. Implementation
and correction launches can select `readScopeMode: "strict"` or `"contextual"`.

The adapter passes `OCTOPUS_TANGLE_READ_SCOPE_MODE` and
`OCTOPUS_TANGLE_CONTEXTUAL_READ_ROOTS` from validated launch metadata: project
root, project documentation root, this run-specific handoff directory, approved
plan, request and prompt files. File entries never grant their parent directories.
Task prose and inherited read-root environment variables cannot expand the list.

This requires an Octopus revision supporting contextual reads. External read
grants never authorize writing. Known secret/auth paths and symlink escapes are
rejected. This is declaration validation and guidance, not OS sandboxing or
complete secret isolation in full-access execution.
