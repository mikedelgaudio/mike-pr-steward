import type { WatchConfig } from "../config.js";
import type { Provider } from "../types.js";
import { AzureDevOpsProvider } from "./azureDevOps.js";
import { GitHubProvider } from "./github.js";

export function createProvider(cfg: WatchConfig): Provider {
  switch (cfg.provider) {
    case "github":
      return new GitHubProvider(cfg);
    case "azure-devops":
      return new AzureDevOpsProvider(cfg);
  }
}
