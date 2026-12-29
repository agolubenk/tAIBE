import { HttpError } from "@/lib/http-error";
import type { ExternalLink } from "@/types/external-link";

// TB-172: the review of a pull request on a button. The state lives in the
// link's metadata, so it is the same after a reload.
export type PullRequestReviewState = "idle" | "running" | "done" | "fork";

// Only an open GitHub pull request can be reviewed: the server sets the
// label through the GitHub App. Gitea and GitLab links have no App.
export function canRequestReview(link: ExternalLink): boolean {
  if (link.resourceType !== "pull_request") return false;
  if (link.metadata?.merged === true) return false;
  // Closed without a merge; a reopen resets the state.
  if (link.metadata?.state === "closed") return false;
  const type = link.integration?.type;
  if (type) return type === "github";
  const from = link.metadata?.createdFrom;
  return !from || from === "github" || from === "github-import";
}

export function getPullRequestReviewState(
  link: ExternalLink,
): PullRequestReviewState {
  const metadata = link.metadata;
  // An absent fromFork is unknown: the button stays on, the server says 422.
  if (metadata?.fromFork === true) return "fork";
  if (metadata?.reviewRequested === true) return "running";
  if (metadata?.reviewDoneAt) return "done";
  return "idle";
}

// A run that goes on or ended is worth showing even without the button: after
// the merge, or to a member who cannot ask for a review.
export function hasReviewResult(link: ExternalLink): boolean {
  const state = getPullRequestReviewState(link);
  return state === "running" || state === "done";
}

const ERROR_KEYS: Record<string, string> = {
  REVIEW_RUNNING: "settings:externalLinks.review.errorRunning",
  PR_FROM_FORK: "settings:externalLinks.review.errorFork",
  PR_CLOSED: "settings:externalLinks.review.errorClosed",
  PR_NOT_FOUND: "settings:externalLinks.review.errorNotFound",
  NOT_A_PULL_REQUEST: "settings:externalLinks.review.errorNotPullRequest",
  GITHUB_APP_MISSING: "settings:externalLinks.review.errorAppMissing",
  GITHUB_UNAVAILABLE: "settings:externalLinks.review.errorUnavailable",
  OWNER_SESSION_REQUIRED: "settings:externalLinks.review.errorOwnerOnly",
};

export function getReviewErrorKey(error: unknown): string {
  const code = error instanceof HttpError ? error.code : undefined;
  return (
    (code && ERROR_KEYS[code]) ?? "settings:externalLinks.review.errorGeneric"
  );
}

// 409 and 422 are decided on the live pull request; the server may have
// fixed the stored state, so the list is read again.
export function shouldRefetchAfterReviewError(error: unknown): boolean {
  return (
    error instanceof HttpError && (error.status === 409 || error.status === 422)
  );
}
