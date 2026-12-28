import { hasReviewLabel } from "../review/review-label";
import { patchPullRequestLink } from "../review/patch-pull-request-link";

type PRLabeledPayload = {
  action: "labeled" | "unlabeled" | string;
  label?: { name: string };
  pull_request: { number: number };
  installation?: { id: number };
  repository: { id: number; owner: { login: string }; name: string };
};

// TB-172: the review label on a pull request is the state of the run. On:
// the review runs (the button or someone on GitHub set it). Off: the Mac took
// it off after the run, so the review is done. Other labels are not tracked.
export async function handlePullRequestLabeled(payload: PRLabeledPayload) {
  if (!hasReviewLabel([payload.label])) return;
  const on = payload.action === "labeled";
  await patchPullRequestLink(payload, payload.pull_request.number, (stored) => {
    if (on)
      return stored.reviewRequested === true
        ? null
        : { reviewRequested: true, reviewDoneAt: null };
    if (stored.reviewRequested !== true) return null;
    return { reviewRequested: false, reviewDoneAt: new Date().toISOString() };
  });
}
