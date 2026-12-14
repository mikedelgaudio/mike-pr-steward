// End-to-end tests for the Azure DevOps provider against a local server that speaks
// the parts of the Azure DevOps REST API the steward uses.
//
// Ways the provider can fail that these tests cover:
// - A request hangs (network stall, overloaded service): the poll must not hang with it.
// - Azure DevOps rate-limits with 429 + Retry-After: requests must stop until then.
// - The cached `az` token stops working early (401): get a new one once, not loop.
// - The PAT is wrong or lacks access (401/403) or a name is wrong (404): fail clearly,
//   as a problem the owner must fix rather than one to retry.
// - More open PRs than one page: PRs past the first page must not be missed.
// - A failed build-validation result from an earlier push is still reported: the agent
//   must not be sent to fix code that has been replaced. A build that can't be matched
//   to a commit still counts, so real failures aren't dropped.
// - Resolving a thread must change only that thread, to the Resolved ("fixed") status.
// - A PR's fingerprint misses a push, a vote or a label change, or changes when nothing did.
// - With only my PRs, other people's PRs are still listed (each costing a labels call).
// - Throttling warnings on successful responses (Retry-After, delayed requests, usage
//   budget nearly spent) are ignored until requests start failing.
// - A flaky re-run retries the wrong build, or tries to retry a status that has no build.
// - Auto-complete is set for a commit nobody checked (pushed after the check), under the
//   wrong identity or merge strategy, or a rejecting / waiting reviewer goes unnoticed.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { WatchConfig } from "../src/config.js";
import { AzureDevOpsProvider, mapAdoPr } from "../src/providers/azureDevOps.js";
import { ProviderError, type Comment, type PullRequest } from "../src/types.js";

const BUILD_POLICY = "0609b952-1397-4640-95ec-e00a01b2c241";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

type Handler = (req: IncomingMessage, url: URL, body: any) => { status?: number; headers?: Record<string, string>; json?: unknown } | "hang";

let server: Server;
let base: string;
let routes: Map<string, Handler>;
let hits: { method: string; path: string; auth: string; body: any }[];
let dir: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "steward-ado-"));
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const body = raw ? JSON.parse(raw) : undefined;
      hits.push({ method: req.method!, path: url.pathname, auth: String(req.headers.authorization ?? ""), body });
      const h = routes.get(`${req.method} ${url.pathname}`);
      const out = h ? h(req, url, body) : { status: 404, json: { message: "no route" } };
      if (out === "hang") return; // never answer
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json", ...out.headers });
      res.end(out.json === undefined ? "" : JSON.stringify(out.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  routes = new Map();
  hits = [];
  AzureDevOpsProvider.requestTimeoutMs = 30_000;
  process.env.STEWARD_TEST_PAT = "secret";
});

const P = "/org/Proj/_apis/git/repositories/app";

function provider(auth: "pat" | "az" = "pat") {
  const cfg = { provider: "azure-devops", organization: `${base}/org`, project: "Proj", repo: "app", auth, patEnv: "STEWARD_TEST_PAT" } as WatchConfig;
  return new AzureDevOpsProvider(cfg);
}

const adoPr = (id: number) => ({
  pullRequestId: id, title: `PR ${id}`, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/main",
  lastMergeSourceCommit: { commitId: HEAD }, mergeStatus: "succeeded", labels: [{ name: "x", active: true }],
  createdBy: { displayName: "Mike", uniqueName: "mike@contoso.com", id: "u1" }, repository: { project: { id: "proj-id" } },
});

async function rejects(p: Promise<unknown>, check: (e: ProviderError) => void) {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ProviderError, `expected ProviderError, got ${e}`);
    check(e);
    return;
  }
  assert.fail("expected the call to fail");
}

test("a request that never answers times out as a temporary error", async () => {
  routes.set(`GET ${P}/pullrequests`, () => "hang");
  AzureDevOpsProvider.requestTimeoutMs = 300;
  const t0 = Date.now();
  await rejects(provider().listOpen(), (e) => {
    assert.equal(e.transient, true);
    assert.match(e.message, /no response after/);
  });
  assert.ok(Date.now() - t0 < 5000);
});

test("a 429 with Retry-After stops all requests until then", async () => {
  routes.set(`GET ${P}/pullrequests`, () => ({ status: 429, headers: { "Retry-After": "60" }, json: { message: "slow down" } }));
  const p = provider();
  await rejects(p.listOpen(), (e) => assert.equal(e.transient, true));
  await rejects(p.listOpen(), (e) => assert.match(e.message, /rate limited, retrying in \d+s/));
  assert.equal(hits.length, 1, "the second call never reached the server");
});

