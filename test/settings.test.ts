import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { parseConfig } from "../src/config.js";
import { Runner } from "../src/runner.js";
import { SettingsStore } from "../src/settings.js";
import { State } from "../src/state.js";
import { startUi } from "../src/ui.js";

const dir = mkdtempSync(join(tmpdir(), "steward-settings-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const base = () =>
  parseConfig(`
max_parallel = 0
[agent]
kind = "copilot"
max_ai_credits = 100
[defaults]
start = "label"
[[watch]]
provider = "github"
repo = "me/app"
`);

let n = 0;
const store = () => new SettingsStore(join(dir, `settings-${n++}.json`), base());

test("defaults come from the config file; no parallel limit by default", () => {
  const e = store().get();
  assert.equal(e.maxParallel, 0);
  assert.equal(e.paused, false);
  assert.equal(e.agent.kind, "copilot");
  assert.deepEqual(e.repos.map((r) => [r.id, r.enabled, r.source]), [["github:me/app", true, "config"]]);
});

test("general settings are validated, saved, and override the config", () => {
  const s = store();
  s.updateGeneral({ maxParallel: 3, pollSeconds: 30, agent: { kind: "claude", maxBudgetUsd: "2.5" } });
  const e = s.get();
  assert.equal(e.maxParallel, 3);
  assert.equal(e.pollSeconds, 30);
  assert.equal(e.agent.kind, "claude");
  assert.deepEqual(e.agent.command, ["claude"], "switching agents uses that agent's executable");
  assert.equal(e.agent.maxBudgetUsd, 2.5);
  assert.throws(() => s.updateGeneral({ maxParallel: -1 }), /Parallel limit/);
  assert.throws(() => s.updateGeneral({ agent: { maxAiCredits: 5 } }), /at least 30/);
  s.updateGeneral({ agent: { maxAiCredits: "" } });
  assert.equal(s.get().agent.maxAiCredits, undefined, "empty clears the cap");
});

test("repos can be added, toggled, configured, and removed", () => {
  const s = store();
  s.addRepo({ provider: "github", repo: "https://github.com/me/other.git", start: "auto", onlyMine: true });
  s.addRepo({ provider: "azure-devops", organization: "contoso", project: "Web", repo: "site", auth: "az" });
  let ids = s.get().repos.map((r) => r.id);
  assert.deepEqual(ids, ["github:me/app", "github:me/other", "ado:dev.azure.com/contoso/Web/site"]);
  const other = s.get().repos[1];
  assert.equal(other.cfg.start, "auto");
  assert.deepEqual(other.cfg.authors, ["@me"]);

  assert.throws(() => s.addRepo({ provider: "github", repo: "me/app" }), /already/);
  assert.throws(() => s.addRepo({ provider: "github", repo: "not a repo" }), /owner\/name/);

  s.updateRepo("github:me/app", { enabled: false, start: "auto", onlyMine: true });
  const app = s.get().repos[0];
  assert.equal(app.enabled, false);
  assert.equal(app.cfg.start, "auto");
  assert.deepEqual(app.cfg.authors, ["@me"]);

  assert.throws(() => s.removeRepo("github:me/app"), /config file/);
  s.removeRepo("github:me/other");
  ids = s.get().repos.map((r) => r.id);
  assert.deepEqual(ids, ["github:me/app", "ado:dev.azure.com/contoso/Web/site"]);
});

test("settings survive a restart", () => {
  const path = join(dir, "persist.json");
  new SettingsStore(path, base()).updateGeneral({ paused: true, maxParallel: 2 });
  const again = new SettingsStore(path, base()).get();
  assert.equal(again.paused, true);
  assert.equal(again.maxParallel, 2);
});

test("runner respects the limit and never queues the same PR twice", async () => {
  const r = new Runner(1);
  let active = 0;
  let peak = 0;
  const job = () => async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((x) => setTimeout(x, 50));
    active--;
  };
  assert.equal(r.submit({ key: "a", title: "", url: "" }, job()), true);
  assert.equal(r.submit({ key: "a", title: "", url: "" }, job()), false, "duplicate is skipped");
  r.submit({ key: "b", title: "", url: "" }, job());
  r.submit({ key: "c", title: "", url: "" }, job());
  await r.idle();
  assert.equal(peak, 1);

  const unlimited = new Runner(0);
  peak = 0;
  for (const k of ["x", "y", "z"]) unlimited.submit({ key: k, title: "", url: "" }, job());
  await unlimited.idle();
  assert.equal(peak, 3);
});

// ---------------------------------------------------------------------------
// settings page HTTP server
// ---------------------------------------------------------------------------

function http(port: number, method: string, path: string, opts: { body?: unknown; token?: string; host?: string } = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : undefined;
    const req = request(
      {
        host: "127.0.0.1", port, method, path,
        headers: {
          Host: opts.host ?? `127.0.0.1:${port}`,
          ...(data ? { "Content-Type": "application/json" } : {}),
          ...(opts.token ? { "X-Steward-Token": opts.token } : {}),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

test("settings page: serves the page, requires the token for writes, rejects foreign hosts", async () => {
  const settings = store();
  const ui = await startUi(0, {
    settings, runner: new Runner(), state: new State(join(dir, "state-ui.json")),
    configPath: "/tmp/steward.toml", version: "test", lastPoll: () => null, stopWatching: async () => {},
  });
  const port = Number(new URL(ui.url).port);
  try {
    const page = await http(port, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /mike-pr-steward/);
    assert.ok(page.text.includes(ui.token), "page carries the write token");

    const st = JSON.parse((await http(port, "GET", "/api/state")).text);
    assert.equal(st.maxParallel, 0);
    assert.equal(st.repos[0].id, "github:me/app");

    const noToken = await http(port, "POST", "/api/settings", { body: { maxParallel: 4 } });
    assert.equal(noToken.status, 403);
    assert.equal(settings.get().maxParallel, 0);

    const ok = await http(port, "POST", "/api/settings", { body: { maxParallel: 4 }, token: ui.token });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.text).maxParallel, 4);
    assert.equal(settings.get().maxParallel, 4);

    const bad = await http(port, "POST", "/api/settings", { body: { pollSeconds: 1 }, token: ui.token });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.text).error, /Poll interval/);

    const rebinding = await http(port, "GET", "/api/state", { host: "evil.example:80" });
    assert.equal(rebinding.status, 421, "requests for other hostnames are refused");

    const added = await http(port, "POST", "/api/repos/add", { body: { provider: "github", repo: "me/new" }, token: ui.token });
    assert.equal(added.status, 200);
    assert.ok(JSON.parse(added.text).repos.some((r: any) => r.id === "github:me/new"));
  } finally {
    ui.server.close();
  }
});

test("page script has no template literals that could break the embedded string", () => {
  const src = readFileSync(new URL("../../src/uiPage.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("<!DOCTYPE"), src.lastIndexOf("</html>"));
  assert.ok(!body.includes("`") && !body.includes("${"), "uiPage must not contain backticks or ${");
});

test("instructions and allowed commands from the settings page layer over the config file", () => {
  const cfg = parseConfig(`
instructions = "GLOBAL FROM FILE"
[[watch]]
provider = "github"
repo = "me/app"
instructions_file = "agents/app.md"
extra_allowed_tools = ["shell(make:*)"]
`, "/home/me/steward");
  const s = new SettingsStore(join(dir, `settings-instr.json`), cfg);
  s.updateGeneral({ globalInstructions: "GLOBAL FROM PAGE" });
  s.updateRepo("github:me/app", { instructions: "REPO FROM PAGE", allowedTools: "shell(acme:*)\nshell(npm:*)" });
  const r = s.get().repos[0];
  assert.deepEqual(r.cfg.ownerInstructions.map((i) => i.label), [
    "All repos", "All repos (settings page)", "This repo (agents/app.md)", "This repo (settings page)",
  ]);
  assert.equal(r.cfg.ownerInstructions[2].file, resolve("/home/me/steward", "agents/app.md"), "relative to the config file");
  assert.deepEqual(r.cfg.extraAllowedTools, ["shell(make:*)", "shell(acme:*)", "shell(npm:*)"]);
  assert.throws(() => s.updateRepo("github:me/app", { allowedTools: "rm -rf /" }), /permission rule/);
  assert.throws(() => s.updateGeneral({ globalInstructions: "x".repeat(20_001) }), /limited/);
});

test("work switches from the settings page override the config per repo and are validated", () => {
  const s = store();
  const cfgOf = () => s.get().repos.find((r) => r.id === "github:me/app")!.cfg;
  assert.equal(cfgOf().fixCi, true);
  assert.equal(cfgOf().autoMerge, false);
  s.updateRepo("github:me/app", { work: { fixCi: false, autoMerge: true } });
  assert.equal(cfgOf().fixCi, false);
  assert.equal(cfgOf().autoMerge, true);
  assert.equal(cfgOf().fixConflicts, true, "untouched switches keep the config value");
  assert.throws(() => s.updateRepo("github:me/app", { work: { launchMissiles: true } }), /Unknown switch/);
  assert.throws(() => s.updateRepo("github:me/app", { work: { fixCi: "yes" } }), /on or off/);
});
