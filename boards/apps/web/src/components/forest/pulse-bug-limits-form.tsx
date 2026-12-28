import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { BugLimits } from "@/fetchers/forest/set-bug-balance";
import useSetBugBalance from "@/hooks/mutations/forest/use-set-bug-balance";
import { LIMIT_MAX, parseLimit } from "./pulse-bug-limit";

// TB-171: the product admin sets the bug limits; an empty field is no limit.
export function PulseBugLimitsForm({
  workspaceId,
  limits,
  onDone,
}: {
  workspaceId: string;
  limits: BugLimits;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const ids = { open: useId(), growth: useId() };
  const [open, setOpen] = useState(limits.openBugs?.toString() ?? "");
  const [growth, setGrowth] = useState(limits.weeklyGrowth?.toString() ?? "");
  const save = useSetBugBalance(workspaceId);
  const next = {
    openBugs: parseLimit(open, LIMIT_MAX.openBugs),
    weeklyGrowth: parseLimit(growth, LIMIT_MAX.weeklyGrowth),
  };
  // The message names the bound of the first wrong field.
  const max =
    next.openBugs === undefined ? LIMIT_MAX.openBugs : LIMIT_MAX.weeklyGrowth;
  const valid = next.openBugs !== undefined && next.weeklyGrowth !== undefined;

  return (
    <form
      className="flex flex-wrap items-end gap-3 rounded-lg border bg-card px-3 py-2 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        save.mutate(
          {
            openBugs: next.openBugs ?? null,
            weeklyGrowth: next.weeklyGrowth ?? null,
          },
          { onSuccess: onDone },
        );
      }}
    >
      <div className="flex flex-col gap-1">
        <Label htmlFor={ids.open}>
          {t("workspace:forest.pulse.bugBalance.openLabel")}
        </Label>
        <Input
          id={ids.open}
          className="w-28"
          inputMode="numeric"
          min={1}
          step={1}
          type="number"
          size="sm"
          placeholder={t("workspace:forest.pulse.bugBalance.noLimit")}
          aria-invalid={next.openBugs === undefined}
          value={open}
          onChange={(event) => setOpen(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={ids.growth}>
          {t("workspace:forest.pulse.bugBalance.growthLabel")}
        </Label>
        <Input
          id={ids.growth}
          className="w-28"
          inputMode="numeric"
          min={1}
          step={1}
          type="number"
          size="sm"
          placeholder={t("workspace:forest.pulse.bugBalance.noLimit")}
          aria-invalid={next.weeklyGrowth === undefined}
          value={growth}
          onChange={(event) => setGrowth(event.target.value)}
        />
      </div>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={!valid || save.isPending}>
          {t("workspace:forest.pulse.bugBalance.save")}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          {t("common:actions.cancel")}
        </Button>
      </div>
      <p className="basis-full text-muted-foreground text-xs">
        {valid
          ? t("workspace:forest.pulse.bugBalance.hint")
          : t("workspace:forest.pulse.bugBalance.invalid", { max })}
      </p>
    </form>
  );
}
