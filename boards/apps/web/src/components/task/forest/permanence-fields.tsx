import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { MetaTextField } from "./meta-text-field";
import {
  GUARD_KINDS,
  PERMANENCE_CATEGORIES,
  type PermanenceDraft,
  type PermanenceField,
} from "./permanence-draft";

type PermanenceFieldsProps = {
  draft: PermanenceDraft;
  invalid: PermanenceField[];
  onChange: (draft: PermanenceDraft) => void;
};

// One choice of a few: a toggle row that wraps on a narrow screen.
function Choice<T extends string>({
  label,
  value,
  options,
  optionLabel,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  optionLabel: (option: T) => string;
  onChange: (value: T) => void;
}) {
  // The screen reader names the group by its visible label.
  const labelId = useId();
  return (
    <div className="flex flex-col gap-1">
      <span id={labelId} className="font-medium text-xs">
        {label}
      </span>
      <ToggleGroup
        aria-labelledby={labelId}
        variant="outline"
        size="sm"
        className="flex-wrap"
        value={[value]}
        onValueChange={(next) => {
          const picked = options.find((option) => option === next[0]);
          if (picked !== undefined) onChange(picked);
        }}
      >
        {options.map((option) => (
          <ToggleGroupItem key={option} value={option}>
            {optionLabel(option)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}

// The category of a permanent question and its params (TB-45 R-100…R-104):
// a form per category, not JSON (spec rule 5).
export function PermanenceFields({
  draft,
  invalid,
  onChange,
}: PermanenceFieldsProps) {
  const { t } = useTranslation();
  const p = "tasks:card.permanence";
  const set =
    <K extends keyof PermanenceDraft>(key: K) =>
    (value: PermanenceDraft[K]) =>
      onChange({ ...draft, [key]: value });
  const text = (
    key: PermanenceField,
    options: {
      multiline?: boolean;
      numeric?: boolean;
      hint?: string;
      type?: "date" | "datetime-local";
    } = {},
  ) => (
    <MetaTextField
      id={`card-permanence-${key}`}
      label={t(`${p}.fields.${key}`)}
      hint={options.hint}
      value={draft[key]}
      multiline={options.multiline}
      inputMode={options.numeric ? "numeric" : undefined}
      type={options.type}
      invalid={invalid.includes(key)}
      onChange={set(key)}
    />
  );

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {t("tasks:card.sections.permanence")}
      </legend>
      <p className="text-muted-foreground text-xs">{t(`${p}.hint`)}</p>
      <Choice
        label={t("tasks:card.fields.permanence")}
        value={draft.category}
        options={["none", ...PERMANENCE_CATEGORIES] as const}
        optionLabel={(option) => t(`${p}.category.${option}`)}
        onChange={set("category")}
      />

      {draft.category === "check" ? (
        <>
          <Choice
            label={t(`${p}.fields.guardKind`)}
            value={draft.guardKind}
            options={GUARD_KINDS}
            optionLabel={(option) => t(`${p}.guardKind.${option}`)}
            onChange={set("guardKind")}
          />
          {text("guardRef", { hint: t(`${p}.hints.guardRef`) })}
          {text("guardRepo", { hint: t(`${p}.hints.guardRepo`) })}
        </>
      ) : null}

      {draft.category === "periodic" ? (
        <>
          <Choice
            label={t(`${p}.fields.intervalMode`)}
            value={draft.intervalMode}
            options={["days", "cron"] as const}
            optionLabel={(option) => t(`${p}.intervalMode.${option}`)}
            onChange={set("intervalMode")}
          />
          {draft.intervalMode === "days"
            ? text("intervalDays", { numeric: true })
            : text("intervalCron", { hint: t(`${p}.hints.intervalCron`) })}
          <Choice
            label={t(`${p}.fields.from`)}
            value={draft.from}
            options={["plan", "close"] as const}
            optionLabel={(option) => t(`${p}.from.${option}`)}
            onChange={set("from")}
          />
        </>
      ) : null}

      {draft.category === "focus" ? (
        <>
          <Choice
            label={t(`${p}.fields.focusState`)}
            value={draft.focusState}
            options={["dormant", "focus"] as const}
            optionLabel={(option) => t(`${p}.focusState.${option}`)}
            onChange={set("focusState")}
          />
          <div className="grid grid-cols-2 gap-3">
            {text("triggerBugs", { numeric: true })}
            {text("triggerDays", { numeric: true })}
          </div>
          <p className="text-muted-foreground text-xs">
            {t(`${p}.hints.trigger`)}
          </p>
          {text("goal")}
          <div className="grid grid-cols-2 gap-3">
            {text("dueAt", { type: "datetime-local" })}
            {text("episodeDays", { numeric: true })}
          </div>
        </>
      ) : null}

      {draft.category === "accepted" ? (
        <>
          {text("reason", { multiline: true })}
          {text("boundary")}
          <div className="grid grid-cols-2 gap-3">
            {text("decidedBy")}
            {text("reviewAt", { type: "date" })}
          </div>
          {text("returnWhen", { multiline: true })}
        </>
      ) : null}
    </fieldset>
  );
}
