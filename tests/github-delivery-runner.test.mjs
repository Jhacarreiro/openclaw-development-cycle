import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const runner = resolve("scripts/github-delivery-runner.mjs");

async function fixture(status = " M src/app.ts\n", { worktreeGitFile = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "dc-delivery-"));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const state = join(root, "state");
  await mkdir(bin); await mkdir(repo); await mkdir(state);
  if (worktreeGitFile) await writeFile(join(repo, ".git"), "gitdir: /tmp/fake-worktree-gitdir\n");
  else await mkdir(join(repo, ".git"));
  const git = `#!/usr/bin/env node
const fs=require("fs"), a=process.argv.slice(2), d=process.env.TEST_STATE_DIR;
fs.appendFileSync(d+"/git.log",JSON.stringify(a)+"\\n");
if(a[0]==="push") fs.writeFileSync(d+"/git-push-env.json",JSON.stringify({askpass:process.env.GIT_ASKPASS||"",terminal:process.env.GIT_TERMINAL_PROMPT||"",tokenVisible:Boolean(process.env.GH_TOKEN)}));
if(a[0]==="status") process.stdout.write(a.includes("-z")?(process.env.TEST_GIT_STATUS||"").replace(/\\n/g,"\\0"):(process.env.TEST_GIT_STATUS||""));
else if(a[0]==="branch") process.stdout.write(process.env.TEST_BRANCH||"feat/test");
else if(a[0]==="diff"&&a.includes("--cached")) process.stdout.write("src/app.ts\\n");
else if(a[0]==="log"&&a.includes("--name-only")) process.stdout.write((process.env.TEST_COMMITTED_PATHS||"").replace(/\\n/g,"\\0"));
else if(a[0]==="rev-parse") process.stdout.write("abc123def456\\n");
else if(a[0]==="config") { if(process.env.TEST_GIT_EMAIL) process.stdout.write(process.env.TEST_GIT_EMAIL+"\\n"); else process.exit(1); }
`;
  const gh = `#!/usr/bin/env node
const fs=require("fs"), a=process.argv.slice(2), d=process.env.TEST_STATE_DIR;
fs.appendFileSync(d+"/gh.log",JSON.stringify(a)+"\\n");
if(a[0]==="repo") process.stdout.write("acme/demo\\n");
else if(a[0]==="api"&&a[1]==="user") process.stdout.write(JSON.stringify({login:"octo-bot",id:4242}));
else if(a[0]==="api"&&a.includes("PATCH")) {
  const update=JSON.parse(fs.readFileSync(a[a.indexOf("--input")+1],"utf8"));
  fs.writeFileSync(d+"/body",update.body);
} else if(a[0]==="pr"&&(a[1]==="view"||a[1]==="list")) {
  if(process.env.TEST_LOOKUP_FAIL==="1") process.exit(1);
  if(!fs.existsSync(d+"/pr")) {
    if(a[1]==="list") { process.stdout.write("[]"); process.exit(0); }
    process.exit(1);
  }
  const merged=process.env.TEST_PR_MERGED==="1";
  const pushed=fs.existsSync(d+"/git-push-env.json");
  const overrides=JSON.parse((pushed?process.env.TEST_AFTER_PUSH:process.env.TEST_BEFORE_PUSH)||"{}");
  const record={number:42,url:"https://github.test/acme/demo/pull/42",state:merged?"MERGED":"OPEN",isDraft:!fs.existsSync(d+"/ready")&&(fs.existsSync(d+"/draft")||process.env.TEST_PR_DRAFT==="1"),mergedAt:merged?"2026-08-20T17:00:00Z":null,autoMergeRequest:process.env.TEST_PR_AUTO_MERGE==="1"?{mergeMethod:"SQUASH"}:null,
    body:fs.existsSync(d+"/body")?fs.readFileSync(d+"/body","utf8"):"",
    headRefName:"feat/test",headRefOid:pushed?"abc123def456":"a".repeat(40),baseRefName:"main",isCrossRepository:false,...overrides};
  const records = process.env.TEST_AMBIGUOUS==="1" ? [record,{...record,number:43}] : [record];
  process.stdout.write(JSON.stringify(a[1]==="list"?records:record));
} else if(a[0]==="pr"&&a[1]==="ready") {
  if(process.env.TEST_SKIP_TRANSITION!=="1") fs.writeFileSync(d+(a.includes("--undo")?"/draft":"/ready"),"1");
} else if(a[0]==="pr"&&a[1]==="create") {
  fs.writeFileSync(d+"/pr","1");
  fs.copyFileSync(a[a.indexOf("--body-file")+1],d+"/body");
  if(a.includes("--draft")) fs.writeFileSync(d+"/draft","1");
  process.stdout.write("https://github.test/acme/demo/pull/42\\n");
} else if(a[0]==="issue"&&a[1]==="list") {
  if(process.env.TEST_ISSUE_LIST_FAIL==="1") process.exit(1);
  process.stdout.write(process.env.TEST_ISSUES||"[]");
} else if(a[0]==="issue"&&a[1]==="view") {
  if(process.env.TEST_ISSUE_READ_FAIL===a[2]) process.exit(1);
  const issue=JSON.parse(fs.readFileSync(d+"/issue-"+a[2],"utf8"));
  if(process.env.TEST_ISSUE_CLOSED===a[2]) issue.state="CLOSED";
  if(process.env.TEST_ISSUE_UNLINKED===a[2]) issue.body="";
  process.stdout.write(JSON.stringify(issue));
}
else if(a[0]==="issue"&&a[1]==="create") {
  let n=100; try{n=Number(fs.readFileSync(d+"/issue-n","utf8"))}catch{}
  if(process.env.TEST_ISSUE_FAIL_AT===String(n+1)&&!fs.existsSync(d+"/issue-failed")) { fs.writeFileSync(d+"/issue-failed","1"); process.exit(1); }
  n++; fs.writeFileSync(d+"/issue-n",String(n));
  fs.writeFileSync(d+"/issue-"+n,JSON.stringify({number:n,state:"OPEN",title:a[a.indexOf("--title")+1],
    body:fs.readFileSync(a[a.indexOf("--body-file")+1],"utf8"),url:"https://github.test/acme/demo/issues/"+n}));
  process.stdout.write("https://github.test/acme/demo/issues/"+n+"\\n");
}
`;
  await writeFile(join(bin, "git"), git); await chmod(join(bin, "git"), 0o755);
  await writeFile(join(bin, "gh"), gh); await chmod(join(bin, "gh"), 0o755);
  return { root, bin, repo, state, status };
}