test("server errors are temporary; wrong names and missing access are not, and say what to check", async () => {
  routes.set(`GET ${P}/pullrequests`, () => ({ status: 503, json: {} }));
  await rejects(provider().listOpen(), (e) => assert.equal(e.transient, true));

  routes.set(`GET ${P}/pullrequests`, () => ({ status: 404, json: {} }));
  await rejects(provider().listOpen(), (e) => {
    assert.equal(e.transient, false);
    assert.match(e.message, /check organization, project and repo names/);
  });

  routes.set(`GET ${P}/pullrequests`, () => ({ status: 401, json: {} }));
  await rejects(provider("pat").listOpen(), (e) => {
    assert.equal(e.transient, false);
    assert.match(e.message, /az login|PAT/);
  });
  assert.equal(hits.filter((h) => h.path.endsWith("/pullrequests")).length, 3, "a PAT 401 is not retried");
});

test("a 401 with an az token gets one fresh token and retries once", async () => {
  // Fake `az` that hands out token-1, token-2, ... on each call.
  const bin = join(dir, "bin");
  const counter = join(dir, "az-count");
  writeFileSync(counter, "0");
  const script = `const fs=require("fs");const n=Number(fs.readFileSync(${JSON.stringify(counter)},"utf8"))+1;fs.writeFileSync(${JSON.stringify(counter)},String(n));console.log("token-"+n);`;
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "az-fake.cjs"), script);
  writeFileSync(join(bin, "az"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "az-fake.cjs")}"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "az.cmd"), `@"${process.execPath}" "${join(bin, "az-fake.cjs")}"\r\n`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
  try {
    routes.set(`GET ${P}/pullrequests`, (req) =>
      req.headers.authorization === "Bearer token-2" ? { json: { value: [adoPr(1)] } } : { status: 401, json: {} });
    const prs = await provider("az").listOpen();
    assert.equal(prs.length, 1);
    assert.deepEqual(hits.map((h) => h.auth), ["Bearer token-1", "Bearer token-2"]);

    // Still unauthorized after the refresh: fail, don't loop.
    routes.set(`GET ${P}/pullrequests`, () => ({ status: 401, json: {} }));
    hits = [];
    await rejects(provider("az").listOpen(), (e) => assert.equal(e.transient, false));
    assert.equal(hits.length, 2);
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(readFileSync(counter, "utf8"), "4");
});

test("open PRs past the first page are listed", async () => {
  const all = Array.from({ length: 250 }, (_, i) => adoPr(i + 1));
  routes.set(`GET ${P}/pullrequests`, (_req, url) => {
    const top = Number(url.searchParams.get("$top"));
    const skip = Number(url.searchParams.get("$skip"));
    return { json: { value: all.slice(skip, skip + top) } };
  });
  const prs = await provider().listOpen();
  assert.equal(prs.length, 250);
  assert.equal(new Set(prs.map((p) => p.id)).size, 250);
  assert.equal(hits.length, 3);
});

test("a failed build from an earlier push is ignored; current and unmatched failures are kept", async () => {
  const evaluation = (buildId: number, name: string) => ({
    configuration: { type: { id: BUILD_POLICY }, settings: { displayName: name } }, status: "rejected", context: { buildId },
  });
  routes.set(`GET ${P}/pullrequests/1/statuses`, () => ({ json: { value: [] } }));
  routes.set("GET /org/Proj/_apis/policy/evaluations", () => ({
    json: { value: [evaluation(11, "old push"), evaluation(12, "this push"), evaluation(13, "unknown commit")] },
  }));
  routes.set("GET /org/Proj/_apis/build/builds/11", () => ({ json: { triggerInfo: { "pr.sourceSha": OLD } } }));
  routes.set("GET /org/Proj/_apis/build/builds/12", () => ({ json: { triggerInfo: { "pr.sourceSha": HEAD.toUpperCase() } } }));
  routes.set("GET /org/Proj/_apis/build/builds/13", () => ({ json: {} }));
  const pr = { id: "1", headSha: HEAD, raw: adoPr(1) } as unknown as PullRequest;
  const checks = await provider().checks(pr);
  assert.deepEqual(checks.map((c) => `${c.name}:${c.state}`).sort(), ["this push:failed", "unknown commit:failed"]);
});

test("resolving marks just that thread Resolved", async () => {
  routes.set(`PATCH ${P}/pullrequests/1/threads/77`, () => ({ json: { id: 77, status: "fixed" } }));
  const pr = { id: "1" } as PullRequest;
  const c = { id: "77:1", ref: { threadId: 77, commentId: 1 } } as unknown as Comment;
  await provider().resolveThread(pr, c);
  assert.deepEqual(hits.map((h) => [h.method, h.path, h.body]), [["PATCH", `${P}/pullrequests/1/threads/77`, { status: 2 }]]);
});

