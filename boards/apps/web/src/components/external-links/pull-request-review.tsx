import { Loader2, ScanSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import useRequestPullRequestReview from "@/hooks/mutations/external-link/use-request-pull-request-review";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import {
  getPullRequestReviewState,
  getReviewHref,
} from "@/lib/pull-request-review";
import type { ExternalLink } from "@/types/external-link";

interface PullRequestReviewProps {
  taskId: string;
  link: ExternalLink;
}

// TB-172: a sibling of the row's link, never inside it. The state comes from
// the server (metadata), so a running review keeps the status after a reload.
// The button stays pressable while running: a lost webhook self-heals, a
// really running pull request answers 409. While the request is in flight the
// button is off. On touch the target is 44 px and keeps a gap from the PR
// link: a stray tap costs a run.
export function PullRequestReview({ taskId, link }: PullRequestReviewProps) {
  const { t } = useTranslation();
  const request = useRequestPullRequestReview();
  const state = getPullRequestReviewState(link);
  const doneAt = link.metadata?.reviewDoneAt;
  // One bit of state: the label cannot say why the run ended, so the link
  // reads as neutral, never as a success.
  const doneHref = state === "done" ? getReviewHref(link) : null;
  const disabled = request.isPending || state === "fork";
  const isRunning = state === "running";
  const name = isRunning
    ? t("settings:externalLinks.review.retryHint")
    : t("settings:externalLinks.review.request", {
        title: link.title || `#${link.externalId}`,
      });
  const press = () => {
    request.mutate({ taskId, id: link.id });
  };

  return (
    <div className="flex shrink-0 items-center gap-1">
      {isRunning && (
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
      {state === "fork" && (
        <span
          className="max-w-[8rem] truncate text-muted-foreground text-xs sm:max-w-none"
          title={t("settings:externalLinks.review.forkOnly")}
        >
          {t("settings:externalLinks.review.forkOnly")}
        </span>
      )}
      {doneAt && doneHref && (
        <a
          href={doneHref}
          target="_blank"
          rel="noopener noreferrer"
          title={formatDateTime(doneAt)}
          className="truncate text-muted-foreground text-xs outline-none hover:underline focus-visible:underline"
        >
          {t("settings:externalLinks.review.done", {
            time: formatRelativeTime(doneAt),
          })}
        </a>
      )}
      <button
        type="button"
        aria-label={name}
        title={t(
          isRunning
            ? "settings:externalLinks.review.retryHint"
            : "settings:externalLinks.review.requestHint",
        )}
        disabled={disabled}
        onClick={press}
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
    </div>
  );
}
