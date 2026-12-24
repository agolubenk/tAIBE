import { describe, expect, it } from "vite-plus/test";
import type { CardMeta } from "./card-types";
import {
  type PermanenceDraft,
  permanenceToPatch,
  toPermanenceDraft,
} from "./permanence-draft";

const base: CardMeta = {
  kind: "task",
  severity: null,
  backlogId: null,
  halfBaked: false,
  report: null,
  notionPageId: null,
  notionStatus: null,
  executor: null,
  branch: null,
  pullRequests: [],
  files: [],
  tokens: null,
  costUsd: null,
  contextPack: null,
  permanence: null,
  permanenceParams: null,
  fingerprint: null,
  findingSource: null,
  nextDueAt: null,
  updatedBy: null,
  updatedAt: null,
  revision: null,
  mirrored: false,
};

const stored = (
  permanence: CardMeta["permanence"],
  permanenceParams: CardMeta["permanenceParams"],
): CardMeta => ({ ...base, permanence, permanenceParams });

const draftOf = (meta: CardMeta, change: Partial<PermanenceDraft>) => ({
  ...toPermanenceDraft(meta),
  ...change,
});

describe("permanenceToPatch", () => {
  // jsonb gives the keys in its own order: the stored params read back into
  // the form must not look like a change.
  it.each([
    ["check", { guard: { repo: "o/r", ref: "ci.yml", kind: "ci" } }],
    ["periodic", { from: "close", interval: { days: 30 } }],
    ["periodic", { interval: { cron: "0 6 * * 1" }, from: "plan" }],
    [
      "focus",
      {
        trigger: { days: 7, bugs: 3 },
        state: "dormant",
        goal: "Telegram",
        episodeDays: 7,
      },
    ],
    [
      "accepted",
      { reviewAt: "2027-03-01", decidedBy: "owner", reason: "known" },
    ],
  ] as const)("sends nothing for stored %s params", (permanence, params) => {
    const meta = stored(permanence, params);
    expect(permanenceToPatch(meta, toPermanenceDraft(meta))).toEqual({
      patch: {},
      invalid: [],
    });
  });

  // Lens boards N1 on #599: the API keeps dueAt as it came; the input has
  // minutes only. An untouched date must not rewrite the focus params.
  it.each([
    "2027-01-15T10:30:00Z",
    "2027-01-15T10:30:45Z",
    "2027-01-15T10:30:00.000Z",
  ])("sends nothing for an untouched stored due date %s", (dueAt) => {
    const meta = stored("focus", { state: "focus", dueAt });
    expect(permanenceToPatch(meta, toPermanenceDraft(meta))).toEqual({
      patch: {},
      invalid: [],
    });
  });

  it("sends a changed due date as ISO", () => {
    const meta = stored("focus", {
      state: "focus",
      dueAt: "2027-01-15T10:30:45Z",
    });
    const { patch } = permanenceToPatch(
      meta,
      draftOf(meta, { dueAt: "2027-01-16T09:00" }),
    );
    expect(patch.permanenceParams).toEqual({
      state: "focus",
      dueAt: new Date("2027-01-16T09:00").toISOString(),
    });
  });

  it("keeps a card without a category as it is", () => {
    expect(permanenceToPatch(base, toPermanenceDraft(base))).toEqual({
      patch: {},
      invalid: [],
    });
  });

  it("removes a category with null for both fields", () => {
    const meta = stored("periodic", { interval: { days: 7 }, from: "plan" });
    expect(
      permanenceToPatch(meta, draftOf(meta, { category: "none" })),
    ).toEqual({
      patch: { permanence: null, permanenceParams: null },
      invalid: [],
    });
  });

  it("sends a check guard; repo only when given", () => {
    const draft = draftOf(base, {
      category: "check",
      guardKind: "test",
      guardRef: " apps/api/src/a.test.ts ",
    });
    expect(permanenceToPatch(base, draft).patch).toEqual({
      permanence: "check",
      permanenceParams: {
        guard: { kind: "test", ref: "apps/api/src/a.test.ts" },
      },
    });
  });

  it("asks a ci guard for its repository as owner/name", () => {
    const draft = draftOf(base, {
      category: "check",
      guardKind: "ci",
      guardRef: "ci.yml",
    });
    expect(permanenceToPatch(base, draft)).toEqual({
      patch: {},
      invalid: ["guardRepo"],
    });
    expect(
      permanenceToPatch(base, { ...draft, guardRepo: "not a repo" }).invalid,
    ).toEqual(["guardRepo"]);
  });

  it("checks the periodic interval and sends cron as cron", () => {
    const days = draftOf(base, { category: "periodic", intervalDays: "0" });
    expect(permanenceToPatch(base, days).invalid).toEqual(["intervalDays"]);
    const cron = draftOf(base, {
      category: "periodic",
      intervalMode: "cron",
      intervalCron: "0 6 1 * *",
      from: "close",
    });
    expect(permanenceToPatch(base, cron).patch).toEqual({
      permanence: "periodic",
      permanenceParams: { interval: { cron: "0 6 1 * *" }, from: "close" },
    });
  });

  it("wants both trigger numbers or none and sends the due date as ISO", () => {
    const half = draftOf(base, { category: "focus", triggerBugs: "3" });
    expect(permanenceToPatch(base, half).invalid).toEqual(["triggerDays"]);
    const full = draftOf(base, {
      category: "focus",
      focusState: "focus",
      triggerBugs: "3",
      triggerDays: "7",
      dueAt: "2027-01-15T10:30",
    });
    expect(permanenceToPatch(base, full).patch).toEqual({
      permanence: "focus",
      permanenceParams: {
        state: "focus",
        trigger: { bugs: 3, days: 7 },
        dueAt: new Date("2027-01-15T10:30").toISOString(),
      },
    });
  });

  it("does not send accepted without its review date (rule 3)", () => {
    const draft = draftOf(base, {
      category: "accepted",
      reason: "Known and cheap",
      decidedBy: "owner",
    });
    expect(permanenceToPatch(base, draft)).toEqual({
      patch: {},
      invalid: ["reviewAt"],
    });
    expect(
      permanenceToPatch(base, { ...draft, reviewAt: "2027-03-01" }).patch,
    ).toEqual({
      permanence: "accepted",
      permanenceParams: {
        reason: "Known and cheap",
        decidedBy: "owner",
        reviewAt: "2027-03-01",
      },
    });
  });
});

describe("toPermanenceDraft", () => {
  it("shows a stored due date in local time for the date input", () => {
    const iso = new Date(2027, 0, 15, 10, 30).toISOString();
    const meta = stored("focus", { state: "focus", dueAt: iso });
    expect(toPermanenceDraft(meta).dueAt).toBe("2027-01-15T10:30");
  });
});
