import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ApprovalItem } from "./approval-item";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock("@/hooks/mutations/forest/use-decide-approval", () => ({
  default: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/lib/format", () => ({
  formatDateTime: (value: string) => `time(${value})`,
  formatRelativeTime: (value: string) => `rel(${value})`,
}));

vi.mock("./approval-params", () => ({ ApprovalParams: () => null }));
vi.mock("./approval-summary", () => ({ ApprovalSummary: () => null }));

afterEach(cleanup);

const raw =
  "status_gone: «закрыто» is not a status of the card's project now; ask the owner again for one of: done, archived";

function show(status: string, failReason: string | null) {
  render(
    <ApprovalItem
      workspaceId="w1"
      approval={{
        id: "a1",
        action: "close_task",
        params: null,
        reason: null,
        requestedByName: "Агент",
        expiresAt: "2027-01-01T00:00:00Z",
        status,
        failReason,
      }}
    />,
  );
}

// TB-243: the owner reads the reason in words; the agent's text is in details.
describe("ApprovalItem failReason", () => {
  it("shows the code in words and keeps the full text in details", () => {
    show("failed", raw);
    expect(
      screen.getByText(
        'workspace:forest.approvals.failReason:{"reason":"workspace:forest.approvals.failCode.status_gone"}',
      ),
    ).toBeInTheDocument();
    const details = document.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain(
      "workspace:forest.approvals.failCode.details",
    );
    expect(details?.textContent).toContain(raw);
  });

  it("names an unknown code in generic words with the full text in details", () => {
    show("failed", "mystery: something else");
    expect(
      screen.getByText(
        'workspace:forest.approvals.failReason:{"reason":"workspace:forest.approvals.failCode.unknown"}',
      ),
    ).toBeInTheDocument();
    expect(document.querySelector("details")?.textContent).toContain(
      "mystery: something else",
    );
  });
});
