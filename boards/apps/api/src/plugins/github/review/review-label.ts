// TB-172 (S23-6): review on a button. The board sets this label on a pull
// request through the GitHub App; the Mac sees it, runs the LLM review and
// takes it off (R-070, R-071). No table: the state lives in the link metadata.
export const REVIEW_LABEL = "review-requested";

type RepoRef = { id: number } | null | undefined;

// A pull request whose head lives in another repository (a fork, or a deleted
// one) is never reviewed: its diff in a prompt on the Mac is untrusted input.
export function isFromFork(pullRequest: {
  head: { repo?: RepoRef };
  base?: { repo?: RepoRef };
}) {
  const head = pullRequest.head.repo;
  const base = pullRequest.base?.repo;
  return !head || !base || head.id !== base.id;
}
