import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTask, parseResult } from "../src/agent.js";
import { parseConfig } from "../src/config.js";
import { mapAdoPr, mapEvaluations, mapStatuses, mapThreads } from "../src/providers/azureDevOps.js";
import { mapPr, mapRollup } from "../src/providers/github.js";

test("parseResult takes the last valid json block", () => {
  const r = parseResult('x\n```json\n{"summary":"a"}\n```\nmore\n```json\n{"summary":"b","replies":[{"id":"inline:5","body":"ok"},{"id":null}]}\n```');
  assert.equal(r.summary, "b");
  assert.deepEqual(r.replies, [{ id: "inline:5", body: "ok" }]);
});

test("parseResult falls back to raw text", () => {
  assert.equal(parseResult("no json here").summary, "no json here");
});

test("github rollup mapping", () => {
  const checks = mapRollup([
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/123/job/9" },
    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
    { __typename: "CheckRun", name: "ok", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", targetUrl: "https://x" },
  ]);
  assert.deepEqual(checks.map((c) => [c.name, c.state, c.logRef]), [
    ["build", "failed", "123"],
    ["lint", "pending", undefined],
    ["ok", "passed", undefined],
    ["ci/legacy", "failed", undefined],
  ]);
});

test("ado statuses keep latest per context", () => {
  const checks = mapStatuses([
    { id: 1, state: "failed", context: { genre: "ci", name: "unit" } },
    { id: 2, state: "succeeded", context: { genre: "ci", name: "unit" } },
    { id: 3, state: "error", context: { name: "sonar" }, targetUrl: "u" },
  ]);
  assert.deepEqual(checks.map((c) => [c.name, c.state]), [["ci/unit", "passed"], ["sonar", "failed"]]);
});

test("ado build policy evaluations", () => {
  const BUILD = "0609b952-1397-4640-95ec-e00a01b2c241";
  const checks = mapEvaluations(
    [
      { status: "rejected", configuration: { type: { id: BUILD }, settings: { displayName: "PR build" } }, context: { buildId: 77 } },
      { status: "running", configuration: { type: { id: BUILD } }, context: { buildId: 78 } },
      { status: "queued", configuration: { type: { id: BUILD } }, context: {} },
      { status: "rejected", configuration: { type: { id: "reviewers-policy" } } },
      { status: "rejected", configuration: { type: { id: BUILD } }, context: { buildId: 1, isExpired: true } },
    ],
    "https://dev.azure.com/org/proj",
  );
  assert.deepEqual(checks.map((c) => [c.name, c.state, c.logRef]), [
    ["PR build", "failed", "77"],
    ["Build validation", "pending", "78"],
  ]);
  assert.equal(checks[0].url, "https://dev.azure.com/org/proj/_build/results?buildId=77");
});

test("ado threads mapping skips system, deleted and resolved", () => {
  const comments = mapThreads([
    {
      id: 10, status: "active",
      threadContext: { filePath: "/src/a.ts", rightFileStart: { line: 4 } },
      comments: [
        { id: 1, commentType: "text", content: "rename this", author: { displayName: "Ana", uniqueName: "ana@corp.com" } },
        { id: 2, commentType: "text", content: "gone", isDeleted: true, author: {} },
      ],
    },
    { id: 11, status: "active", comments: [{ id: 1, commentType: "system", content: "voted", author: {} }] },
    { id: 12, status: "fixed", comments: [{ id: 1, commentType: "text", content: "old", author: {} }] },
    { id: 13, comments: [{ id: 1, content: "general note", author: { displayName: "Project Collection Build Service" } }] },
  ]);
  assert.deepEqual(comments.map((c) => [c.id, c.kind, c.user, c.isBot, c.line]), [
    ["10:1", "inline", "ana@corp.com", false, 4],
    ["13:1", "discussion", "Project Collection Build Service", true, undefined],
  ]);
});

test("config parsing and defaults", () => {
  const cfg = parseConfig(`
[defaults]
label = "my-label"
[agent]
kind = "claude"
max_budget_usd = 2
[[watch]]
provider = "github"
repo = "a/b"
[[watch]]
provider = "azure-devops"
organization = "contoso"
project = "Web"
repo = "site"
auth = "pat"
`);
  assert.equal(cfg.watch[0].label, "my-label");
  assert.equal(cfg.watch[0].trust, "write");
  assert.equal(cfg.watch[1].trust, "any");
  assert.equal(cfg.watch[1].auth, "pat");
  assert.equal(cfg.watch[0].start, "label");
  assert.equal(cfg.agent.maxBudgetUsd, 2);
  assert.deepEqual(cfg.agent.command, ["claude"]);
});

test("config rejects write trust on azure devops", () => {
  assert.throws(() =>
    parseConfig(`[[watch]]\nprovider="azure-devops"\norganization="o"\nproject="p"\nrepo="r"\ntrust="write"`),
  );
});

test("context includes comment ids and conflict instructions", () => {
  const ctx = buildTask({
    providerId: "github:a/b",
    pr: { id: "3", title: "T", url: "u", headBranch: "f", baseBranch: "main", headSha: "s", isDraft: false, isFork: false, conflicting: true, labels: [], author: "a", authorId: "a", authorIsBot: false, changesRequested: false, autoMerge: false, fingerprint: "", raw: {} },
    failing: [],
    logs: {},
    conflictFiles: ["x.ts"],
    comments: [{ id: "inline:9", kind: "inline", user: "bob", isBot: false, body: "fix", path: "x.ts", line: 2, ref: {} }],
  });
  assert.match(ctx, /\[id=inline:9 kind=inline\] @bob on x\.ts:2/);
  assert.match(ctx, /git commit --no-edit/);
});

test("agent defaults to copilot", () => {
  const cfg = parseConfig(`[[watch]]\nprovider="github"\nrepo="a/b"\nstart="auto"\nauthors=["@me"]`);
  assert.equal(cfg.agent.kind, "copilot");
  assert.deepEqual(cfg.agent.command, ["copilot"]);
  assert.equal(cfg.watch[0].start, "auto");
  assert.deepEqual(cfg.watch[0].authors, ["@me"]);
});

test("github pr mapping", () => {
  const pr = mapPr({
    number: 7, title: "t", url: "u", headRefName: "f", baseRefName: "main", headRefOid: "abc",
    isDraft: false, isCrossRepository: false, mergeable: "CONFLICTING",
    labels: [{ name: "x" }], author: { login: "dependabot[bot]" },
  });
  assert.equal(pr.id, "7");
  assert.equal(pr.conflicting, true);
  assert.deepEqual(pr.labels, ["x"]);
  assert.equal(pr.authorIsBot, true);
});

test("ado pr mapping", () => {
  const pr = mapAdoPr({
    pullRequestId: 12, title: "t", sourceRefName: "refs/heads/feat/a", targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: "def" }, mergeStatus: "conflicts", isDraft: true,
    createdBy: { id: "guid-1", uniqueName: "mike@corp.com", displayName: "Mike" },
  }, ["mike-pr-steward-watching"], "https://dev.azure.com/o/p", "repo");
  assert.equal(pr.headBranch, "feat/a");
  assert.equal(pr.baseBranch, "main");
  assert.equal(pr.conflicting, true);
  assert.equal(pr.isDraft, true);
  assert.equal(pr.authorId, "guid-1");
  assert.equal(pr.url, "https://dev.azure.com/o/p/_git/repo/pullrequest/12");
});

test("bot comments are flagged in the task", () => {
  const t = buildTask({
    providerId: "p", pr: mapPr({ number: 1, title: "t", url: "u", headRefName: "f", baseRefName: "m", headRefOid: "s", labels: [], author: { login: "a" } }),
    failing: [], logs: {}, conflictFiles: [],
    comments: [{ id: "review:1", kind: "review", user: "linter", isBot: true, body: "nit", ref: {} }],
  });
  assert.match(t, /@linter \(bot\)/);
});
