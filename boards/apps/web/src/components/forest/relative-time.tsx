import type { ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { formatDateTime, formatRelativeTime } from "@/lib/format";

type RelativeTimeProps = {
  value: string | number;
  children?: ReactNode;
  className?: string;
  /** Inside another control (a button or a link): no nested trigger. */
  nested?: boolean;
};

// A relative timestamp with the exact date and time on focus, tap or hover
// (TB-219): the tooltip works where the `title` attribute does not — touch
// screens and keyboards — while `<time dateTime>` keeps the machine-readable
// value in the markup.
export function RelativeTime({
  value,
  children,
  className,
  nested = false,
}: RelativeTimeProps) {
  const exact = formatDateTime(value);
  const dateTime =
    typeof value === "string" ? value : new Date(value).toISOString();
  const label = children ?? formatRelativeTime(value);

  if (nested) {
    return (
      <time dateTime={dateTime} title={exact} className={className}>
        {label}
      </time>
    );
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              title={exact}
              className={cn(
                "cursor-default rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring",
                className,
              )}
            >
              <time dateTime={dateTime} title={exact}>
                {label}
              </time>
            </button>
          }
        />
        <TooltipContent>{exact}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
