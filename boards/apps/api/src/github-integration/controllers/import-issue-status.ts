import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { integrationTable } from "../../database/schema";
import {
  type GitHubConfig,
  hasVerifiedGitHubBinding,
} from "../../plugins/github/config";

export type ImportEvent =
  | "task.updated"
  | "task.labels_updated"
  | "comment.updated";
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function readConfig(integration: typeof integrationTable.$inferSelect) {
  if (!integration.isActive)
    throw new HTTPException(400, {
      message: "GitHub integration is not active",
    });
  let config: GitHubConfig;
  try {
    config = JSON.parse(integration.config);
  } catch {
    throw new HTTPException(400, {
      message: "Invalid GitHub integration configuration",
    });
  }
  if (!hasVerifiedGitHubBinding(config) || !config.installationId)
    throw new HTTPException(400, {
      message:
        "GitHub integration must be reconnected by a repository administrator",
    });
  return config;
}
export function conflict() {
  return new HTTPException(409, {
    message: "GitHub integration or import changed; refresh before resuming",
  });
}
