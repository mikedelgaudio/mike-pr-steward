// Stand-in for the `copilot` / `claude` CLIs used by the end-to-end tests.
// Reads the task file, edits or resolves files, commits, and prints output in
// the shape the real CLI produces: plain text for `copilot -p --silent`, a JSON
// envelope for `claude -p --output-format json`.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-agent 0.0.0");
  process.exit(0);
}
const isClaude = args.includes("--output-format") && args[args.indexOf("--output-format") + 1] === "json";

// Guardrail flags must always be present.
const required = isClaude
  ? ["--disallowedTools", "Bash(git push:*)", "--safe-mode"]
  : ["--disable-builtin-mcps", "--deny-tool=shell(git push)", "--no-custom-instructions"];
for (const r of required) {
  if (!args.includes(r)) {
    console.error(`missing guardrail ${r}`);
    process.exit(3);
  }
}

const task = readFileSync(".steward-task.md", "utf8");
if (process.env.FAKE_AGENT_PID_FILE) writeFileSync(process.env.FAKE_AGENT_PID_FILE, String(process.pid));
if (process.env.FAKE_AGENT_ARGS_FILE) writeFileSync(process.env.FAKE_AGENT_ARGS_FILE, JSON.stringify(args));
const t0 = Date.now();
if (process.env.FAKE_AGENT_SLEEP_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AGENT_SLEEP_MS)));
if (process.env.FAKE_AGENT_TIMELINE_FILE) appendFileSync(process.env.FAKE_AGENT_TIMELINE_FILE, `${t0} ${Date.now()}\n`);
const commentId = /\[id=([^\s\]]+)/.exec(task)?.[1];

if (process.env.FAKE_AGENT_TASK_LOG) appendFileSync(process.env.FAKE_AGENT_TASK_LOG, task + "\n=====\n");
// Calls the failure flaky: changes nothing and asks for a re-run.
const flaky = !!process.env.FAKE_AGENT_RERUN;
const conflictSection = task.split("## Merge conflict")[1]?.split("Resolve every")[0] ?? "";
const conflicts = [...conflictSection.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
if (flaky) {
  // no code change
} else if (conflicts.length) {
  for (const f of conflicts) writeFileSync(f, "resolved\n");
  execFileSync("git", ["add", ...conflicts]);
  execFileSync("git", ["commit", "--no-edit"]);
} else {
  appendFileSync("app.txt", "fixed by steward\n");
  execFileSync("git", ["add", "app.txt"]);
  execFileSync("git", ["commit", "-m", "steward: address review"]);
}

// Simulate an agent that has already committed locally when it gets cancelled.
if (process.env.FAKE_AGENT_SLEEP_AFTER_COMMIT_MS) {
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AGENT_SLEEP_AFTER_COMMIT_MS)));
}

const body = {
  summary: "Applied the requested change.",
  replies: commentId ? [{ id: commentId, body: "Done.", fixed: !process.env.FAKE_AGENT_NOT_FIXED }] : [],
  ...(flaky ? { rerun: true } : {}),
};
const text = `All done.\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`;
if (isClaude) {
  console.log(JSON.stringify({ type: "result", is_error: false, num_turns: 3, total_cost_usd: 0.01, result: text }));
} else {
  process.stdout.write(text);
}
