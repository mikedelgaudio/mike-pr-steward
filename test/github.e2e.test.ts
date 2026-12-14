// End-to-end tests for the GitHub provider's auto-merge calls, against a fake `gh` on
// PATH that records its arguments.
//
// Ways it can fail that these tests cover:
// - Auto-merge is turned on without pinning the head commit, so a later push could merge
//   unchecked, or with the wrong merge method.
// - Turning it off doesn't use the auto-merge switch (and merges or closes instead).
// - With only my PRs, everyone's PRs are still listed.
// - A PR's fingerprint misses a change (a comment, a finished check), so a quiet PR is
//   read late; or it changes when nothing did, so nothing is ever skipped.
// - A changes-requested review or an existing auto-merge isn't noticed.
// - A flaky re-run re-runs the same workflow run twice, or tries to re-run non-Actions checks.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import type { WatchConfig } from "../src/config.js";
import { GitHubProvider, mapPr } from "../src/providers/github.js";
import type { PullRequest } from "../src/types.js";

let dir: string;
let argsFile: string;
let oldPath: string | undefined;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "steward-gh-"));
  argsFile = join(dir, "args.jsonl");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const list = [
    { number: 1, title: "a", url: "u", headRefName: "f", baseRefName: "main", headRefOid: "abc", reviewDecision: "CHANGES_REQUESTED", autoMergeRequest: null },
    { number: 2, title: "b", url: "u", headRefName: "g", baseRefName: "main", headRefOid: "def", reviewDecision: "APPROVED", autoMergeRequest: { mergeMethod: "SQUASH" } },
  ];
  const script =
    `const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(argsFile)},JSON.stringify(a)+"\\n");` +
    `if(a[0]==="pr"&&a[1]==="list")console.log(${JSON.stringify(JSON.stringify(list))});`;
  writeFileSync(join(bin, "gh-fake.cjs"), script);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "gh-fake.cjs")}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "gh.cmd"), `@"${process.execPath}" "${join(bin, "gh-fake.cjs")}" %*\r\n`);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
});

after(() => {
  process.env.PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

const calls = () => readFileSync(argsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
const provider = () => new GitHubProvider({ provider: "github", repo: "me/app" } as WatchConfig);

test("auto-merge is pinned to the checked commit and uses the configured method; off uses --disable-auto", async () => {
  writeFileSync(argsFile, "");
  const pr = { id: "7", headSha: "abc123" } as PullRequest;
  await provider().enableAutoMerge(pr, "rebase");
  await provider().disableAutoMerge(pr);
  assert.deepEqual(calls(), [
    ["pr", "merge", "7", "--repo", "me/app", "--auto", "--rebase", "--match-head-commit", "abc123"],
    ["pr", "merge", "7", "--repo", "me/app", "--disable-auto"],
  ]);
});

test("changes-requested reviews and existing auto-merge are read from the PR list", async () => {
  writeFileSync(argsFile, "");
  const prs = await provider().listOpen();
  assert.deepEqual(prs.map((p) => [p.id, p.changesRequested, p.autoMerge]), [["1", true, false], ["2", false, true]]);
  const listArgs = calls()[0];
  assert.match(listArgs[listArgs.indexOf("--json") + 1], /reviewDecision,autoMergeRequest/);
});

test("flaky re-runs ask GitHub to re-run each failed Actions run once", async () => {
  writeFileSync(argsFile, "");
  const names = await provider().rerunFailed({ id: "7" } as PullRequest, [
    { name: "unit", state: "failed", url: "", logRef: "42" },
    { name: "lint", state: "failed", url: "", logRef: "42" },
    { name: "external", state: "failed", url: "" },
  ]);
  assert.deepEqual(names, ["unit", "lint"]);
  assert.deepEqual(calls(), [["run", "rerun", "42", "--failed", "--repo", "me/app"]]);
});

test("only my PRs: the list is filtered by GitHub", async () => {
  writeFileSync(argsFile, "");
  await provider().listOpen(undefined, true);
  const args = calls()[0];
  assert.deepEqual(args.slice(args.indexOf("--author"), args.indexOf("--author") + 2), ["--author", "@me"]);
  writeFileSync(argsFile, "");
  await provider().listOpen();
  assert.ok(!calls()[0].includes("--author"));
});

test("the fingerprint moves with comments (updatedAt) and check results, and only then", () => {
  const base = { number: 1, headRefOid: "abc", mergeable: "MERGEABLE", updatedAt: "2026-12-01T00:00:00Z", labels: [{ name: "x" }],
    statusCheckRollup: [{ __typename: "CheckRun", name: "unit", status: "IN_PROGRESS" }] };
  const fp = (p: any) => mapPr(p).fingerprint;
  assert.equal(fp(base), fp({ ...base }), "same data, same fingerprint");
  assert.notEqual(fp(base), fp({ ...base, updatedAt: "2026-12-01T00:05:00Z" }), "a comment moves updatedAt");
  assert.notEqual(fp(base), fp({ ...base, statusCheckRollup: [{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "FAILURE" }] }), "a check finished");
});
