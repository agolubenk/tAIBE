import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import useImportGitlabIssues from "./use-import-gitlab-issues";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/fetchers/gitlab-integration/import-gitlab-issues", () => ({
  default: run,
}));

afterEach(cleanup);
beforeEach(() => {
  run.mockReset().mockResolvedValue({ imported: 1 });
});

describe("GitLab import cache refresh", () => {
  it("invalidates the imported board after the import succeeds", async () => {
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const boardKey = ["tasks", "project"];
    client.setQueryData(boardKey, {});
    client.setQueryData(["projects", "workspace"], {});

    const { result } = renderHook(() => useImportGitlabIssues(), { wrapper });
    act(() => result.current.mutate("project"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(client.getQueryState(boardKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(["projects", "workspace"])?.isInvalidated).toBe(
      true,
    );
    client.clear();
  });
});
