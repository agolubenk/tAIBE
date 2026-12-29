import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ForestJournalEntry } from "./forest-types";
import { JournalRow } from "./journal-row";

// R-023 (TB-43 S43-2): the owner opens an actor's edits from the journal; the
// rollback takes agent:, key: and bearer: actors only (the server's parseActor).
afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));
vi.mock("@/lib/format", () => ({
  formatDateTime: (value: string) => value,
  formatRelativeTime: () => "5 min ago",
}));
vi.mock("./forest-task-link", () => ({
  ForestTaskLink: ({ title }: { title: string }) => <a href="#card">{title}</a>,
}));

const entry = (overrides: Partial<ForestJournalEntry>): ForestJournalEntry => ({
  id: "j1",
  actorId: "key:k1:dev",
  actorKind: "agent",
  actorName: "dev",
  action: "task.update",
  targetType: "task",
  targetId: "t1",
  outcome: "allowed",
  detail: null,
  createdAt: "2026-12-03T10:00:00.000Z",
  taskNumber: 7,
  taskTitle: "Вход",
  projectId: "p1",
  projectName: "tAIBE",
  ...overrides,
});

const show = (item: ForestJournalEntry, onRollback?: () => void) =>
  render(
    <ul>
      <JournalRow workspaceId="ws" entry={item} onRollback={onRollback} />
    </ul>,
  );

describe("JournalRow — the actor's edits", () => {
  it("opens the exact actor id of the entry", () => {
    const onRollback = vi.fn();
    show(entry({}), onRollback);

    fireEvent.click(
      screen.getByRole("button", {
        name: "workspace:forest.actorRollback.open dev",
      }),
    );
    expect(onRollback).toHaveBeenCalledWith({
      actor: "key:k1:dev",
      name: "dev",
    });
  });

  it("takes every form the server takes, a session label with spaces too", () => {
    for (const actorId of [
      "key:k1:taibe backend",
      "bearer:u1:a b",
      "key:k1",
      "agent:u1",
    ]) {
      const onRollback = vi.fn();
      show(entry({ actorId, actorName: "dev" }), onRollback);
      fireEvent.click(
        screen.getByRole("button", { name: /actorRollback\.open/ }),
      );
      expect(onRollback).toHaveBeenCalledWith({ actor: actorId, name: "dev" });
      cleanup();
    }
  });

  it("offers no rollback of a person's session or a system actor", () => {
    for (const actorId of [
      "session:s1",
      "u1",
      "system:scheduler",
      undefined,
      // An agent user is one session: the server refuses a label (400).
      "agent:u1:x",
      "key:",
      "key: k1",
    ]) {
      show(entry({ actorId, actorKind: "owner-ui" }), vi.fn());
      expect(
        screen.queryByRole("button", { name: /actorRollback\.open/ }),
      ).toBeNull();
      cleanup();
    }
  });

  it("offers nothing when the reader is not the owner", () => {
    show(entry({}));
    expect(
      screen.queryByRole("button", { name: /actorRollback\.open/ }),
    ).toBeNull();
  });
});
