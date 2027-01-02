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
  run.mockReset();
});

const KEYS = [
  ["tasks", "project"],
  ["projects", "workspace"],
  ["labels", "workspace"],
  ["assigned-tasks", "workspace"],
  ["workspace-activity", "workspace"],
  ["gitlab-integration", "project"],
];

describe("GitLab import cache refresh", () => {
  it.each(["success", "failure"])(
    "invalidates the imported board, its labels and my work after %s",
    async (outcome) => {
      const client = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      for (const key of KEYS) client.setQueryData(key, {});
      if (outcome === "success") run.mockResolvedValue({ imported: 1 });
      else run.mockRejectedValue(new Error("connection lost after page one"));

      const { result } = renderHook(() => useImportGitlabIssues(), {
        wrapper,
      });
      act(() => result.current.mutate("project"));
      await waitFor(() =>
        expect(
          outcome === "success"
            ? result.current.isSuccess
            : result.current.isError,
        ).toBe(true),
      );

      for (const key of KEYS)
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      client.clear();
    },
  );
});
