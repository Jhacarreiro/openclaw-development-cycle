import assert from "node:assert/strict";
import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanId } from "../dist/core/ids.js";

test("request_plan uses canonical paths", async (t) => {
  const root = join(tmpdir(), `development-cycle-run-path-${process.pid}-${Date.now()}`);
  t.after(() => rm(root, { recursive: true, force: true }));

  process.env.DEVELOPMENT_CYCLE_STATE_ROOT = join(root, "state");
  process.env.DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT = join(root, "docs");
  process.env.DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED = "false";
  process.env.DEVELOPMENT_CYCLE_OBSERVER_ENABLED = "false";

  const { default: plugin } = await import(`../dist/index.js?runpath=${Date.now()}`);
  let registered;
  plugin.register({
    pluginConfig: {},
    registerTool(tool) {
      registered = tool;
    },
  });

  const planned = await registered.execute(
    "run-path-fresh",
    { action: "request_plan", project: "Project / One", projectRoot: process.cwd() },
    undefined,
    undefined,
  );
  assert.equal(planned.details.ok, true);
  const canonicalProject = cleanId("Project / One");
  assert.equal(planned.details.project, canonicalProject);
  assert.equal(planned.details.dir, join(root, "state", "runs", canonicalProject, planned.details.runId));
  assert.notEqual(canonicalProject, "Project-One");
  await access(planned.details.planRequest);
  const planRequest = await readFile(planned.details.planRequest, "utf8");
  assert.match(planRequest, /Development plan request/);
});

test("project-level status discovers a valid run whose id contains .lock", async (t) => {
  const root = join(tmpdir(), `development-cycle-lock-name-${process.pid}-${Date.now()}`);
  t.after(() => rm(root, { recursive: true, force: true }));

  process.env.DEVELOPMENT_CYCLE_STATE_ROOT = join(root, "state");
  process.env.DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT = join(root, "docs");
  process.env.DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED = "false";
  process.env.DEVELOPMENT_CYCLE_OBSERVER_ENABLED = "false";

  const project = "foo.lock";
  const projectDir = join(root, "state", "runs", project);
  const runId = "foo.lock-20260904120000000-abc123";
  const runDir = join(projectDir, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "status.json"), `${JSON.stringify({ phase: "planned", createdAt: new Date().toISOString(), project, runId }, null, 2)}\n`);

  const controlDir = join(projectDir, "newer.lock");
  await mkdir(controlDir, { recursive: true });

  const { default: plugin } = await import(`../dist/index.js?lockname=${Date.now()}`);
  let registered;
  plugin.register({ pluginConfig: {}, registerTool(tool) { registered = tool; } });

  const status = await registered.execute(
    "lock-name-status",
    { action: "status", project },
    undefined,
    undefined,
  );

  assert.equal(status.details.ok, true, JSON.stringify(status.details));
  assert.equal(status.details.runId, runId);
  assert.equal(status.details.dir, runDir);
  assert.equal(status.details.status.phase, "planned");
});

test("project-level status ignores a symlinked candidate project during latest-run discovery", async (t) => {
  const root = join(tmpdir(), `development-cycle-latest-symlink-${process.pid}-${Date.now()}`);
  const outside = join(tmpdir(), `development-cycle-latest-symlink-outside-${process.pid}-${Date.now()}`);
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));

  process.env.DEVELOPMENT_CYCLE_STATE_ROOT = join(root, "state");
  process.env.DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT = join(root, "docs");
  process.env.DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED = "false";
  process.env.DEVELOPMENT_CYCLE_OBSERVER_ENABLED = "false";

  const project = "symlink-project";
  const outsideRun = join(outside, "run-20260904120000000-abc123");
  await mkdir(outsideRun, { recursive: true });
  await writeFile(
    join(outsideRun, "status.json"),
    `${JSON.stringify({ phase: "planned", createdAt: new Date().toISOString(), project, runId: "run-20260904120000000-abc123" }, null, 2)}\n`,
  );
  await mkdir(join(root, "state", "runs"), { recursive: true });
  await symlink(outside, join(root, "state", "runs", project), "dir");

  const { default: plugin } = await import(`../dist/index.js?latest-symlink=${Date.now()}`);
  let registered;
  plugin.register({ pluginConfig: {}, registerTool(tool) { registered = tool; } });

  const status = await registered.execute(
    "latest-symlink-status",
    { action: "status", project },
    undefined,
    undefined,
  );

  assert.equal(status.details.ok, true, JSON.stringify(status.details));
  assert.equal(status.details.runId, null);
  assert.equal(status.details.dir, null);
  assert.equal(status.details.status, null);
});
