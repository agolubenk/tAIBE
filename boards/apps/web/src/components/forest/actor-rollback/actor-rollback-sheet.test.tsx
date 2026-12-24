import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { HttpError } from "@/lib/http-error";
import { ActorRollbackSheet } from "./actor-rollback-sheet";
import type { ActorPlan, ActorPortion } from "./actor-rollback-types";

// R-023 acceptance 12 (TB-43 S43-2): the panel with the plan, the portions and
// every reason a run stops. Only the clock of the period is a double.
afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }));
vi.mock("@/lib/format", () => ({ formatDateTime: (value: string) => value }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("@/components/forest/forest-task-link", () => ({
  ForestTaskLink: ({ title }: { title: string }) => <a href="#card">{title}</a>,
}));

const api = vi.hoisted(() => ({ plan: vi.fn(), rollback: vi.fn() }));
vi.mock("@/fetchers/forest/plan-actor-rollback", () => ({ default: api.plan }));
vi.mock("@/fetchers/forest/rollback-actor", () => ({ default: api.rollback }));
vi.mock("@/components/forest/actor-rollback/actor-period", async (actual) => ({
  ...(await actual<typeof import("./actor-period")>()),
  periodSince: (period: string) => `since:${period}`,
}));
vi.mock("@/hooks/queries/workspace/use-get-workspaces", () => ({
  default: () => ({ data: [{ id: "ws", name: "taibe" }] }),
}));

const plan = (overrides: Partial<ActorPlan> = {}): ActorPlan => ({
  actor: "agent:u1",
  actorName: "Бот разработки",
  status: "off",
  warnings: [],
  edits: [
    {
      taskId: "t1",
      historyId: "h1",
      kind: "task",
      fields: ["title"],
      verdict: "revert",
      reason: null,
      createdAt: "2026-12-03T10:00:00.000Z",
    },
  ],
  counts: { revert: 250, already: 0, conflict: 0, fixed: 0 },
  cards: 3,
  truncated: false,
  created: { items: [], total: 0 },
  comments: { items: [], total: 0 },
  pendingApprovals: 0,
  editsElsewhere: 0,
  cardRefs: [{ taskId: "t1", number: 7, title: "Вход", projectId: "p1" }],
  ...overrides,
});

const portion = (reverted: number, remaining: number): ActorPortion => ({
  counts: { reverted, already: 0, conflict: 0, fixed: 0, failed: 0 },
  remaining,
  approvalsRejected: 0,
  cards: [],
  cardRefs: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function open() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ActorRollbackSheet
        workspaceId="ws"
        target={{ actor: "agent:u1", name: "dev bot" }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

const startButton = () =>
  screen.getByRole("button", {
    name: /workspace:forest\.actorRollback\.run\.(start|running)/,
  });

beforeEach(() => {
  api.plan.mockReset();
  api.rollback.mockReset();
});

describe("ActorRollbackSheet", () => {
  it("names the actor from the entry while the plan loads", () => {
    api.plan.mockReturnValue(new Promise(() => {}));
    open();

    expect(
      screen.getByText("workspace:forest.actorRollback.title dev bot"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /run\.start/ })).toBeNull();
    expect(api.plan).toHaveBeenCalledWith({
      workspaceId: "ws",
      actor: "agent:u1",
      since: "since:day",
    });
  });

  it("says the period is quiet when the actor did nothing", async () => {
    api.plan.mockResolvedValue(
      plan({
        edits: [],
        counts: { revert: 0, already: 0, conflict: 0, fixed: 0 },
        cards: 0,
      }),
    );
    open();

    expect(
      await screen.findByText("workspace:forest.actorRollback.plan.empty"),
    ).toBeTruthy();
  });

  it("says why the plan failed and offers to try again", async () => {
    api.plan.mockRejectedValueOnce(
      new HttpError(
        413,
        "too_large: 2001 edits in the period, the cap is 2000",
        { reason: "too_large" },
      ),
    );
    open();

    expect(
      await screen.findByText("workspace:forest.actorRollback.plan.tooLarge"),
    ).toBeTruthy();
    api.plan.mockResolvedValueOnce(plan());
    fireEvent.click(
      screen.getByRole("button", { name: "common:error.tryAgain" }),
    );
    expect(await screen.findByText(/run\.start 250/)).toBeTruthy();
  });

  it("shows the actor's name, the counts and each conflict with its card", async () => {
    api.plan.mockResolvedValue(
      plan({
        edits: [
          {
            taskId: "t1",
            historyId: "h2",
            kind: "task",
            fields: ["status", "title"],
            verdict: "conflict",
            reason: "title changed by someone else",
            createdAt: "2026-12-03T11:00:00.000Z",
          },
        ],
        counts: { revert: 250, already: 4, conflict: 1, fixed: 0 },
      }),
    );
    open();

    expect(
      await screen.findByText(
        "workspace:forest.actorRollback.title Бот разработки",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/agent:u1/)).toBeNull();
    expect(screen.getByText(/plan\.toRevert 250/)).toBeTruthy();
    expect(
      screen.getByText("workspace:forest.actorRollback.plan.already 4"),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Вход" })).toBeTruthy();
    expect(screen.getByText("title changed by someone else")).toBeTruthy();
    expect(screen.getByText(/status, title/)).toBeTruthy();
  });

  it("counts every portion and blocks a second press while a call runs", async () => {
    api.plan.mockResolvedValue(plan());
    const first = deferred<ActorPortion>();
    const second = deferred<ActorPortion>();
    api.rollback
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    await waitFor(() =>
      expect(startButton().hasAttribute("disabled")).toBe(true),
    );
    fireEvent.click(startButton());
    expect(api.rollback).toHaveBeenCalledTimes(1);
    expect(api.rollback).toHaveBeenLastCalledWith({
      workspaceId: "ws",
      actor: "agent:u1",
      since: "since:day",
      expectEdits: 250,
    });

    first.resolve(portion(200, 50));
    expect(
      await screen.findByText(
        "workspace:forest.actorRollback.run.progress 200 250",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(api.rollback).toHaveBeenCalledTimes(2));
    expect(api.rollback.mock.calls[1]?.[0]).toMatchObject({ expectEdits: 50 });

    second.resolve(portion(50, 0));
    expect(
      await screen.findByText(
        "workspace:forest.actorRollback.run.progress 250 250",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(/workspace:forest\.actorRollback\.run\.done 250/),
    ).toBeTruthy();
  });

  it("stops on a network error and goes on with «Continue»", async () => {
    api.plan.mockResolvedValue(plan());
    api.rollback
      .mockResolvedValueOnce(portion(200, 50))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(portion(50, 0));
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText(
        "workspace:forest.actorRollback.run.stopped common:error.messages.network",
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: "workspace:forest.actorRollback.run.continue",
      }),
    );
    await waitFor(() => expect(api.rollback).toHaveBeenCalledTimes(3));
    expect(api.rollback.mock.calls[2]?.[0]).toMatchObject({ expectEdits: 50 });
    expect(await screen.findByText(/run\.done 250/)).toBeTruthy();
  });

  it("builds the plan again and says why after 409 plan_changed", async () => {
    api.plan
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(
        plan({ counts: { revert: 251, already: 0, conflict: 0, fixed: 0 } }),
      );
    api.rollback.mockRejectedValueOnce(
      new HttpError(
        409,
        "plan_changed: 251 edits to revert, the call expected 250",
        { reason: "plan_changed" },
      ),
    );
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText("workspace:forest.actorRollback.run.changed"),
    ).toBeTruthy();
    expect(await screen.findByText(/run\.start 251/)).toBeTruthy();
    expect(api.plan).toHaveBeenCalledTimes(2);
  });

  it("stops when a portion puts nothing back", async () => {
    api.plan.mockResolvedValue(plan());
    api.rollback.mockResolvedValueOnce({
      ...portion(0, 250),
      cards: [
        {
          taskId: "t1",
          ok: false,
          error: "locked",
          reverted: 0,
          conflicts: [],
        },
      ],
    });
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText("workspace:forest.actorRollback.run.stuck"),
    ).toBeTruthy();
    expect(screen.getByText("locked")).toBeTruthy();
    expect(api.rollback).toHaveBeenCalledTimes(1);
  });

  it("names a failed card that is only in the portion's refs", async () => {
    api.plan.mockResolvedValue(plan());
    api.rollback.mockResolvedValueOnce({
      ...portion(0, 250),
      cards: [
        {
          taskId: "t900",
          ok: false,
          error: "locked",
          reverted: 0,
          conflicts: [],
        },
      ],
      cardRefs: [
        { taskId: "t900", number: 900, title: "Дальняя", projectId: "p1" },
      ],
    });
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(await screen.findByRole("link", { name: "Дальняя" })).toBeTruthy();
    expect(
      screen.queryByText("workspace:forest.actorRollback.cardGone"),
    ).toBeNull();
  });

  it("does not count a card that failed once and went back later", async () => {
    api.plan.mockResolvedValue(plan());
    const card = { taskId: "t1", error: null, reverted: 0, conflicts: [] };
    const first = portion(200, 50);
    api.rollback
      .mockResolvedValueOnce({
        ...first,
        counts: { ...first.counts, failed: 1 },
        cards: [{ ...card, ok: false, error: "locked" }],
      })
      .mockResolvedValueOnce({
        ...portion(50, 0),
        cards: [{ ...card, ok: true, reverted: 1 }],
      });
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText(
        "workspace:forest.actorRollback.run.done 250 0 0",
      ),
    ).toBeTruthy();
  });

  it("keeps «Continue» when the plan's refresh fails too", async () => {
    api.plan
      .mockResolvedValueOnce(plan())
      .mockRejectedValue(new TypeError("Failed to fetch"));
    api.rollback
      .mockResolvedValueOnce(portion(200, 50))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    await waitFor(() => expect(api.plan).toHaveBeenCalledTimes(2));
    // Let the failed refresh reach the panel before the check.
    await new Promise((settled) => setTimeout(settled, 20));
    expect(
      screen.getByRole("button", {
        name: "workspace:forest.actorRollback.run.continue",
      }),
    ).toBeTruthy();
    expect(
      screen.getByText("workspace:forest.actorRollback.run.progress 200 250"),
    ).toBeTruthy();
  });

  it("names the workspace the rollback works in", () => {
    api.plan.mockReturnValue(new Promise(() => {}));
    open();
    expect(
      screen.getByText("workspace:forest.actorRollback.workspace taibe"),
    ).toBeTruthy();
  });

  it("draws 20 failed cards and counts the rest", async () => {
    api.plan.mockResolvedValue(plan());
    api.rollback.mockResolvedValueOnce({
      ...portion(0, 250),
      cards: Array.from({ length: 23 }, (_, index) => ({
        taskId: `f${index}`,
        ok: false,
        error: "locked",
        reverted: 0,
        conflicts: [],
      })),
    });
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText("workspace:forest.actorRollback.plan.more 3"),
    ).toBeTruthy();
    expect(screen.getAllByText("locked")).toHaveLength(20);
  });

  it("says in words that a permanent card keeps its status", async () => {
    api.plan.mockResolvedValue(plan());
    api.rollback.mockResolvedValueOnce({
      ...portion(0, 250),
      cards: [
        {
          taskId: "t1",
          ok: false,
          error: "permanent: a permanent question does not change status",
          reverted: 0,
          conflicts: [],
        },
      ],
    });
    open();

    fireEvent.click(await screen.findByText(/run\.start 250/));
    expect(
      await screen.findByText("tasks:card.permanence.errors.permanent"),
    ).toBeTruthy();
  });

  it("takes the question about all time back on the shown period", async () => {
    api.plan.mockResolvedValue(plan());
    open();
    await screen.findByText(/run\.start 250/);
    const press = (period: string) =>
      fireEvent.click(
        screen.getByRole("button", {
          name: `workspace:forest.actorRollback.period.${period}`,
        }),
      );

    press("all");
    // The question is open: the button of the old period waits for the answer.
    expect(startButton().hasAttribute("disabled")).toBe(true);
    press("day");
    expect(startButton().hasAttribute("disabled")).toBe(false);
    expect(
      screen.queryByText("workspace:forest.actorRollback.period.confirmAll"),
    ).toBeNull();
    expect(api.plan).toHaveBeenCalledTimes(1);
  });

  it("keeps the rollback off while the actor is on and links to turn it off", async () => {
    api.plan.mockResolvedValue(plan({ status: "active" }));
    open();

    expect(await screen.findByText(/run\.start 250/)).toBeTruthy();
    expect(startButton().hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText(/workspace:forest\.actorRollback\.run\.active/),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: "workspace:forest.actorRollback.run.disable",
        })
        .getAttribute("href"),
    ).toBe("/dashboard/settings/account/agents");
  });

  it("asks before it plans all time", async () => {
    api.plan.mockResolvedValue(plan());
    open();
    await screen.findByText(/run\.start 250/);

    fireEvent.click(
      screen.getByRole("button", {
        name: "workspace:forest.actorRollback.period.all",
      }),
    );
    expect(
      screen.getByText("workspace:forest.actorRollback.period.confirmAll"),
    ).toBeTruthy();
    expect(api.plan).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", {
        name: "workspace:forest.actorRollback.period.confirmAllYes",
      }),
    );
    await waitFor(() =>
      expect(api.plan).toHaveBeenLastCalledWith({
        workspaceId: "ws",
        actor: "agent:u1",
        since: "since:all",
      }),
    );
  });
});
