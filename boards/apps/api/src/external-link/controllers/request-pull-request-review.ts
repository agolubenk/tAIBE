import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { externalLinkTable } from "../../database/schema";
import { ApiError } from "../../errors/api-error";
import { publishEvent } from "../../events";
import {
  GitHubBindingError,
  type GitHubConfig,
  hasVerifiedGitHubBinding,
} from "../../plugins/github/config";
import {
  hasReviewLabel,
  isFromFork,
  REVIEW_LABEL,
} from "../../plugins/github/review/review-label";
import { updateExternalLink } from "../../plugins/github/services/link-manager";
import {
  getGithubApp,
  getVerifiedInstallationOctokit,
} from "../../plugins/github/utils/github-app";
import { addLabelsToIssue } from "../../plugins/github/utils/labels";

function appMissing(): never {
  throw new ApiError(400, {
    code: "GITHUB_APP_MISSING",
    message:
      "The pull request has no verified GitHub App integration on this instance.",
  });
}

function readConfig(raw: string): GitHubConfig {
  let config: GitHubConfig | null = null;
  try {
    config = JSON.parse(raw);
  } catch {
    appMissing();
  }
  if (!config || !hasVerifiedGitHubBinding(config)) appMissing();
  return config;
}

const isNotFound = (error: unknown) =>
  (error as { status?: unknown } | null)?.status === 404;

// Every GitHub call of this route goes through here: a wrong answer is a code
// that the button can explain, not a bare 500.
async function askGitHub<T>(
  config: GitHubConfig,
  call: () => Promise<T>,
  onNotFound?: () => never,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof GitHubBindingError) appMissing();
    if (onNotFound && isNotFound(error)) onNotFound();
    console.error("GitHub refused a review request", error);
    throw new ApiError(502, {
      code: "GITHUB_UNAVAILABLE",
      message: `GitHub did not answer for ${config.repositoryOwner}/${config.repositoryName}. Try again, or reconnect the integration.`,
    });
  }
}

function pullRequestNotFound(): never {
  throw new ApiError(404, {
    code: "PR_NOT_FOUND",
    message: "The connected repository has no such pull request.",
  });
}

// TB-172 (S23-6): sets the review label on the pull request through the
// GitHub App. The live pull request decides: closed (409 PR_CLOSED), from a
// fork (422 PR_FROM_FORK), label already on (409 REVIEW_RUNNING). The link
// metadata keeps what was seen, so the button state survives a reload.
export default async function requestPullRequestReview({
  taskId,
  id,
  userId,
}: {
  taskId: string;
  id: string;
  userId: string;
}) {
  const link = await db.query.externalLinkTable.findFirst({
    where: and(
      eq(externalLinkTable.id, id),
      eq(externalLinkTable.taskId, taskId),
    ),
    with: { integration: true },
  });
  if (!link)
    throw new HTTPException(404, { message: "Resource link not found" });
  const pullNumber = Number(link.externalId);
  if (
    link.resourceType !== "pull_request" ||
    !Number.isInteger(pullNumber) ||
    pullNumber < 1
  ) {
    throw new ApiError(400, {
      code: "NOT_A_PULL_REQUEST",
      message: "Only a pull request link can ask for a review.",
    });
  }
  const integration = link.integration;
  if (integration?.type !== "github" || !getGithubApp()) appMissing();
  const config = readConfig(integration.config);
  const owner = config.repositoryOwner;
  const repo = config.repositoryName;

  // The bounded client: 10 s for each request, the token too, and no retries.
  const octokit = await askGitHub(
    config,
    () => getVerifiedInstallationOctokit(config, true),
    appMissing,
  );
  const { data: pr } = await askGitHub(
    config,
    () => octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber }),
    pullRequestNotFound,
  );
  const fromFork = isFromFork(pr);
  const running = hasReviewLabel(pr.labels);
  // Merged into the stored metadata: branch, author and the rest stay.
  const save = (metadata: Record<string, unknown>) =>
    updateExternalLink(link.id, {
      metadata: { state: pr.state, merged: pr.merged, fromFork, ...metadata },
    });

  if (pr.state !== "open") {
    await save({ reviewRequested: false });
    throw new ApiError(409, {
      code: "PR_CLOSED",
      message: "The pull request is closed.",
    });
  }
  if (fromFork) {
    await save({ reviewRequested: false });
    throw new ApiError(422, {
      code: "PR_FROM_FORK",
      message:
        "This pull request comes from a fork. A review runs only for pull requests from the repository itself.",
    });
  }
  if (running) {
    await save({ reviewRequested: true, reviewDoneAt: null });
    throw new ApiError(409, {
      code: "REVIEW_RUNNING",
      message: "A review of this pull request is already running.",
    });
  }

  // Creates the label in the repository first, if it is not there.
  await askGitHub(config, () =>
    addLabelsToIssue(octokit, owner, repo, pullNumber, [REVIEW_LABEL], true),
  );
  await save({ reviewRequested: true, reviewDoneAt: null });

  const task = await db.query.taskTable.findFirst({
    where: (table, { eq: is }) => is(table.id, taskId),
    columns: { projectId: true },
  });
  await publishEvent("task.updated", {
    taskId,
    projectId: task?.projectId,
    userId,
  });

  const updated = await db.query.externalLinkTable.findFirst({
    where: eq(externalLinkTable.id, link.id),
  });
  if (!updated)
    throw new HTTPException(404, { message: "Resource link not found" });
  return {
    ...updated,
    metadata: updated.metadata ? JSON.parse(updated.metadata) : null,
    integration: { id: integration.id, type: integration.type },
  };
}