async function runFixture(f, request, extraEnv = {}) {
  const requestPath = join(f.root, "request.json");
  await writeFile(requestPath, JSON.stringify({ project:"demo", runId:"run-1", projectRoot:f.repo, baseBranch:"main", ...request }));
  const env = { ...process.env, GH_TOKEN:"test-token", PATH:`${f.bin}:${process.env.PATH}`, TEST_STATE_DIR:f.state, TEST_GIT_STATUS:f.status, TEST_BRANCH:"feat/test", ...extraEnv };
  const stdout = execFileSync(process.execPath, [runner, requestPath], { encoding:"utf8", env });
  return JSON.parse(stdout);
}

test("the bundled GitHub issue lookup requires full branch identity even when a custom adapter may omit it", async () => {
  const f = await fixture("");
  await writeFile(join(f.state, "pr"), "1");
  const lookup = { operation: "issues", pullRequest: 42, issueNumbers: [] };
  const state = await runFixture(f, lookup);
  assert.equal(state.pullRequest.headRefName, "feat/test");
  assert.equal(state.pullRequest.baseRefName, "main");
  for (const fields of [{ number: 7 }, { headRefName: null }, { baseRefName: "" }, { isCrossRepository: null }]) {
    await assert.rejects(runFixture(f, lookup, { TEST_BEFORE_PUSH: JSON.stringify(fields) }), /delivery_pull_request_identity_incomplete/);
  }
});

