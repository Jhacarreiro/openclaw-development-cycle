import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const run = promisify(execFile);
const cwd = fileURLToPath(new URL("..", import.meta.url));
const json = async file => JSON.parse(await readFile(file, "utf8"));

test("the npm package contains its documented delivery adapter and runtime helpers", { skip: !process.env.npm_execpath }, async t => {
  const root = await mkdtemp(join(tmpdir(), "dc-packed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stdout } = await run(process.execPath, [process.env.npm_execpath, "pack", "--offline", "--json", "--ignore-scripts", "--pack-destination", root],
    { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  const [packed] = JSON.parse(stdout);
  const files = new Set(packed.files.map(file => file.path));
  for (const path of ["scripts/github-delivery-runner.mjs", "runner-supervisor.py", "bin/bounded-log.py", "dist/runtime/notifications.js", "dist/runtime/processes.js", "dist/runtime/validation-evidence.js"]) assert.ok(files.has(path), `missing packaged file: ${path}`);

  await t.test("the shipped command supervisor and publisher reject removed files in initial history", { skip: process.platform !== "linux" }, async t => {
    await run("tar", ["-xzf", packed.filename], { cwd: root });
    const pkg = join(root, "package");
    await symlink(join(cwd, "node_modules"), join(pkg, "node_modules"), "dir");
    const projectRoot = join(root, "project");
    const projectWikiPath = join(root, "docs", "sample");
    const home = join(root, "home");
    for (const path of [projectRoot, projectWikiPath, home]) await mkdir(path, { recursive: true });
    const git = async (...args) => (await run("git", args, { cwd: projectRoot, env: { HOME: home, PATH: process.env.PATH } })).stdout.trim();
    await git("init", "-b", "docs/guide");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.invalid");
    await git("commit", "--allow-empty", "-m", "approved base");
    const base = await git("rev-parse", "HEAD");
    assert.equal(await git("remote"), "");
    const command = join(root, "work.sh");
    await writeFile(command, `#!/bin/sh
set -eu
echo "EXAMPLE=fixture" > .env
git add .env
git commit -qm "temporary test input"
git rm -q .env
echo "Guide" > guide.md
git add guide.md
git commit -qm "partial guide"
exit 8
`, { mode: 0o755 });
    const script = join(pkg, "runner-supervisor.py");
    const socket = join(root, "supervisor.sock");
    const env = {
      HOME: home, PATH: process.env.PATH, DEVELOPMENT_CYCLE_STATE_ROOT: join(root, "state"),
      DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT: join(root, "docs"), DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED: "false",
      DEVELOPMENT_CYCLE_OBSERVER_ENABLED: "false", DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ENABLED: "true",
      DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_COMMAND: process.execPath,
      DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_ARGS_JSON: JSON.stringify([join(pkg, "scripts/github-delivery-runner.mjs")]),
      DEVELOPMENT_CYCLE_REPOSITORY_DELIVERY_AUTO_MERGE_SUCCESSFUL: "false", DEVELOPMENT_CYCLE_FOLLOWUP_AUTO_START: "false",
      DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_PATH: script, DEVELOPMENT_CYCLE_RUNNER_SUPERVISOR_SOCKET: socket,
      DEVELOPMENT_CYCLE_IMPLEMENTATION_ADAPTER: "command", DEVELOPMENT_CYCLE_IMPLEMENTATION_COMMAND: command,
    };
    const supervisor = spawn("python3", [script, "--socket", socket, "serve"], { env, stdio: "ignore" });
    const exited = once(supervisor, "exit");
    const previous = process.env;
    t.after(async () => {
      process.env = previous;
      supervisor.kill("SIGTERM");
      await exited;
    });
    for (let n = 0; n < 200 && !await access(socket).then(() => true, () => false); n++) await sleep(50);
    await access(socket);
    process.env = { ...env };
    const { default: plugin } = await import(join(pkg, "dist/index.js"));
    let tool;
    plugin.register({ pluginConfig: {}, registerTool(value) { tool = value; } });
    const invoke = async (action, params = {}) => {
      const result = await tool.execute(action, { action, project: "sample", runId: "once", notify: false, notifyMain: false, ...params });
      return result.details ?? result;
    };
    const approval = await invoke("record_plan", { projectRoot, projectWikiPath, planText: `# Implementation plan

## Ordered implementation tasks
- Write guide.md and remove the temporary test fixture.
## Validation checks
- Verify only guide.md remains in the final tree.
## Stop conditions
- Stop before publication.
## Expected artifacts
- guide.md
## Project paths
- projectRoot: ${projectRoot}
- projectWikiPath: ${projectWikiPath}
` });
    assert.equal(approval.ok, true, approval.error);
    const start = await invoke("start_implementation");
    assert.equal(start.ok, true, start.error);
    let status = await json(start.directImplementationStatus);
    assert.equal(status.runnerSupervisorPid, supervisor.pid);
    for (let n = 0; n < 300 && status.launchState !== "exited"; n++) {
      await sleep(50);
      status = await json(start.directImplementationStatus);
    }
    assert.equal(status.exitCode, 8);
    assert.equal(await git("rev-list", "--count", base + "..HEAD"), "2");
    assert.equal(await git("diff", "--name-only", base), "guide.md");
    assert.equal(await git("status", "--porcelain"), "");
    const result = await invoke("reconcile", { autoStopStalled: false });
    const request = await json(join(start.dir, "repository_delivery_request.json"));
    const delivery = await json(join(start.dir, "repository_delivery.json"));
    assert.equal(request.preservedBaseline, base);
    assert.equal(request.classification, "partial");
    assert.equal(delivery.ok, false);
    assert.match(delivery.stderr, /refusing_sensitive_paths:\.env/);
    assert.equal(result.status.phase, "repository_delivery_failed");
    t.diagnostic("Packaged initial delivery refused before push, exit 8, two commits, only guide.md in the net diff.");
  });
});
