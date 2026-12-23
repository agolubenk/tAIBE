import { describe, expect, it } from "vite-plus/test";
import { HttpError } from "@/lib/http-error";
import type { ExternalLink, ExternalLinkMetadata } from "@/types/external-link";
import {
  canRequestReview,
  getPullRequestReviewState,
  getReviewErrorKey,
  hasReviewResult,
  shouldRefetchAfterReviewError,
} from "./pull-request-review";

function link(
  metadata: ExternalLinkMetadata | null,
  extra: Partial<ExternalLink> = {},
): ExternalLink {
  return {
    id: "l",
    taskId: "t",
    integrationId: null,
    resourceType: "pull_request",
    externalId: "7",
    url: "https://github.com/acme/app/pull/7",
    title: null,
    metadata,
    ...extra,
  };
}

describe("pull request review state (TB-172)", () => {
  it("reads fork, running, done and idle in that order", () => {
    expect(
      getPullRequestReviewState(
        link({ fromFork: true, reviewRequested: true }),
      ),
    ).toBe("fork");
    expect(
      getPullRequestReviewState(
        link({ reviewRequested: true, reviewDoneAt: "2026-11-14T15:00:00Z" }),
      ),
    ).toBe("running");
    expect(
      getPullRequestReviewState(link({ reviewDoneAt: "2026-11-14T15:00:00Z" })),
    ).toBe("done");
    expect(getPullRequestReviewState(link({ reviewDoneAt: null }))).toBe(
      "idle",
    );
    // An absent fromFork is unknown: the button stays on.
    expect(getPullRequestReviewState(link(null))).toBe("idle");
    expect(getPullRequestReviewState(link({ fromFork: false }))).toBe("idle");
  });

  it("offers a review only on an open GitHub pull request", () => {
    expect(canRequestReview(link(null))).toBe(true);
    expect(canRequestReview(link({ createdFrom: "github-import" }))).toBe(true);
    expect(canRequestReview(link({ merged: true }))).toBe(false);
    expect(canRequestReview(link({ state: "closed" }))).toBe(false);
    expect(canRequestReview(link({ state: "open" }))).toBe(true);
    expect(canRequestReview(link({ createdFrom: "gitea" }))).toBe(false);
    expect(
      canRequestReview(
        link(null, { integration: { id: "i", type: "gitlab" } }),
      ),
    ).toBe(false);
    expect(canRequestReview(link(null, { resourceType: "issue" }))).toBe(false);
  });

  it("has a result to show while running and after, also when merged", () => {
    const doneAt = "2026-11-14T15:00:00Z";
    expect(hasReviewResult(link({ reviewRequested: true }))).toBe(true);
    expect(hasReviewResult(link({ reviewDoneAt: doneAt }))).toBe(true);
    expect(hasReviewResult(link({ reviewDoneAt: doneAt, merged: true }))).toBe(
      true,
    );
    expect(hasReviewResult(link(null))).toBe(false);
    expect(hasReviewResult(link({ fromFork: true }))).toBe(false);
  });

  it("names the reason from the error code; refetches after 409 and 422", () => {
    const running = new HttpError(409, "x", { code: "REVIEW_RUNNING" });
    const fork = new HttpError(422, "x", { code: "PR_FROM_FORK" });
    const app = new HttpError(503, "x", { code: "GITHUB_APP_MISSING" });
    expect(getReviewErrorKey(running)).toBe(
      "settings:externalLinks.review.errorRunning",
    );
    expect(getReviewErrorKey(fork)).toBe(
      "settings:externalLinks.review.errorFork",
    );
    expect(
      getReviewErrorKey(new HttpError(422, "x", { code: "PR_CLOSED" })),
    ).toBe("settings:externalLinks.review.errorClosed");
    expect(
      getReviewErrorKey(new HttpError(404, "x", { code: "PR_NOT_FOUND" })),
    ).toBe("settings:externalLinks.review.errorNotFound");
    expect(getReviewErrorKey(app)).toBe(
      "settings:externalLinks.review.errorAppMissing",
    );
    expect(
      getReviewErrorKey(
        new HttpError(403, "x", { code: "OWNER_SESSION_REQUIRED" }),
      ),
    ).toBe("settings:externalLinks.review.errorOwnerOnly");
    expect(
      getReviewErrorKey(
        new HttpError(502, "x", { code: "GITHUB_UNAVAILABLE" }),
      ),
    ).toBe("settings:externalLinks.review.errorUnavailable");
    expect(getReviewErrorKey(new TypeError("Failed to fetch"))).toBe(
      "settings:externalLinks.review.errorGeneric",
    );
    expect(shouldRefetchAfterReviewError(running)).toBe(true);
    expect(shouldRefetchAfterReviewError(fork)).toBe(true);
    expect(shouldRefetchAfterReviewError(app)).toBe(false);
  });
});