test("an unavailable or ambiguous initial PR lookup holds partial commits before push", async () => {
  for (const options of [{ TEST_LOOKUP_FAIL: "1" }, { TEST_AMBIGUOUS: "1" }]) {
    const f = await fixture("");
    await writeFile(join(f.state,"pr"),"1");
    await assert.rejects(runFixture(f, { classification: "partial" }, options));
    assert.doesNotMatch(await readFile(join(f.state, "git.log"), "utf8"), /"push"/);
    assert.doesNotMatch(await readFile(join(f.state, "gh.log"), "utf8"), /"pr","(?:create|ready|merge)"/);
  }
});

test("partial delivery opens a draft PR and residual issues without merge", async () => {
  const f = await fixture();
  const out = await runFixture(f, { classification:"partial", autoMerge:false, findings:["race condition","port mismatch"] });
  assert.equal(out.ok, true);
  assert.equal(out.pullRequest.number, 42);
  assert.equal(out.issues.length, 2);
  assert.equal(out.mergeQueued, false);
  const gh = await readFile(join(f.state, "gh.log"), "utf8");
  assert.match(gh, /"pr","create"/);
  assert.match(gh, /"--draft"/);
  assert.match(gh, /"issue","create"/);
  assert.doesNotMatch(gh, /"pr","merge"/);
});

