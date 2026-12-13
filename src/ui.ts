import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { recentLines } from "./log.js";
import type { Runner } from "./runner.js";
import { WORK_SWITCHES, type SettingsStore } from "./settings.js";
import type { State } from "./state.js";
import { PAGE } from "./uiPage.js";

export interface UiDeps {
  settings: SettingsStore;
  runner: Runner;
  state: State;
  configPath: string;
  version: string;
  /** Last time a poll finished (ms), for the status line. */
  lastPoll: () => number | null;
  /** Cancel any run on this PR, remove its label, and stop watching it. */
  stopWatching: (key: string) => Promise<void>;
}

/**
 * Local settings page. Binds to 127.0.0.1 only, checks the Host header (DNS
 * rebinding), and requires a per-process token on every write (CSRF).
 */
export function startUi(port: number, deps: UiDeps): Promise<{ server: Server; url: string; token: string }> {
  const token = randomBytes(24).toString("hex");

  const server = createServer(async (req, res) => {
    try {
      const actualPort = (server.address() as AddressInfo).port;
      const host = String(req.headers.host ?? "");
      if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) return send(res, 421, { error: "Bad host" });

      const url = new URL(req.url ?? "/", `http://${host}`);
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:",
          "X-Frame-Options": "DENY",
        });
        return res.end(PAGE.replace("__TOKEN__", token));
      }
      if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, snapshot(deps));

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        if (req.headers["x-steward-token"] !== token) return send(res, 403, { error: "Missing or wrong token. Reload the page." });
        const body = await readJson(req);
        const s = deps.settings;
        try {
          switch (url.pathname) {
            case "/api/settings":
              s.updateGeneral(body);
              break;
            case "/api/repos/update":
              s.updateRepo(String(body.id), body);
              break;
            case "/api/repos/add":
              s.addRepo(body);
              break;
            case "/api/repos/remove":
              s.removeRepo(String(body.id));
              break;
            case "/api/jobs/cancel": {
              const key = String(body.key);
              if (!deps.runner.isBusy(key)) throw new Error("That run already finished.");
              void deps.runner.cancel(key); // returns at once; the job shows "Cancelling" until it has cleaned up
              break;
            }
            case "/api/prs/stop":
              await deps.stopWatching(String(body.key));
              break;
            default:
              return send(res, 404, { error: "Not found" });
          }
        } catch (e) {
          return send(res, 400, { error: (e as Error).message });
        }
        return send(res, 200, snapshot(deps));
      }
      send(res, 404, { error: "Not found" });
    } catch (e) {
      send(res, 500, { error: (e as Error).message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const p = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://localhost:${p}`, token });
    });
  });
}

function snapshot(d: UiDeps) {
  const eff = d.settings.get();
  const jobs = d.runner.jobs().map((j) => ({ ...j, running: j.startedAt !== undefined }));
  return {
    version: d.version,
    configPath: d.configPath,
    lastPoll: d.lastPoll(),
    paused: eff.paused,
    globalInstructions: eff.globalInstructions,
    pollSeconds: eff.pollSeconds,
    maxParallel: eff.maxParallel,
    agent: {
      kind: eff.agent.kind,
      model: eff.agent.model,
      maxAiCredits: eff.agent.maxAiCredits ?? null,
      maxBudgetUsd: eff.agent.maxBudgetUsd ?? null,
    },
    repos: eff.repos.map((r) => ({
      id: r.id,
      provider: r.cfg.provider,
      enabled: r.enabled,
      source: r.source,
      start: r.cfg.start,
      onlyMine: r.cfg.authors.includes("@me"),
      label: r.cfg.label,
      instructions: d.settings.data.repos?.[r.id]?.instructions ?? "",
      allowedTools: d.settings.data.repos?.[r.id]?.allowedTools ?? [],
      work: Object.fromEntries(WORK_SWITCHES.map((k) => [k, r.cfg[k]])),
      /** Instructions and allowed commands that come from the config file (read-only here). */
      fromConfig: {
        instructions: r.cfg.ownerInstructions.filter((i) => i.label.startsWith("This repo") && !i.label.includes("settings page")).map((i) => i.label),
        allowedTools: r.cfg.extraAllowedTools.filter((t) => !(d.settings.data.repos?.[r.id]?.allowedTools ?? []).includes(t)),
      },
    })),
    jobs,
    prs: d.state.summary(),
    log: recentLines().slice(-120),
  };
}

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      data += c;
      if (data.length > 64_000) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}
