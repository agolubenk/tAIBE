import { Loader2, ScanSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import useRequestPullRequestReview from "@/hooks/mutations/external-link/use-request-pull-request-review";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import { getPullRequestReviewState } from "@/lib/pull-request-review";
import type { ExternalLink } from "@/types/external-link";

interface PullRequestReviewProps {
  taskId: string;
  link: ExternalLink;
  // The state is for everyone who reads the card, the button is not.
  canRequest: boolean;
}

// On a phone the words wrap in a narrow column, so the title keeps its place
// and nothing hides in a tooltip that touch does not show.
const noteClass =
  "max-w-28 text-muted-foreground text-xs sm:max-w-none sm:whitespace-nowrap";

// TB-172: a sibling of the row's link, never inside it. The state comes from
// the server (metadata), so it stays after a reload and after the merge.
export function PullRequestReview({
  taskId,
  link,
  canRequest,
}: PullRequestReviewProps) {
  const { t } = useTranslation();
  const state = getPullRequestReviewState(link);
  const doneAt = link.metadata?.reviewDoneAt;

  return (
    <div className="flex shrink-0 items-center gap-1">
      {state === "running" && (
        <span
          role="status"
          className="flex items-center gap-1 text-muted-foreground text-xs"
        >
          <Loader2
            aria-hidden="true"
            className="size-3 animate-spin motion-reduce:animate-none"
          />
          {t("settings:externalLinks.review.running")}
        </span>
      )}
      {state === "fork" && canRequest && (
        <span className={noteClass}>
          {t("settings:externalLinks.review.forkOnly")}
        </span>
      )}
      {/* Neutral: the label cannot say why the run ended. Plain text: the
          row's link already opens the pull request, and a second target beside
          the button would turn a missed tap into a paid run. */}
      {state === "done" && doneAt && (
        <span title={formatDateTime(doneAt)} className={noteClass}>
          {t("settings:externalLinks.review.done", {
            time: formatRelativeTime(doneAt),
          })}
        </span>
      )}
      {canRequest && <RequestButton taskId={taskId} link={link} />}
    </div>
  );
}

// The button stays pressable while running: a lost webhook self-heals, a
// really running pull request answers 409. While the request is in flight the
// button is off. On touch the target is 44 px and keeps a gap from the PR
// link: a stray tap costs a run.
function RequestButton({
  taskId,
  link,
}: {
  taskId: string;
  link: ExternalLink;
}) {
  const { t } = useTranslation();
  const request = useRequestPullRequestReview();
  const state = getPullRequestReviewState(link);
  const isRunning = state === "running";

  return (
    <button
      type="button"
      aria-label={
        isRunning
          ? t("settings:externalLinks.review.retryHint")
          : t("settings:externalLinks.review.request", {
              title: link.title || `#${link.externalId}`,
            })
      }
      title={t(
        isRunning
          ? "settings:externalLinks.review.retryHint"
          : "settings:externalLinks.review.requestHint",
      )}
      disabled={request.isPending || state === "fork"}
      onClick={() => request.mutate({ taskId, id: link.id })}
      className="flex size-6 shrink-0 items-center justify-center rounded-md pointer-coarse:ml-2 pointer-coarse:size-11 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
    >
      {request.isPending ? (
        <Loader2
          aria-hidden="true"
          className="size-3.5 animate-spin motion-reduce:animate-none"
        />
      ) : (
        <ScanSearch aria-hidden="true" className="size-3.5" />
      )}
    </button>
  );
}