test("a publication retry reuses issues recorded before a later operation failed", async () => {
  const f = await fixture();
  const request = { classification:"partial", autoMerge:false, findings:["remaining work one", "remaining work two"] };
  await assert.rejects(runFixture(f, request, { TEST_ISSUE_FAIL_AT:"102" }));
  const out = await runFixture(f, request);
  assert.deepEqual(out.issues.map(issue => issue.number), [101,102]);
  await runFixture(f, request);
  const calls = (await readFile(join(f.state,"gh.log"),"utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.filter(a => a[0]==="pr" && a[1]==="create").length,1);
  assert.equal(calls.filter(a => a[0]==="issue" && a[1]==="create").length,3);
  const journal = JSON.parse(await readFile(join(f.root,"repository_delivery_progress.json"),"utf8"));
  assert.equal(journal.issues.length,2);
});

test("a publication retry replaces a closed or unlinked task and never duplicates an unreadable one", async () => {
  const f = await fixture();
  const request = { classification:"partial", findings:["still unresolved"] };
  const initial = await runFixture(f, request);
  const retry = { ...request, existingDelivery: initial };
  await assert.rejects(runFixture(f, retry, { TEST_ISSUE_READ_FAIL: "101" }));
  await assert.rejects(runFixture(f, retry, { TEST_ISSUE_LIST_FAIL: "1" }));
  assert.equal(await readFile(join(f.state,"issue-n"),"utf8"), "101");
  const closed = await runFixture(f, retry, { TEST_ISSUE_CLOSED: "101" });
  assert.deepEqual(closed.issues.map(i => i.number), [102]);
  const unlinked = await runFixture(f, request, { TEST_ISSUE_UNLINKED: "102" });
  assert.deepEqual(unlinked.issues.map(i => i.number), [103]);
  const again = await runFixture(f, request);
  assert.deepEqual(again.issues, unlinked.issues);
  const journal = JSON.parse(await readFile(join(f.root,"repository_delivery_progress.json"),"utf8"));
  assert.deepEqual(journal.issues, again.issues);
});

test("generic tasks reuse only issues linked to this PR", async () => {
  const f = await fixture();
  const title = "Follow-up: verify output";
  const list = [13,42].map(number => ({ number, title, body:`Created from development-cycle run demo.\nRelated PR: https://github.test/acme/demo/pull/${number}\n` }));
  const result = await runFixture(f, { classification:"partial", findings:["verify output"] }, { TEST_ISSUES:JSON.stringify(list) });
  assert.deepEqual(result.issues.map(issue => issue.number), [42]);
});

test("recovered commits receive the same sensitive-path checks as dirty files", async () => {
  const f = await fixture("");
  await assert.rejects(runFixture(f, { classification:"partial", preservedBaseline:"a".repeat(40), findings:[] }, { TEST_COMMITTED_PATHS:"config/credentials.json\n" }), /refusing_sensitive_paths/);
  assert.equal(await readFile(join(f.state,"gh.log"),"utf8").catch(()=>""), "");
});

test("a clean merged branch cannot publish a file added and removed between recovered commits", async () => {
  const f = await fixture("");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd: f.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "feat/recovery");
  git("commit", "--allow-empty", "-m", "baseline");
  const baseline = git("rev-parse", "HEAD");
  git("switch", "-c", "work");
  await writeFile(join(f.repo, ".env"), "EXAMPLE=fixture\n");
  await writeFile(join(f.repo, "demo.key"), "test only\n");
  git("add", ".env", "demo.key");
  git("commit", "-m", "add temporary file");
  git("rm", "demo.key");
  git("mv", ".env", "example.txt");
  git("commit", "-m", "rename temporary file");
  git("switch", "feat/recovery");
  git("merge", "--no-ff", "-m", "recover work", "work");
  assert.equal(git("diff", "--name-only", baseline), "example.txt");
  assert.equal(git("status", "--porcelain"), "");
  await writeFile(join(f.bin, "git"), '#!/bin/sh\nPATH="$FIXTURE_PATH" exec git "$@"\n');
  await assert.rejects(runFixture(f, { classification: "partial", preservedBaseline: baseline, findings: [] },
    { FIXTURE_PATH: process.env.PATH, GH_TOKEN: "" }), /refusing_sensitive_paths:\.env,demo\.key/);
  assert.equal(await readFile(join(f.state, "gh.log"), "utf8").catch(() => ""), "");
});

test("an initial command delivery scans unpushed history even for a run predating baseline capture", async () => {
  const f = await fixture("");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd: f.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "feat/command");
  git("commit", "--allow-empty", "-m", "approved base");
  const baseline = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", baseline);
  await writeFile(join(f.repo, ".env"), "EXAMPLE=fixture\n");
  git("add", ".env");
  git("commit", "-m", "temporary file");
  git("rm", ".env");
  await writeFile(join(f.repo, "guide.md"), "work in progress\n");
  git("add", "guide.md");
  git("commit", "-m", "preserve the guide");
  assert.equal(git("diff", "--name-only", baseline), "guide.md");
  assert.equal(git("status", "--porcelain"), "");
  await writeFile(join(f.bin, "git"), '#!/bin/sh\nPATH="$FIXTURE_PATH" exec git "$@"\n');
  // A pre-existing feature branch can already have local commits at launch.
  const preLaunch = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-m", "command completed");
  for (const [index, preservedBaseline] of [preLaunch, baseline, null, null].entries()) {
    if (index === 3) git("update-ref", "-d", "refs/remotes/origin/main");
    await assert.rejects(runFixture(f, { classification: "partial", preservedBaseline, findings: [] },
      { FIXTURE_PATH: process.env.PATH, GH_TOKEN: "" }), /refusing_sensitive_paths:\.env/);
  }
  assert.equal(await readFile(join(f.state, "gh.log"), "utf8").catch(() => ""), "");
});

const followUp = {
  targetBranch:"feat/test", targetCommit:"a".repeat(40),
  targetPullRequest:{ number:42, url:"https://github.test/acme/demo/pull/42" },
  classification:"success", autoMerge:true,
};

