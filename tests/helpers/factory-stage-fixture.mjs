// An offline stand-in for the three supervised Octopus commands.
// Real files, Git and the project's mechanical checks run in each test.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "../../dist/core/functional-specification.js";
import { captureCheckoutIdentity } from "../../dist/runtime/validation-evidence.js";

const args = process.argv.slice(2);
async function inspect(base, head) {
  const git = (...params) => execFileSync("git", params, { encoding: "utf8" }).split("\0").filter(Boolean);
  const changedFiles = [...git("diff", "--name-only", "--no-renames", "-z", base, "--"),
    ...git("ls-files", "--others", "--exclude-standard", "-z")];
  const checkout = { root: process.cwd(), base, ...await captureCheckoutIdentity(process.cwd()), changedFiles };
  if (checkout.head !== head) process.exit(3);
  return checkout;
}
if (args[0] === "inspect") {
  console.log(JSON.stringify(await inspect(args[1], args[2])));
  process.exit(0);
}
const get = key => args[args.indexOf(key) + 1];
const root = get("--dir");
const mode = args[2];
const config = process.env.DEVELOPMENT_CYCLE_OCTOPUS_ROOT;
const scenario = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
const out = get(mode === "council" ? "--output-dir" : "--out");
const json = (file, value) => writeFile(join(out, file), JSON.stringify(value));
await appendFile(join(config, "events"), mode + "\n");
if (mode !== "council") {
  if (root !== process.cwd() || !args.includes("--ci") || !args.includes("--out")) process.exit(2);
  await mkdir(out);
}
if (mode === "factory-prepare") {
  if (scenario.reject) process.exit(65);
  const quality = scenario.warning ? "WARN" : "PASS";
  const visible = scenario.overlap
    ? "### Scenario 1: SECRET-CANARY-2\nGiven   input 2\nWhen greeted\nThen smile\n\n## Additional Scenarios (Cross-Provider)\n"
    : "### Scenario 1: named greeting\nGiven a user\nWhen greeted\nThen use their name\n";
  const holdoutIds = ["2", "3", "4", "5"];
  const holdout = holdoutIds.map(i => `### Scenario ${i}: secret-canary-${i}\nGiven input ${i}\nWhen greeted\nThen smile\n`).join("\n");
  const files = {
    "spec.md": await readFile(get("--spec"), "utf8"),
    "nqs-scores.json": JSON.stringify({ composite: scenario.warning ? 79 : 95, verdict: quality }),
    "scenarios-visible.md": visible, "scenarios-holdout.md": holdout, "scenarios-all.md": visible + "\n" + holdout,
  };
  const hashes = {};
  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(out, name), value);
    hashes[name] = sha256(value);
  }
  await json("preparation.json", {
    schemaVersion: 1, stage: "prepared", target: Number(process.env.OCTOPUS_FACTORY_SATISFACTION_TARGET),
    quality, holdoutRatio: Number(get("--holdout-ratio")), visibleIds: ["1"], holdoutIds, hashes,
  });
} else if (mode === "factory-evaluate") {
  if (scenario.outage) process.exit(1);
  const manifest = await readFile(join(get("--prepared"), "preparation.json"), "utf8");
  if (sha256(manifest) !== get("--digest")) process.exit(2);
  const { target, holdoutIds } = JSON.parse(manifest);
  if (process.env.DEVELOPMENT_CYCLE_CODEX_APP_SERVER_SANDBOX !== "read-only") process.exit(4);
  const checkout = await inspect(get("--base"), get("--head"));
  if (scenario.stale) checkout.fingerprint = "0".repeat(64);
  if (scenario.mutate) await appendFile(join(root, "src", "hello.txt"), "extra\n");
  const holdouts = holdoutIds.map(id => ({
    id, verdict: scenario.fail && id === "2" ? "FAIL" : "PASS", evidence: (id === "2" ? (scenario.criterion || "[AC-2]") : "[AC-1]") + " secret-canary-" + id,
  }));
  if (scenario.omit) holdouts.pop();
  const rate = scenario.fail ? 0.75 : 1;
  const composite = 0.75 + 0.25 * rate;
  await json("evaluation.json", {
    stage: "evaluated", schemaVersion: 1, checkout, holdouts, preparationSha256: get("--digest"),
    scores: { behavior_coverage: 1, constraint_adherence: 1, quality: 1, holdout_pass_rate: rate,
      composite, satisfaction_target: target, verdict: composite >= target ? "PASS" : "FAIL" },
  });
} else if (mode === "council") {
  await mkdir(out, { recursive: true });
  await json("summary.json", { status: "completed" });
  await writeFile(join(out, "synthesis.md"), scenario.council || "GO: no blockers");
} else {
  throw new Error("unexpected command " + mode);
}
