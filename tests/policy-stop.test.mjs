import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("failure-policy cancellation cannot act on a retry-only warning", async t => {
  const root = await mkdtemp(join(tmpdir(), "cycle-policy-stop-")); t.after(() => rm(root, { recursive: true, force: true }));
  const saved = { ...process.env }; t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  Object.assign(process.env, { DEVELOPMENT_CYCLE_STATE_ROOT: join(root, "state"), DEVELOPMENT_CYCLE_PROJECT_DOCS_ROOT: join(root, "docs"), DEVELOPMENT_CYCLE_OBSERVER_ENABLED: "false", DEVELOPMENT_CYCLE_NOTIFICATIONS_ENABLED: "false" });
  const { default: plugin } = await import(`../dist/index.js?stop=${Date.now()}`); let tool;
  plugin.register({ pluginConfig: {}, registerTool(v) { tool = v; } });
  const projectRoot = join(root, "fixture");
  execFileSync("git", ["init", "--quiet", projectRoot]);
  const planned = (await tool.execute("plan", { action: "request_plan", project: "fixture", projectRoot }, undefined, undefined)).details;
  for (const staleRecommendation of [false, true]) {
  await writeFile(join(planned.dir, "status.json"), JSON.stringify({ ...planned.status, project: "fixture", runId: planned.runId, phase: "implementation_running", failureAutoStopRecommended: staleRecommendation, failureSafeToAutoRetry: false }));
  const result = (await tool.execute("stop", { action: "stop_implementation", project: "fixture", runId: planned.runId, stopIntent: "failure-policy", stopReason: "warning" }, undefined, undefined)).details;
  assert.equal(result.error, "automatic_stop_not_recommended"); assert.equal(result.phase, "implementation_running");
  }
  // Renaming /bin/sleep is unreliable on systems using a multicall binary.
  // Wait for the process to confirm the same name Linux exposes to ps.
  const child = spawn(process.execPath, ["-e", `
    process.title = "codex";
    process.send(require("node:fs").readFileSync("/proc/self/comm", "utf8").trim());
    setTimeout(() => process.exit(1), 30000);
  `], { cwd:projectRoot, stdio:["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { child.kill("SIGTERM"); });
  const name = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`fixture exited before observation (${code})`)));
    child.once("message", resolve);
  });
  assert.equal(name, "codex");
  const sessionPath = join(root, "runner.json");
  await writeFile(sessionPath, JSON.stringify({ attemptId:"current" }));
  await writeFile(join(root, "operational-failure.json"), JSON.stringify({ schemaVersion:1, source:"provider", provider:"fixture", attemptId:"current", failureClass:"auth_failed", errorCode:"HTTP_401", occurredAt:"2026-01-01T00:00:00Z" }));
  await writeFile(join(planned.dir, "status.json"), JSON.stringify({ ...planned.status, project:"fixture", runId:planned.runId, projectRoot, phase:"implementation_running", implementationAttemptId:"current", directImplementationStatus:sessionPath }));
  const blocked = (await tool.execute("stop-with-orphan", { action:"stop_implementation", project:"fixture", runId:planned.runId, stopIntent:"failure-policy" }, undefined, undefined)).details;
  assert.equal(blocked.error, "automatic_stop_not_recommended", JSON.stringify(blocked));
});
