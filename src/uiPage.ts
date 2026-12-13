// The settings page. Plain HTML/CSS/JS with no external requests. Rendering uses
// textContent only, so PR titles and log lines can't inject markup.
// (No template literals inside the script so this file stays a plain string.)
export const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mike-pr-steward</title>
<style>
  :root {
    --bg: #f6f7f9; --card: #ffffff; --text: #1d2026; --muted: #646b78; --line: #e3e6eb;
    --accent: #6639ba; --accent-soft: #efe9fb; --ok: #1a7f37; --ok-soft: #e6f4ea;
    --warn: #9a6700; --warn-soft: #fff4d6; --bad: #cf222e; --bad-soft: #ffebe9;
    --radius: 10px; --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1115; --card: #171a21; --text: #e6e8ec; --muted: #9aa1ad; --line: #2a2f3a;
      --accent: #a98bf0; --accent-soft: #2a2140; --ok: #4ac26b; --ok-soft: #13291b;
      --warn: #d4a72c; --warn-soft: #2e2510; --bad: #ff7b72; --bad-soft: #3a1618;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
    font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 28px 20px 60px; }
  header { display: flex; align-items: center; gap: 14px; margin-bottom: 22px; flex-wrap: wrap; }
  h1 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
  .sub { color: var(--muted); font-size: 13px; }
  .grow { flex: 1; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
    font-size: 12px; font-weight: 600; }
  .pill::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .pill.ok { color: var(--ok); background: var(--ok-soft); }
  .pill.warn { color: var(--warn); background: var(--warn-soft); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius);
    padding: 18px 20px; margin-bottom: 16px; }
  .card h2 { font-size: 15px; margin: 0 0 4px; }
  .card .hint { color: var(--muted); font-size: 13px; margin: 0 0 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px 18px; }
  label.f { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 600; }
  label.f span.h { font-weight: 400; color: var(--muted); font-size: 12px; }
  input[type=text], input[type=number], select {
    font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line);
    border-radius: 7px; padding: 7px 9px; min-width: 0; }
  input:focus, select:focus, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { font: inherit; font-weight: 600; border-radius: 7px; padding: 7px 14px; cursor: pointer;
    border: 1px solid var(--line); background: var(--card); color: var(--text); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { color: var(--bad); }
  button:disabled { opacity: .5; cursor: default; }
  .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .radio { display: flex; gap: 14px; align-items: center; font-weight: 400; }
  .radio label { display: inline-flex; gap: 6px; align-items: center; font-weight: 400; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 9px 8px; border-top: 1px solid var(--line); vertical-align: middle; }
  th { font-size: 12px; color: var(--muted); font-weight: 600; border-top: 0; }
  .repo-id { font-weight: 600; word-break: break-all; }
  .badge { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 1px 7px; margin-left: 6px; font-weight: 500; }
  .empty { color: var(--muted); padding: 6px 0; }
  .switch { position: relative; display: inline-block; width: 38px; height: 22px; flex: none; vertical-align: middle; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .switch span { position: absolute; inset: 0; background: var(--line); border-radius: 999px; transition: .15s; cursor: pointer; }
  .switch span::after { content: ""; position: absolute; left: 3px; top: 3px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: .15s; }
  .switch input:checked + span { background: var(--accent); }
  .switch input:checked + span::after { transform: translateX(16px); }
  .switch input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 2px; }
  .log { font: 12px/1.5 var(--mono); max-height: 320px; overflow: auto; background: var(--bg);
    border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
  .log .WARN { color: var(--warn); } .log .ERROR { color: var(--bad); }
  .log .t { color: var(--muted); }
  .job { display: flex; gap: 10px; align-items: center; padding: 8px 0; border-top: 1px solid var(--line); }
  .job:first-child { border-top: 0; }
  .job a { color: var(--accent); text-decoration: none; font-weight: 600; }
  .muted { color: var(--muted); }
  .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); padding: 10px 16px;
    border-radius: 8px; font-weight: 600; box-shadow: 0 6px 24px rgba(0,0,0,.18); display: none; max-width: 90vw; }
  .toast.ok { display: block; background: var(--ok-soft); color: var(--ok); }
  .toast.bad { display: block; background: var(--bad-soft); color: var(--bad); }
  .hide { display: none !important; }
  textarea { font: 13px/1.5 var(--mono); color: inherit; background: var(--bg); border: 1px solid var(--line);
    border-radius: 7px; padding: 8px 10px; width: 100%; resize: vertical; }
  .job .actions { margin-left: auto; display: flex; gap: 8px; }
  button.small { padding: 4px 10px; font-size: 12px; }
  tr.detail td { background: var(--bg); border-top: 0; padding: 14px 12px 16px; }
  .detail-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 18px; }
  @media (max-width: 720px) { .detail-grid { grid-template-columns: 1fr; } }
  .note { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .switches { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px 18px; margin: 4px 0 16px; }
  .switches .sw { display: flex; align-items: center; gap: 10px; font-size: 13px; }
  code { font: 12px var(--mono); background: var(--bg); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
  footer { color: var(--muted); font-size: 12px; margin-top: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>mike-pr-steward</h1>
      <div class="sub" id="sub">Connecting...</div>
    </div>
    <div class="grow"></div>
    <span class="pill ok" id="status">Running</span>
    <button id="pauseBtn">Pause all</button>
  </header>

  <section class="card">
    <h2>Working now</h2>
    <p class="hint">PRs the agent is fixing right now, and any waiting for a free slot.</p>
    <div id="jobs"></div>
  </section>

  <section class="card">
    <h2>Repositories</h2>
    <p class="hint">Turn a repo off to stop picking up new work there. Work already running finishes.</p>
    <table>
      <thead><tr><th>Repository</th><th>Starts</th><th>Only my PRs</th><th>On</th><th></th><th></th></tr></thead>
      <tbody id="repos"></tbody>
    </table>
    <div id="noRepos" class="empty hide">No repositories yet. Add one below.</div>

    <h2 style="margin-top:22px">Add a repository</h2>
    <form id="addForm" class="grid" style="margin-top:10px" autocomplete="off">
      <label class="f">Platform
        <select name="provider" id="addProvider">
          <option value="github">GitHub</option>
          <option value="azure-devops">Azure DevOps</option>
        </select>
      </label>
      <label class="f gh">Repository <input type="text" name="repo_gh" placeholder="owner/name" required></label>
      <label class="f ado hide">Organization <input type="text" name="organization" placeholder="contoso"></label>
      <label class="f ado hide">Project <input type="text" name="project" placeholder="Web"></label>
      <label class="f ado hide">Repository <input type="text" name="repo_ado" placeholder="storefront"></label>
      <label class="f ado hide">Sign-in
        <select name="auth"><option value="az">My az login (work account)</option><option value="pat">Personal access token (env var)</option></select>
      </label>
      <label class="f">Starts
        <select name="start"><option value="label">When labeled or asked</option><option value="auto">Automatically on new PRs</option></select>
      </label>
      <label class="f">Whose PRs
        <select name="onlyMine"><option value="1">Only mine</option><option value="0">Anyone's</option></select>
      </label>
      <div class="row" style="align-self:end"><button class="primary" type="submit">Add repository</button></div>
    </form>
  </section>

  <section class="card">
    <h2>Agent and limits</h2>
    <p class="hint">Changes apply on the next poll. Runs already in progress keep their settings.</p>
    <form id="genForm" autocomplete="off">
      <div class="grid">
        <label class="f">Coding agent
          <select name="kind"><option value="copilot">GitHub Copilot CLI</option><option value="claude">Claude Code</option></select>
        </label>
        <label class="f">Model <span class="h">Empty uses the agent's default.</span>
          <input type="text" name="model" placeholder="default">
        </label>
        <label class="f copilot-only">Per-run AI credit cap <span class="h">Empty for no cap. Minimum 30.</span>
          <input type="number" name="maxAiCredits" min="30" step="1" placeholder="no cap">
        </label>
        <label class="f claude-only hide">Per-run budget (USD) <span class="h">Empty for no cap.</span>
          <input type="number" name="maxBudgetUsd" min="0.01" step="0.01" placeholder="no cap">
        </label>
        <label class="f">Check for work every <span class="h">Seconds, 10 to 3600.</span>
          <input type="number" name="pollSeconds" min="10" max="3600" step="1">
        </label>
      </div>
      <div style="margin-top:16px">
        <div class="f" style="font-weight:600;margin-bottom:6px">PRs worked on at the same time</div>
        <div class="radio">
          <label><input type="radio" name="parallelMode" value="none"> No limit</label>
          <label><input type="radio" name="parallelMode" value="limit"> Limit to</label>
          <input type="number" name="maxParallel" min="1" max="64" step="1" style="width:80px">
        </div>
      </div>
      <div class="row" style="margin-top:18px"><button class="primary" type="submit">Save</button></div>
    </form>
  </section>

  <section class="card">
    <h2>Instructions for every repo</h2>
    <p class="hint">Given to the agent on every run, ahead of each repo's own <code>AGENTS.md</code>. Use this for how you like
      work done everywhere. For one repo's setup (say, a CLI that opens its dev container), use <b>Configure</b> on that repo.</p>
    <form id="globalForm">
      <textarea name="globalInstructions" rows="6" placeholder="Example: Keep commits small with clear messages. Run the repo's tests before committing when you can."></textarea>
      <div class="row" style="margin-top:12px"><button class="primary" type="submit">Save instructions</button></div>
    </form>
  </section>

  <section class="card">
    <h2>Pull requests</h2>
    <p class="hint">PRs being watched. Paused PRs hit the run cap; remove and re-add the label to resume.</p>
    <table><thead><tr><th>Pull request</th><th>Runs</th><th>Status</th><th></th></tr></thead><tbody id="prs"></tbody></table>
    <div id="noPrs" class="empty hide">No PRs being watched yet.</div>
  </section>

  <section class="card">
    <h2>Activity</h2>
    <div class="log" id="log"></div>
  </section>

  <footer id="footer"></footer>
</div>
<div class="toast" id="toast"></div>

<script>
(function () {
  var TOKEN = "__TOKEN__";
  var state = null;
  var formsLoaded = false;
  var openRepo = null; // repo id whose Configure panel is open

  function $(id) { return document.getElementById(id); }
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) for (var k in props) {
      if (k === "text") n.textContent = props[k];
      else if (k === "cls") n.className = props[k];
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), props[k]);
      else n.setAttribute(k, props[k]);
    }
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m " + (s % 60) + "s";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  }
  var toastTimer;
  function toast(msg, ok) {
    var t = $("toast");
    t.textContent = msg;
    t.className = "toast " + (ok ? "ok" : "bad");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = "toast"; }, ok ? 2200 : 6000);
  }

  function api(path, body) {
    return fetch(path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json", "X-Steward-Token": TOKEN } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
        return j;
      });
    });
  }

  function save(path, body, okMsg) {
    return api(path, body).then(function (s) { state = s; render(); if (okMsg) toast(okMsg, true); return true; })
      .catch(function (e) { toast(e.message, false); load(); return false; });
  }

  function switchEl(checked, onchange, label) {
    var input = el("input", { type: "checkbox", "aria-label": label });
    input.checked = checked;
    input.addEventListener("change", function () { onchange(input.checked); });
    return el("label", { cls: "switch" }, [input, el("span")]);
  }

  function ruleExample() {
    return state.agent.kind === "claude" ? "Bash(acme:*)" : "shell(acme:*)";
  }

  var WORK = [
    ["fixCi", "Fix failing checks"],
    ["rerunFlaky", "Re-run flaky checks once"],
    ["fixConflicts", "Resolve merge conflicts"],
    ["regenerateLockfiles", "Regenerate conflicted lockfiles"],
    ["addressComments", "Address reviewer comments"],
    ["includeBots", "Act on review bot findings"],
    ["replyToComments", "Reply to comments"],
    ["resolveThreads", "Resolve threads it fixed"],
    ["includeDrafts", "Work on draft PRs"],
    ["autoMerge", "Turn on auto-merge when green"]
  ];

  function workSwitches(r) {
    return el("div", { cls: "switches", role: "group", "aria-label": "What it works on in " + r.id }, WORK.map(function (w) {
      return el("div", { cls: "sw" }, [switchEl(!!r.work[w[0]], function (v) {
        var work = {}; work[w[0]] = v;
        save("/api/repos/update", { id: r.id, work: work }, w[1] + (v ? ": on" : ": off"));
      }, w[1] + " in " + r.id), el("span", { text: w[1] })]);
    }));
  }

  function detailRow(r) {
    var instr = el("textarea", { rows: "7", "aria-label": "Instructions for " + r.id,
      placeholder: "Example: This repo builds inside a dev container. Run commands with 'acme dev exec -- <command>', for example 'acme dev exec -- npm test'." });
    instr.value = r.instructions || "";
    var tools = el("textarea", { rows: "7", "aria-label": "Allowed commands for " + r.id, placeholder: ruleExample() + "\n" + (state.agent.kind === "claude" ? "Bash(npm test:*)" : "shell(npm:*)") });
    tools.value = (r.allowedTools || []).join("\n");
    var cfgNotes = [];
    if (r.fromConfig.instructions.length) cfgNotes.push("Also from your config file: " + r.fromConfig.instructions.join(", ") + ".");
    if (r.fromConfig.allowedTools.length) cfgNotes.push("Allowed in your config file: " + r.fromConfig.allowedTools.join(", ") + ".");
    var saveBtn = el("button", { cls: "primary", type: "button", text: "Save", onclick: function () {
      save("/api/repos/update", { id: r.id, instructions: instr.value, allowedTools: tools.value }, "Saved")
        .then(function (ok) { if (ok) { openRepo = null; renderRepos(true); } });
    } });
    var cancelBtn = el("button", { type: "button", text: "Close", onclick: function () { openRepo = null; renderRepos(true); } });
    return el("tr", { cls: "detail" }, [el("td", { colspan: "6" }, [
      el("h3", { cls: "h", text: "What it works on" }),
      workSwitches(r),
      el("div", { cls: "detail-grid" }, [
        el("label", { cls: "f" }, ["Instructions for this repo",
          el("span", { cls: "h", text: "Setup the agent needs here: how to build, test, or enter the dev environment." }), instr]),
        el("label", { cls: "f" }, ["Extra allowed commands",
          el("span", { cls: "h", text: "One rule per line, in the agent's syntax. A command your instructions mention must be allowed here, e.g. " + ruleExample() + "." }), tools])
      ]),
      cfgNotes.length ? el("div", { cls: "note", text: cfgNotes.join(" ") }) : null,
      el("div", { cls: "row", style: "margin-top:12px" }, [saveBtn, cancelBtn])
    ])]);
  }

  function renderRepos(force) {
    var body = $("repos");
    if (!force && (openRepo || body.contains(document.activeElement))) return; // don't fight the user mid-edit
    body.textContent = "";
    $("noRepos").classList.toggle("hide", state.repos.length > 0);
    state.repos.forEach(function (r) {
      var start = el("select", { "aria-label": "Start mode for " + r.id, onchange: function (e) {
        save("/api/repos/update", { id: r.id, start: e.target.value }, "Saved");
      } }, [
        el("option", { value: "label", text: "When labeled or asked" }),
        el("option", { value: "auto", text: "Automatically" })
      ]);
      start.value = r.start;
      var mine = el("input", { type: "checkbox", "aria-label": "Only my PRs in " + r.id });
      mine.checked = r.onlyMine;
      mine.addEventListener("change", function () { save("/api/repos/update", { id: r.id, onlyMine: mine.checked }, "Saved"); });
      var remove = r.source === "settings"
        ? el("button", { cls: "small danger", type: "button", text: "Remove", onclick: function () {
            if (confirm("Stop watching " + r.id + "?")) save("/api/repos/remove", { id: r.id }, "Removed");
          } })
        : el("span", { cls: "muted", text: "in config file", title: "Defined in your config file; edit it there to remove." });
      body.appendChild(el("tr", null, [
        el("td", null, [el("span", { cls: "repo-id", text: r.id.replace(/^github:/, "").replace(/^ado:/, "") }),
          el("span", { cls: "badge", text: r.provider === "github" ? "GitHub" : "Azure DevOps" })]),
        el("td", null, [start]),
        el("td", null, [mine]),
        el("td", null, [switchEl(r.enabled, function (v) { save("/api/repos/update", { id: r.id, enabled: v }, v ? "Turned on" : "Turned off"); }, "Watch " + r.id)]),
        el("td", null, [el("button", { cls: "small", type: "button", text: openRepo === r.id ? "Close" : "Configure",
          "aria-expanded": String(openRepo === r.id), onclick: function () { openRepo = openRepo === r.id ? null : r.id; renderRepos(true); } })]),
        el("td", null, [remove])
      ]));
      if (openRepo === r.id) body.appendChild(detailRow(r));
    });
  }

  function renderJobs() {
    var box = $("jobs");
    box.textContent = "";
    if (!state.jobs.length) { box.appendChild(el("div", { cls: "empty", text: "Nothing running." })); return; }
    state.jobs.forEach(function (j) {
      var pill = j.cancelling ? el("span", { cls: "pill warn", text: "Cancelling" })
        : j.running ? el("span", { cls: "pill ok", text: "Running " + ago(j.startedAt) })
                    : el("span", { cls: "pill warn", text: "Waiting " + ago(j.queuedAt) });
      var actions = el("span", { cls: "actions" }, j.cancelling ? [] : [
        el("button", { cls: "small", type: "button", text: j.running ? "Cancel" : "Remove from queue", onclick: function () {
          if (j.running && !confirm("Cancel this run? The agent is stopped, its changes are thrown away, and nothing is pushed. The PR stays watched.")) return;
          save("/api/jobs/cancel", { key: j.key }, j.running ? "Cancelled. Nothing was pushed." : "Removed from queue");
        } }),
        el("button", { cls: "small danger", type: "button", text: "Stop watching", onclick: function () { stopPr(j.key); } })
      ]);
      var link = /^https?:\/\//.test(j.url) ? el("a", { href: j.url, target: "_blank", rel: "noopener", text: j.title || j.key })
                                           : el("span", { text: j.title || j.key });
      box.appendChild(el("div", { cls: "job" }, [pill, link, el("span", { cls: "muted", text: j.key }), actions]));
    });
  }

  function renderPrs() {
    var body = $("prs");
    body.textContent = "";
    $("noPrs").classList.toggle("hide", state.prs.length > 0);
    var busy = {};
    state.jobs.forEach(function (j) { busy[j.key] = j.running ? "Working" : "Waiting"; });
    state.prs.forEach(function (p) {
      var status = busy[p.key] || (p.paused ? "Paused (run cap)" : "Watching");
      body.appendChild(el("tr", null, [el("td", { text: p.key }), el("td", { text: String(p.runs) }), el("td", { text: status }),
        el("td", null, [el("button", { cls: "small danger", type: "button", text: "Stop watching", onclick: function () { stopPr(p.key); } })])]));
    });
  }

  function stopPr(key) {
    if (!confirm("Stop watching " + key + "? Any run is cancelled without pushing, and the label is removed. Add the label or comment the start command to bring it back.")) return;
    save("/api/prs/stop", { key: key }, "Stopped watching");
  }

  function renderLog() {
    var box = $("log");
    var atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
    box.textContent = "";
    if (!state.log.length) box.appendChild(el("div", { cls: "muted", text: "No activity yet." }));
    state.log.forEach(function (l) {
      box.appendChild(el("div", { cls: l.level }, [el("span", { cls: "t", text: l.t.slice(11, 19) + " " }), l.msg]));
    });
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function fillGeneral() {
    var f = $("genForm");
    f.kind.value = state.agent.kind;
    f.model.value = state.agent.model || "";
    f.maxAiCredits.value = state.agent.maxAiCredits == null ? "" : state.agent.maxAiCredits;
    f.maxBudgetUsd.value = state.agent.maxBudgetUsd == null ? "" : state.agent.maxBudgetUsd;
    f.pollSeconds.value = state.pollSeconds;
    var limited = state.maxParallel > 0;
    f.parallelMode.value = limited ? "limit" : "none";
    f.maxParallel.value = limited ? state.maxParallel : 2;
    f.maxParallel.disabled = !limited;
    agentFields();
  }

  function agentFields() {
    var claude = $("genForm").kind.value === "claude";
    document.querySelectorAll(".claude-only").forEach(function (n) { n.classList.toggle("hide", !claude); });
    document.querySelectorAll(".copilot-only").forEach(function (n) { n.classList.toggle("hide", claude); });
  }

  function render() {
    var running = state.jobs.filter(function (j) { return j.running; }).length;
    $("status").textContent = state.paused ? "Paused" : "Running";
    $("status").className = "pill " + (state.paused ? "warn" : "ok");
    $("pauseBtn").textContent = state.paused ? "Resume" : "Pause all";
    $("sub").textContent = (state.lastPoll ? "Last checked " + ago(state.lastPoll) + " ago" : "Starting up") +
      " · " + running + " running" + " · " + (state.maxParallel > 0 ? "limit " + state.maxParallel : "no parallel limit");
    $("footer").textContent = "v" + state.version + " · config: " + state.configPath + " · changes made here are saved next to your state file and override the config file.";
    renderJobs(); renderRepos(); renderPrs(); renderLog();
    if (!formsLoaded) { fillGeneral(); $("globalForm").globalInstructions.value = state.globalInstructions || ""; formsLoaded = true; }
  }

  function load() {
    return api("/api/state").then(function (s) { state = s; render(); })
      .catch(function () { $("sub").textContent = "Can't reach the steward. Is it still running?"; });
  }

  $("pauseBtn").addEventListener("click", function () {
    save("/api/settings", { paused: !state.paused }, state.paused ? "Resumed" : "Paused. Running work will finish.");
  });

  var gen = $("genForm");
  gen.kind.addEventListener("change", agentFields);
  Array.prototype.forEach.call(gen.parallelMode, function (r) {
    r.addEventListener("change", function () { gen.maxParallel.disabled = gen.parallelMode.value !== "limit"; });
  });
  gen.addEventListener("submit", function (e) {
    e.preventDefault();
    var body = {
      pollSeconds: gen.pollSeconds.value,
      maxParallel: gen.parallelMode.value === "limit" ? gen.maxParallel.value : 0,
      agent: { kind: gen.kind.value, model: gen.model.value }
    };
    if (gen.kind.value === "claude") body.agent.maxBudgetUsd = gen.maxBudgetUsd.value;
    else body.agent.maxAiCredits = gen.maxAiCredits.value;
    save("/api/settings", body, "Saved").then(function (ok) { if (ok) fillGeneral(); });
  });

  $("globalForm").addEventListener("submit", function (e) {
    e.preventDefault();
    save("/api/settings", { globalInstructions: $("globalForm").globalInstructions.value }, "Instructions saved");
  });

  var add = $("addForm");
  function providerFields() {
    var ado = add.provider.value === "azure-devops";
    document.querySelectorAll("#addForm .ado").forEach(function (n) { n.classList.toggle("hide", !ado); });
    document.querySelectorAll("#addForm .gh").forEach(function (n) { n.classList.toggle("hide", ado); });
    add.repo_gh.required = !ado;
  }
  add.provider.addEventListener("change", providerFields);
  add.addEventListener("submit", function (e) {
    e.preventDefault();
    var ado = add.provider.value === "azure-devops";
    save("/api/repos/add", {
      provider: add.provider.value,
      repo: ado ? add.repo_ado.value : add.repo_gh.value,
      organization: add.organization.value,
      project: add.project.value,
      auth: add.auth.value,
      start: add.start.value,
      onlyMine: add.onlyMine.value === "1"
    }, "Added").then(function (ok) { if (ok) add.reset(); providerFields(); });
  });
  providerFields();

  load();
  setInterval(load, 3000);
})();
</script>
</body>
</html>`;
