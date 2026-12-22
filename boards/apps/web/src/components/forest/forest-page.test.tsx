import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ForestPage } from "./forest-page";

afterEach(cleanup);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/forest/use-approvals", () => ({
  default: () => ({ data: { items: [] } }),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: { user: { role: "user" } } }) },
}));

const { stub } = vi.hoisted(() => ({
  stub: (name: string) => () => name,
}));
vi.mock("./pulse-tab", () => ({ PulseTab: stub("pulse") }));
vi.mock("./trees-tab", () => ({ TreesTab: stub("trees") }));
vi.mock("./sectors-tab", () => ({ SectorsTab: stub("sectors") }));
vi.mock("./logs-tab", () => ({ LogsTab: stub("logs") }));
vi.mock("./approvals-tab", () => ({ ApprovalsTab: stub("approvals") }));
vi.mock("./leases-tab", () => ({ LeasesTab: stub("leases") }));
vi.mock("./sessions-tab", () => ({ SessionsTab: stub("sessions") }));
vi.mock("./journal-tab", () => ({ JournalTab: stub("journal") }));
vi.mock("./mirror-tab", () => ({ MirrorTab: stub("mirror") }));
vi.mock("./graph/graph-tab", () => ({ GraphTab: stub("graph") }));
vi.mock("./permanent/permanent-tab", () => ({
  PermanentTab: ({ workspaceId }: { workspaceId: string }) => (
    <p>permanent of {workspaceId}</p>
  ),
}));

// TB-45 rule 5: the tab is in the row and opens its lazy panel.
describe("ForestPage permanent tab", () => {
  it("shows the tab and loads its panel when it is open", async () => {
    render(
      <ForestPage workspaceId="w" tab="permanent" onTabChange={vi.fn()} />,
    );
    expect(
      screen.getByRole("tab", { name: "workspace:forest.tabs.permanent" }),
    ).toBeVisible();
    expect(await screen.findByText("permanent of w")).toBeVisible();
  });
});