test("a validated continuation marks its draft ready before queuing merge", async () => {
  const f = await fixture("");
  await writeFile(join(f.state,"pr"),"1");
  const result = await runFixture(f, followUp, { TEST_PR_DRAFT:"1" });
  assert.equal(result.pullRequest.isDraft, false);
  const calls = (await readFile(join(f.state,"gh.log"),"utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.find(a => a[0]==="pr" && a[1]==="view")[2], "42");
  const ready = calls.findIndex(a => a[0]==="pr" && a[1]==="ready" && !a.includes("--undo"));
  const merge = calls.findIndex(a => a[0]==="pr" && a[1]==="merge" && a.includes("--auto"));
  assert.ok(ready >= 0 && merge > ready);
  assert.equal(calls[merge].at(-2), "--match-head-commit");
  assert.equal(calls[merge].at(-1), "abc123def456");
});

test("a completed continuation replaces the draft summary once and keeps maintainer notes", async () => {
  const f = await fixture("");
  const partial = await runFixture(f, { classification: "partial", runId: "first", sourcePhase: "final_revised", findings: ["Review project tests"] });
  const path = join(f.state, "body");
  const original = await readFile(path, "utf8");
  assert.match(original, /Classification: partial/);
  const note = "## Maintainer notes\n\nPreserve the examples in this guide.";
  await writeFile(path, original + "\n\n" + note);
  const success = { ...followUp, autoMerge: false, runId: "second", sourcePhase: "final_validated", closesIssues: [partial.issues[0].number] };
  await runFixture(f, success);
  const completed = await readFile(path, "utf8");
  assert.match(completed, /Classification: success/);
  assert.doesNotMatch(completed, /Classification: partial|This draft preserves/);
  assert.ok(completed.includes(note));
  assert.match(completed, /Closes #101/);
  await runFixture(f, success);
  assert.equal(await readFile(path, "utf8"), completed);
});

test("readiness must be observable on the same head before publishing a completed continuation", async () => {
  const f = await fixture("");
  await writeFile(join(f.state,"pr"),"1");
  await assert.rejects(runFixture(f, followUp, { TEST_PR_DRAFT:"1", TEST_SKIP_TRANSITION:"1" }), /readiness_not_confirmed/);
  assert.doesNotMatch(await readFile(join(f.state, "gh.log"), "utf8"), /"pr","merge"/);
});

test("a continued partial delivery confirms draft state before updating the branch", async () => {
  const f = await fixture("");
  await writeFile(join(f.state,"pr"),"1");
  const partial = { ...followUp, classification: "partial", autoMerge: false };
  await assert.rejects(runFixture(f, partial, { TEST_SKIP_TRANSITION:"1" }), /partial_pull_request_not_draft/);
  assert.doesNotMatch(await readFile(join(f.state, "git.log"), "utf8"), /"push"/);
  const result = await runFixture(f, partial);
  assert.equal(result.pullRequest.isDraft, true);
});

test("a follow-up refuses a different PR, branch, repository, base, state or revision before push", async () => {
  for (const change of [{ number:99 }, { headRefName:"renamed" }, { url:"https://github.test/other/demo/pull/42" },
    { isCrossRepository:true }, { baseRefName:"release" }, { state:"CLOSED" }, { headRefOid:"b".repeat(40) }]) {
    const f = await fixture("");
    await writeFile(join(f.state,"pr"),"1");
    await assert.rejects(runFixture(f, followUp, { TEST_BEFORE_PUSH:JSON.stringify(change) }), /followup_pull_request_/);
    assert.doesNotMatch(await readFile(join(f.state, "git.log"), "utf8"), /"push"/);
  }
});

test("a PR changed after push cannot be replaced, marked ready or merged", async () => {
  const f = await fixture("");
  await writeFile(join(f.state,"pr"),"1");
  await assert.rejects(runFixture(f, followUp, { TEST_AFTER_PUSH:'{"state":"CLOSED"}' }), /followup_pull_request_not_open/);
  assert.match(await readFile(join(f.state,"git.log"),"utf8"), /"push"/);
  assert.doesNotMatch(await readFile(join(f.state,"gh.log"),"utf8"), /"pr","(?:create|ready|merge)"/);
});

test("long findings with the same title prefix remain distinct issues", async () => {
  const f = await fixture();
  const prefix = "Complete the remaining acceptance check ".repeat(5);
  const out = await runFixture(f, { classification:"partial", findings:[prefix+"one",prefix+"two"] });
  assert.equal(new Set(out.issues.map(issue => issue.number)).size,2);
  assert.equal(new Set(out.issues.map(issue => issue.title)).size,2);
});

test("partial publication disables any previously queued auto-merge", async () => {
  const f = await fixture(""); await writeFile(join(f.state,"pr"),"1");
  await runFixture(f, { classification:"partial", autoMerge:true }, { TEST_PR_AUTO_MERGE:"1" });
  const calls = (await readFile(join(f.state,"gh.log"),"utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.filter(a => a[0]==="pr"&&a[1]==="merge"), [["pr","merge","42","--disable-auto"]]);
});

test("successful delivery queues GitHub auto-merge without local branch deletion", async () => {
  const f = await fixture();
  const out = await runFixture(f, { classification:"success", autoMerge:true, findings:[] });
  assert.equal(out.ok, true);
  assert.equal(out.issues.length, 0);
  assert.equal(out.mergeQueued, true);
  const gh = await readFile(join(f.state, "gh.log"), "utf8");
  assert.match(gh, /"pr","merge"/);
  assert.match(gh, /"--auto"/);
  assert.doesNotMatch(gh, /"--delete-branch"/);
});

test("a pending decision is listed on the open PR and stops an auto-merge an earlier delivery queued", async () => {
  const f = await fixture();
  await writeFile(join(f.state, "pr"), "1");
  const out = await runFixture(f, { classification:"success", autoMerge:false, findings:[], pendingDecisions:[{ id:"operator-auth", question:"Which operator authentication?", options:["tokens","none"] }] }, { TEST_PR_AUTO_MERGE:"1" });
  assert.equal(out.ok, true);
  assert.equal(out.mergeQueued, false);
  const calls = (await readFile(join(f.state, "gh.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "comment"), JSON.stringify(calls));
  assert.deepEqual(calls.filter((a) => a[0] === "pr" && a[1] === "merge"), [["pr", "merge", "42", "--disable-auto"]]);
});

test("retry recognizes an already merged PR without invoking merge again", async () => {
  const f = await fixture("");
  await writeFile(join(f.state, "pr"), "1");
  const out = await runFixture(f, { classification:"success", autoMerge:true, findings:[] }, { TEST_PR_MERGED:"1" });
  assert.equal(out.ok, true);
  assert.equal(out.merged, true);
  assert.equal(out.mergeQueued, false);
  const gh = await readFile(join(f.state, "gh.log"), "utf8");
  assert.doesNotMatch(gh, /"pr","merge"/);
});

test("git push uses ephemeral GIT_ASKPASS without putting the token in argv", async () => {
  const f = await fixture();
  const out = await runFixture(f, { classification:"success", autoMerge:false, findings:[] });
  assert.equal(out.ok, true);
  const pushEnv = JSON.parse(await readFile(join(f.state, "git-push-env.json"), "utf8"));
  assert.match(pushEnv.askpass, /development-cycle-git-askpass-/);
  assert.equal(pushEnv.terminal, "0");
  assert.equal(pushEnv.tokenVisible, true);
  const git = await readFile(join(f.state, "git.log"), "utf8");
  assert.doesNotMatch(git, /test-token/);
});

test("PR body creation works when .git is a worktree pointer file", async () => {
  const f = await fixture(" M src/app.ts\n", { worktreeGitFile:true });
  const out = await runFixture(f, { classification:"success", autoMerge:false, findings:[] });
  assert.equal(out.ok, true);
  assert.equal(out.pullRequest.number, 42);
  const gh = await readFile(join(f.state, "gh.log"), "utf8");
  assert.match(gh, /"pr","create"/);
  assert.match(gh, /development-cycle-pr-body-/);
});

test("delivery runner refuses sensitive changed paths", async () => {
  const f = await fixture(" M .env\n");
  const requestPath = join(f.root, "request.json");
  await writeFile(requestPath, JSON.stringify({ project:"demo", runId:"run-1", projectRoot:f.repo, baseBranch:"main", classification:"partial", autoMerge:false, findings:[] }));
  const env = { ...process.env, PATH:`${f.bin}:${process.env.PATH}`, TEST_STATE_DIR:f.state, TEST_GIT_STATUS:f.status, TEST_BRANCH:"feat/test" };
  assert.throws(() => execFileSync(process.execPath, [runner, requestPath], { encoding:"utf8", stdio:["ignore","pipe","pipe"], env }), /Command failed/);
});


test("delivery refuses secret-looking paths but not source or tests that mention auth", async () => {
  for (const status of ["A  config/credentials.json\n", "?? deploy/server key.pem\n", "?? .codex/auth.json\n", "?? secrets/prod.json\n", "?? notes/token.txt\n", "R  docs/setup.md\n.env\n"]) {
    const f = await fixture(status);
    await assert.rejects(runFixture(f, { classification:"success", autoMerge:false, findings:[] }), /refusing_sensitive_paths/);
  }
  const code = await fixture("A  src/publish/oauth.ts\nA  tests/unit/oauth.test.mjs\nA  src/auth/session.ts\n");
  const out = await runFixture(code, { classification:"success", autoMerge:false, findings:[] });
  assert.equal(out.ok, true);
});

test("status operation is read-only and reports pending PR", async () => {
  const f = await fixture("");
  await writeFile(join(f.state, "pr"), "1");
  const existingDelivery = {
    branch: "feat/test",
    baseBranch: "main",
    commit: "abc123def456",
    pullRequest: { number: 42, url: "https://github.test/acme/demo/pull/42", state: "OPEN" },
    issues: [],
    mergeQueued: true,
  };
  const out = await runFixture(f, { operation:"status", classification:"success", autoMerge:true, existingDelivery });
  assert.equal(out.ok, true);
  assert.equal(out.operation, "status");
  assert.equal(out.baseBranch, existingDelivery.baseBranch);
  assert.equal(out.merged, false);
  assert.equal(out.mergeQueued, true);
  const git = await readFile(join(f.state, "git.log"), "utf8").catch(() => "");
  assert.equal(git, "");
  const gh = await readFile(join(f.state, "gh.log"), "utf8");
  assert.doesNotMatch(gh, /"pr","create"/);
  assert.doesNotMatch(gh, /"pr","merge"/);
});

test("status operation reports completed merge", async () => {
  const f = await fixture("");
  await writeFile(join(f.state, "pr"), "1");
  const existingDelivery = {
    branch: "feat/test",
    baseBranch: "main",
    commit: "abc123def456",
    pullRequest: { number: 42, url: "https://github.test/acme/demo/pull/42", state: "OPEN" },
    issues: [],
    mergeQueued: true,
  };
  const out = await runFixture(f, { operation:"status", classification:"success", autoMerge:true, existingDelivery }, { TEST_PR_MERGED:"1" });
  assert.equal(out.ok, true);
  assert.equal(out.merged, true);
  assert.equal(out.pullRequest.state, "MERGED");
  assert.ok(out.pullRequest.mergedAt);
});

test("delivery commits as the GitHub account when the host has no git identity, and keeps a configured one", async () => {
  const bare = await fixture();
  await runFixture(bare, { classification:"success", autoMerge:false, findings:[] });
  const bareCommit = (await readFile(join(bare.state, "git.log"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((a) => a.includes("commit"));
  assert.deepEqual(bareCommit.slice(0, 4), ["-c", "user.name=octo-bot", "-c", "user.email=4242+octo-bot@users.noreply.github.com"]);

  const configured = await fixture();
  await runFixture(configured, { classification:"success", autoMerge:false, findings:[] }, { TEST_GIT_EMAIL:"dev@example.test" });
  const configuredCommit = (await readFile(join(configured.state, "git.log"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((a) => a.includes("commit"));
  assert.equal(configuredCommit[0], "commit");
});

test("an in-flight pre-upgrade follow-up reuses the original release base and rejects a retargeted PR", async () => {
  const { createRepositoryDelivery } = await import("../dist/cycle/repository-delivery.js");
  const { createFilesystemStore } = await import("../dist/storage/filesystem.js");
  const f = await fixture("");
  const store = createFilesystemStore(f.root);
  const original = store.runDir("demo", "first");
  const next = store.runDir("demo", "continued");
  const follow = { fromRunId: "first", rootRunId: "first", generation: 1, branch: followUp.targetBranch,
    commit: followUp.targetCommit, pullRequest: followUp.targetPullRequest, issues: [{ number: 11 }] };
  // Older publishers kept the base only in the initial request, before start_followup.
  const delivery = { ok: true, branch: follow.branch, commit: follow.commit, pullRequest: follow.pullRequest };
  await store.saveJson(join(original, "repository_delivery_request.json"), {
    project: "demo", runId: "first", operation: "publish", baseBranch: "release", classification: "partial",
  });
  await store.saveJson(join(next, "status.json"), {
    project: "demo", runId: "continued", projectRoot: f.repo, phase: "final_validated", followUp: follow,
  });
  await writeFile(join(f.state, "pr"), "1");
  const publish = async baseRefName => {
    const live = JSON.stringify({ baseRefName });
    const adapter = createRepositoryDelivery({
      ...store, cycleDir: store.runDir, cycleStatus: async (_, patch) => patch,
      effectiveImplementationRoot: s => s.projectRoot, repositoryDeliveryMissingRequiredOutput: () => false,
      repositoryDeliveryConfig: { enabled: true, baseBranch: "main", command: "env", args: [
        `PATH=${f.bin}:${process.env.PATH}`, `TEST_STATE_DIR=${f.state}`, "GH_TOKEN=test-token", "TEST_PR_DRAFT=1",
        `TEST_BEFORE_PUSH=${live}`, `TEST_AFTER_PUSH=${live}`, process.execPath, runner,
      ] },
    });
    return adapter.finalizeRepositoryDeliveryState(next, await store.loadJson(join(next, "status.json")), { repositoryBaseBranch: "main" });
  };
  // A stale original record cannot supply the base of another delivery.
  await store.saveJson(join(original, "status.json"), { phase: "closed_partial",
    repositoryDelivery: { ...delivery, pullRequest: { ...follow.pullRequest, number: 12 } } });
  assert.equal((await publish("release")).delivery.error, "followup_original_base_unavailable");
  await store.saveJson(join(original, "status.json"), { phase: "closed_partial", repositoryDelivery: delivery });
  await writeFile(join(f.state, "body"), [
    "Development-cycle run: first", "Classification: partial", "Source phase: implementation_failed", "",
    "This PR is the materialized output of the supervised development cycle.", "Review the release notes.",
  ].join("\n"));
  const moved = await publish("main");
  assert.equal(moved.ok, false);
  assert.match(moved.delivery.stderr, /followup_pull_request_mismatch/);
  assert.doesNotMatch(await readFile(join(f.state, "git.log"), "utf8"), /"push"/);
  const result = await publish("release");
  assert.equal(result.phase, "delivery_published", JSON.stringify(result.delivery));
  assert.equal(result.delivery.baseBranch, "release");
  assert.equal(result.delivery.pullRequest.number, 42);
  assert.equal(result.delivery.pullRequest.isDraft, false);
  const completed = await readFile(join(f.state, "body"), "utf8");
  assert.match(completed, /Classification: success/);
  assert.match(completed, /Review the release notes\./);
  assert.match(completed, /Closes #11/);
  assert.deepEqual((await store.loadJson(join(next, "status.json"))).followUp, follow);
});