test("auto-complete is set as the signed-in user with the chosen strategy, and refused if the head moved", async () => {
  routes.set("GET /org/_apis/connectionData", () => ({ json: { authenticatedUser: { id: "me-id" } } }));
  routes.set(`GET ${P}/pullrequests/1`, () => ({ json: adoPr(1) }));
  routes.set(`PATCH ${P}/pullrequests/1`, () => ({ json: {} }));
  const pr = { id: "1", headSha: HEAD } as PullRequest;
  const p = provider();
  await p.enableAutoMerge(pr, "merge");
  const patch = hits.find((h) => h.method === "PATCH")!;
  assert.deepEqual(patch.body, {
    autoCompleteSetBy: { id: "me-id" },
    completionOptions: { mergeStrategy: "noFastForward", deleteSourceBranch: false },
  });

  hits = [];
  await rejects(p.enableAutoMerge({ id: "1", headSha: OLD } as PullRequest, "squash"), (e) => {
    assert.equal(e.transient, false);
    assert.match(e.message, /pushed to since it was checked/);
  });
  assert.ok(!hits.some((h) => h.method === "PATCH"), "nothing set for a commit that wasn't checked");

  hits = [];
  await p.disableAutoMerge(pr);
  assert.deepEqual(hits.map((h) => [h.method, h.body]), [["PATCH", { autoCompleteSetBy: { id: "00000000-0000-0000-0000-000000000000" } }]]);
});

test("reviewer votes and existing auto-complete are read from the PR", async () => {
  routes.set(`GET ${P}/pullrequests`, () => ({
    json: {
      value: [
        { ...adoPr(1), reviewers: [{ vote: 10 }, { vote: -5 }] },
        { ...adoPr(2), reviewers: [{ vote: -10 }] },
        { ...adoPr(3), reviewers: [{ vote: 5 }, { vote: 0 }], autoCompleteSetBy: { id: "someone" } },
        { ...adoPr(4), autoCompleteSetBy: { id: "00000000-0000-0000-0000-000000000000" } },
      ],
    },
  }));
  const prs = await provider().listOpen();
  assert.deepEqual(prs.map((p) => [p.id, p.changesRequested, p.autoMerge]), [
    ["1", true, false], ["2", true, false], ["3", false, true], ["4", false, false],
  ]);
});

test("re-running flaky build validations retries just those builds", async () => {
  routes.set("PATCH /org/Proj/_apis/build/builds/11", () => ({ json: {} }));
  const failing = [
    { name: "ci", state: "failed", url: "", logRef: "11" },
    { name: "external status", state: "failed", url: "" },
  ] as const;
  const names = await provider().rerunFailed({ id: "1" } as PullRequest, [...failing]);
  assert.deepEqual(names, ["ci"]);
  assert.deepEqual(hits.map((h) => [h.method, h.path]), [["PATCH", "/org/Proj/_apis/build/builds/11"]]);
});

test("only my PRs: the list asks for the signed-in user's PRs, so others cost nothing", async () => {
  routes.set("GET /org/_apis/connectionData", () => ({ json: { authenticatedUser: { id: "me-id" } } }));
  routes.set(`GET ${P}/pullrequests`, (_req, url) => ({
    json: { value: url.searchParams.get("searchCriteria.creatorId") === "me-id" ? [adoPr(1)] : [adoPr(1), adoPr(2), adoPr(3)] },
  }));
  const prs = await provider().listOpen(undefined, true);
  assert.deepEqual(prs.map((p) => p.id), ["1"]);
  const list = hits.filter((h) => h.path === `${P}/pullrequests`);
  assert.equal(list.length, 1);
});

test("throttling warnings on successful responses pause requests before they fail", async () => {
  const cases: [string, Record<string, string>][] = [
    ["Retry-After", { "Retry-After": "30" }],
    ["delayed", { "X-RateLimit-Delay": "2.5" }],
    ["budget low", { "X-RateLimit-Limit": "200", "X-RateLimit-Remaining": "10", "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 120) }],
  ];
  for (const [what, headers] of cases) {
    hits = [];
    routes.set(`GET ${P}/pullrequests`, () => ({ headers, json: { value: [] } }));
    const p = provider();
    assert.deepEqual(await p.listOpen(), [], `${what}: the response itself is still used`);
    await rejects(p.listOpen(), (e) => {
      assert.equal(e.transient, true);
      assert.match(e.message, /rate limited, retrying in \d+s/);
    });
    assert.equal(hits.length, 1, `${what}: the next request never went out`);
  }

  // Plenty of budget left: no pause.
  hits = [];
  routes.set(`GET ${P}/pullrequests`, () => ({ headers: { "X-RateLimit-Limit": "200", "X-RateLimit-Remaining": "150" }, json: { value: [] } }));
  const p = provider();
  await p.listOpen();
  await p.listOpen();
  assert.equal(hits.length, 2);
});

test("the fingerprint moves with pushes, votes, labels and merge status, and only then", () => {
  const fp = (p: any, labels = ["x"]) => mapAdoPr(p, labels, "w", "app").fingerprint;
  const p = { ...adoPr(1), reviewers: [{ id: "r1", vote: 0 }] };
  assert.equal(fp(p), fp({ ...p }));
  assert.notEqual(fp(p), fp({ ...p, lastMergeSourceCommit: { commitId: OLD } }), "push");
  assert.notEqual(fp(p), fp({ ...p, reviewers: [{ id: "r1", vote: 10 }] }), "vote");
  assert.notEqual(fp(p), fp(p, ["x", "y"]), "label");
  assert.notEqual(fp(p), fp({ ...p, mergeStatus: "conflicts" }), "conflict");
});
