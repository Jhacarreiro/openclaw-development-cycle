import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCycleStore } from "../dist/cycle/cycle-store.js";
import { createNotificationService } from "../dist/runtime/notifications.js";
import { createFilesystemStore } from "../dist/storage/filesystem.js";

const project = "demo";
const runId = "run-1";
const signature = (phase) => JSON.stringify({ phase, project, runId });

async function fixture(t, phase) {
  const root = await mkdtemp(join(tmpdir(), "development-cycle-notification-"));
  const store = createFilesystemStore(root);
  const dir = store.runDir(project, runId);
  const delivered = [];
  const notifications = createNotificationService(store, root, {
    enabled: true, channel: "slack", target: "fixture", account: "", deliveryJson: "",
  }, async (payload) => { delivered.push(payload); return { ok: true }; });
  notifications.beginExecution();
  t.after(async () => { notifications.dispose(); await rm(root, { recursive: true, force: true }); });
  await store.saveJson(join(dir, "status.json"), { phase, project, runId });
  const cycle = createCycleStore({ filesystemStore: store, cycleMessageDeliveryQueue: notifications });
  return { root, dir, store, cycle, notifications, delivered };
}

test("a phase change sends once and records canonical notification and delivery events", async (t) => {
  const { root, dir, store, cycle, notifications, delivered } = await fixture(t, "implementation_launched");
  const eventsPath = join(dir, "phase_notification_events.jsonl");

  await cycle.cycleStatus(dir, { phase: "implementation_running" });
  await cycle.cycleStatus(dir, { phase: "implementation_running", nextAction: "Watch the runner." });
  assert.equal(notifications.snapshot().pending, 1);
  const outbox = join(root, "notification-outbox");
  const jobs = await readdir(outbox);
  assert.equal(jobs.length, 1);
  const job = await store.loadJson(join(outbox, jobs[0]));
  assert.equal(job.audit.eventsPath, eventsPath);
  assert.equal(job.audit.event.eventType, "development_cycle.phase_notification_delivery");
  assert.equal((await store.loadJson(join(dir, "phase_notification_state.json"))).lastSignature, signature("implementation_running"));

  notifications.endExecution();
  for (let attempt = 0; attempt < 300 && (await readdir(outbox)).length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(await readdir(outbox), []);
  assert.equal(delivered.length, 1);
  const events = (await readFile(eventsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => event.eventType), ["development_cycle.phase_notification", "development_cycle.phase_notification_delivery"]);
  assert.equal(events.every((event) => event.signature === signature("implementation_running")), true);
});
