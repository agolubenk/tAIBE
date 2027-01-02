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

const ALL_KEYS = [
  ["tasks", "project"],
  ["projects", "workspace"],
  ["labels", "workspace"],
  ["assigned-tasks", "workspace"],
  ["workspace-activity", "workspace"],
  ["gitlab-integration", "project"],
];

const PARTIAL_KEYS = [
  ["tasks", "project"],
  ["labels", "workspace"],
];

const OTHER_WORKSPACE_LABELS = ["labels", "other-workspace"];

function setup() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  for (const key of ALL_KEYS)
    client.setQueryData(key, key[0] === "projects" ? [{ id: "project" }] : {});
  client.setQueryData(OTHER_WORKSPACE_LABELS, {});
  return { client, wrapper };
}

describe("GitLab import cache refresh", () => {
  it("invalidates the imported board, its labels and my work on success", async () => {
    const { client, wrapper } = setup();
    run.mockResolvedValue({ imported: 1 });

    const { result } = renderHook(() => useImportGitlabIssues(), { wrapper });
    act(() => result.current.mutate("project"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    for (const key of ALL_KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(OTHER_WORKSPACE_LABELS)?.isInvalidated).toBe(
      false,
    );
    client.clear();
  });

  it("refreshes only the imported board and its labels after a failure", async () => {
    const { client, wrapper } = setup();
    run.mockRejectedValue(new Error("connection lost after page one"));

    const { result } = renderHook(() => useImportGitlabIssues(), { wrapper });
    act(() => result.current.mutate("project"));
    await waitFor(() => expect(result.current.isError).toBe(true));

    for (const key of PARTIAL_KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of ALL_KEYS.filter(
      (key) => !PARTIAL_KEYS.some((partial) => partial[0] === key[0]),
    ))
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(client.getQueryState(OTHER_WORKSPACE_LABELS)?.isInvalidated).toBe(
      false,
    );
    client.clear();
  });

  it("falls back to unscoped labels when the project's workspace is unknown", async () => {
    const { client, wrapper } = setup();
    client.removeQueries({ queryKey: ["projects"] });
    run.mockResolvedValue({ imported: 1 });

    const { result } = renderHook(() => useImportGitlabIssues(), { wrapper });
    act(() => result.current.mutate("project"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(client.getQueryState(OTHER_WORKSPACE_LABELS)?.isInvalidated).toBe(
      true,
    );
    client.clear();
  });
});
