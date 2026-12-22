import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ForestFire } from "./forest-types";
import { FireReason, FireWhen } from "./pulse-fire-reason";

// TB-45 S45-5b (rule 8, acceptance 10): the reasons of a permanent card in
// «Пульс», and an answer without them.
afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));

vi.mock("@/lib/format", () => ({
  formatDate: (value: string, options?: Intl.DateTimeFormatOptions) =>
    `${value}|${options?.timeZone ?? "local"}`,
  formatDateTime: (value: string) => `at ${value}`,
  formatRelativeTime: (value: string) => `rel ${value}`,
}));

vi.mock("./forest-task-link", () => ({
  ForestTaskLink: ({
    title,
    projectId,
  }: {
    title: string;
    projectId: string;
  }) => <a href={`#${projectId}`}>{title}</a>,
}));

const fire = (overrides: Partial<ForestFire>): ForestFire => ({
  taskId: "e1",
  number: 12,
  title: "Проверка за неделю 48",
  status: "to-do",
  priority: "medium",
  kind: "task",
  severity: null,
  projectId: "p1",
  projectName: "tAIBE",
  createdAt: "2026-11-20T10:00:00.000Z",
  hot: false,
  ...overrides,
});

const show = (item: ForestFire) =>
  render(
    <div>
      <FireReason workspaceId="ws" fire={item} />
      <FireWhen fire={item} />
    </div>,
  );

describe("FireReason and FireWhen", () => {
  it("names an overdue episode, links its root and says when it was due", () => {
    // The episode was moved: the root links to its own project.
    show(
      fire({
        reason: "episode_overdue",
        dueAt: "2026-12-01T09:00:00.000Z",
        root: {
          taskId: "r1",
          number: 3,
          title: "Еженедельная проверка",
          projectId: "p9",
        },
      }),
    );

    expect(
      screen.getByText("workspace:forest.pulse.reason.episodeOverdue"),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Еженедельная проверка" });
    expect(link.getAttribute("href")).toBe("#p9");
    const when = screen.getByText(
      "workspace:forest.pulse.overdue rel 2026-12-01T09:00:00.000Z",
    );
    expect(when.getAttribute("title")).toBe("at 2026-12-01T09:00:00.000Z");
  });

  it("does not repeat the card itself as its root", () => {
    show(
      fire({
        reason: "episode_overdue",
        dueAt: "2026-12-01T09:00:00.000Z",
        root: {
          taskId: "e1",
          number: 12,
          title: "Проверка за неделю 48",
          projectId: "p1",
        },
      }),
    );

    expect(screen.queryByText("workspace:forest.pulse.root")).toBeNull();
  });

  it("names a review that is due and shows its calendar day in UTC", () => {
    show(
      fire({
        reason: "review_due",
        dueAt: "2026-12-01T00:00:00.000Z",
        root: {
          taskId: "e1",
          number: 12,
          title: "Проверка за неделю 48",
          projectId: "p1",
        },
      }),
    );

    expect(
      screen.getByText("workspace:forest.pulse.reason.reviewDue"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "workspace:forest.pulse.reviewFrom 2026-12-01T00:00:00.000Z|UTC",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("workspace:forest.pulse.root")).toBeNull();
  });

  it("reads an answer without a reason as before", () => {
    show(fire({ kind: "bug", hot: true }));

    expect(screen.queryByText(/workspace:forest\.pulse\.reason\./)).toBeNull();
    expect(
      screen.getByText(
        "workspace:forest.pulse.since rel 2026-11-20T10:00:00.000Z",
      ),
    ).toBeTruthy();
  });

  it("falls back to the age when a reason comes without its date", () => {
    show(fire({ reason: "episode_overdue", dueAt: null, root: null }));

    expect(
      screen.getByText("workspace:forest.pulse.reason.episodeOverdue"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "workspace:forest.pulse.since rel 2026-11-20T10:00:00.000Z",
      ),
    ).toBeTruthy();
  });
});
