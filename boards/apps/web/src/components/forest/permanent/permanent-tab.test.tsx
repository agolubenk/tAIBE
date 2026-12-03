import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ForestPermanent, ForestPermanentCard } from "../forest-types";
import { PermanentTab } from "./permanent-tab";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));

vi.mock("@/lib/format", () => ({
  formatDate: (value: string, options: Intl.DateTimeFormatOptions) =>
    `day:${value}:${options.timeZone}`,
  formatDateTime: (value: string) => `at:${value}`,
  formatRelativeTime: () => "5 min ago",
}));

vi.mock("../forest-task-link", () => ({
  ForestTaskLink: ({ title }: { title: string }) => <a href="#card">{title}</a>,
}));

const query = vi.hoisted(() => ({
  current: {} as {
    data?: unknown;
    isLoading: boolean;
    isError: boolean;
    refetch: () => void;
  },
}));
vi.mock("@/hooks/queries/forest/use-permanent", () => ({
  default: () => query.current,
}));

function card(over: Partial<ForestPermanentCard>): ForestPermanentCard {
  return {
    taskId: "t",
    number: 1,
    title: "card",
    status: "to-do",
    priority: null,
    projectId: "p",
    projectName: "TB",
    permanence: "check",
    permanenceParams: null,
    nextDueAt: null,
    urgency: null,
    greenStreak: null,
    lastRun: null,
    ...over,
  };
}

function loaded(lanes: Partial<ForestPermanent["lanes"]>, total?: number) {
  const full = { check: [], periodic: [], focus: [], accepted: [], ...lanes };
  const shown = Object.values(full).reduce((sum, l) => sum + l.length, 0);
  query.current = {
    data: { total: total ?? shown, lanes: full },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  };
}

const text = (value: string) => screen.getByText(value);

// TB-45 rule 5, acceptance 6: four lanes, each with its own state.
describe("PermanentTab", () => {
  it("shows the data of each lane", () => {
    loaded({
      check: [
        card({
          taskId: "c1",
          title: "CI green",
          urgency: "red",
          greenStreak: 7,
          permanenceParams: { guard: { kind: "ci", ref: "ci.yml" } },
          lastRun: {
            status: "red",
            ranAt: "2026-12-03T10:00:00Z",
            runUrl: "https://github.com/o/r/actions/runs/1",
            bugTaskId: null,
          },
        }),
      ],
      periodic: [
        card({
          taskId: "p1",
          title: "Audit",
          permanence: "periodic",
          urgency: "overdue",
          nextDueAt: "2026-12-01T00:00:00Z",
          permanenceParams: { interval: { days: 30 }, from: "close" },
        }),
      ],
      focus: [
        card({
          taskId: "f1",
          title: "Speed",
          permanence: "focus",
          permanenceParams: {
            state: "focus",
            goal: "p95 < 1 s",
            dueAt: "2027-01-15T07:30:00Z",
          },
        }),
      ],
      accepted: [
        card({
          taskId: "a1",
          title: "Known",
          permanence: "accepted",
          urgency: "review",
          permanenceParams: {
            reason: "rare",
            boundary: "only on Safari 15",
            reviewAt: "2027-03-01",
          },
        }),
      ],
    });
    render(<PermanentTab workspaceId="w" />);

    for (const lane of ["check", "periodic", "focus", "accepted"]) {
      expect(
        screen.getByRole("heading", {
          name: `workspace:forest.permanent.lanes.${lane}`,
        }),
      ).toBeVisible();
    }
    expect(
      screen.getByRole("link", {
        name: "workspace:forest.permanent.run.red 5 min ago",
      }),
    ).toHaveAttribute("href", "https://github.com/o/r/actions/runs/1");
    text("workspace:forest.permanent.streak 7");
    text("workspace:forest.permanent.guard ci.yml");
    text("workspace:forest.permanent.urgency.red");
    text("workspace:forest.permanent.nextDue at:2026-12-01T00:00:00Z");
    text("workspace:forest.permanent.everyDays 30");
    text("workspace:forest.permanent.urgency.overdue");
    text("workspace:forest.permanent.focusState.focus");
    text("workspace:forest.permanent.goal p95 < 1 s");
    text("workspace:forest.permanent.episodeDue at:2027-01-15T07:30:00Z");
    text("workspace:forest.permanent.reason rare");
    text("workspace:forest.permanent.boundary only on Safari 15");
    // A calendar day, shown in UTC: no day before west of Greenwich.
    text("workspace:forest.permanent.reviewAt day:2027-03-01:UTC");
    text("workspace:forest.permanent.urgency.review");
  });

  it("gives each empty lane its own words", () => {
    loaded({ focus: [card({ permanence: "focus" })] });
    render(<PermanentTab workspaceId="w" />);
    text("workspace:forest.permanent.empty.check");
    text("workspace:forest.permanent.empty.periodic");
    text("workspace:forest.permanent.empty.accepted");
    expect(
      screen.queryByText("workspace:forest.permanent.empty.focus"),
    ).toBeNull();
  });

  it("shows an error with a retry in every lane", () => {
    const refetch = vi.fn();
    query.current = { isLoading: false, isError: true, refetch };
    render(<PermanentTab workspaceId="w" />);
    expect(screen.getAllByRole("alert")).toHaveLength(4);
    fireEvent.click(screen.getAllByRole("button")[0] as HTMLElement);
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("shows a loading state in every lane", () => {
    query.current = { isLoading: true, isError: false, refetch: vi.fn() };
    const view = render(<PermanentTab workspaceId="w" />);
    expect(screen.getAllByRole("heading")).toHaveLength(4);
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(view.container.querySelectorAll("[data-slot=skeleton]").length).toBe(
      12,
    );
  });

  it("says the list is cut at 200 of more cards", () => {
    loaded({ check: [card({})] }, 250);
    render(<PermanentTab workspaceId="w" />);
    text("workspace:forest.permanent.cut 1 250");
  });

  it("caps the green streak and survives params of a wrong shape", () => {
    loaded({
      check: [card({ greenStreak: 100, permanenceParams: { guard: "x" } })],
      periodic: [
        card({
          taskId: "p",
          permanence: "periodic",
          permanenceParams: { interval: { cron: "0 9 * * 1" } },
        }),
      ],
      focus: [
        card({ taskId: "f", permanence: "focus", permanenceParams: null }),
      ],
      accepted: [
        card({
          taskId: "a",
          permanence: "accepted",
          permanenceParams: { reason: 5 },
        }),
      ],
    });
    render(<PermanentTab workspaceId="w" />);
    text("workspace:forest.permanent.streakMax 100");
    text("workspace:forest.permanent.run.none");
    text("workspace:forest.permanent.nextDueNone");
    text("workspace:forest.permanent.cron 0 9 * * 1");
    text("workspace:forest.permanent.focusState.dormant");
    expect(screen.queryByText(/workspace:forest.permanent.guard/)).toBeNull();
    expect(screen.queryByText(/workspace:forest.permanent.reason/)).toBeNull();
  });
});
