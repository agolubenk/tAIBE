import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type {
  ImportRun,
  ImportRunProject,
} from "@/fetchers/import/get-import-run";
import { useImportRunFinished } from "./use-import-run-finished";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

afterEach(cleanup);

function project(patch: Partial<ImportRunProject>): ImportRunProject {
  return {
    sourceId: "source-1",
    name: "Imported",
    status: "completed",
    projectId: "project",
    projectSlug: "imported",
    counts: {
      columns: 1,
      tasks: 1,
      labels: 1,
      comments: 0,
      assignees: 0,
      relations: 0,
    },
    warnings: [],
    error: null,
    ...patch,
  };
}

function run(patch: Partial<ImportRun>): ImportRun {
  return {
    id: "run-1",
    workspaceId: "workspace",
    source: "linear",
    status: "running",
    includeComments: true,
    message: null,
    error: null,
    projects: [],
    createdAt: "2027-01-02T00:00:00.000Z",
    finishedAt: null,
    ...patch,
  } as ImportRun;
}

const KEYS = [
  ["projects", "workspace"],
  ["tasks", "project"],
  ["labels", "workspace"],
  ["assigned-tasks", "workspace"],
  ["workspace-activity", "workspace"],
  ["import-runs", "workspace"],
];

const OTHER_BOARD = ["tasks", "other-project"];

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  for (const key of KEYS) client.setQueryData(key, {});
  client.setQueryData(OTHER_BOARD, {});
  return { client, wrapper };
}

describe("useImportRunFinished", () => {
  it("invalidates the imported boards, labels and my work once the run stops running", () => {
    const { client, wrapper } = setup();

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    for (const key of KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    rerender({
      value: run({ status: "completed", projects: [project({})] }),
    });

    for (const key of KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(OTHER_BOARD)?.isInvalidated).toBe(false);
    client.clear();
  });

  it("refreshes every board of a multi-project run", () => {
    const { client, wrapper } = setup();
    client.setQueryData(["tasks", "second"], {});

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    rerender({
      value: run({
        status: "completed",
        projects: [
          project({}),
          project({ sourceId: "source-2", projectId: "second" }),
        ],
      }),
    });

    expect(client.getQueryState(["tasks", "second"])?.isInvalidated).toBe(true);
    client.clear();
  });

  it("falls back to the whole tasks tree when the run reports no projects", () => {
    const { client, wrapper } = setup();

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    rerender({
      value: run({
        status: "completed",
        projects: [project({ projectId: null, projectSlug: null })],
      }),
    });

    expect(client.getQueryState(OTHER_BOARD)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("refreshes only the run when it failed before writing anything", () => {
    const { client, wrapper } = setup();

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    rerender({
      value: run({
        status: "failed",
        projects: [
          project({
            status: "failed",
            projectId: null,
            projectSlug: null,
            error: "boom",
          }),
        ],
      }),
    });

    expect(
      client.getQueryState(["import-runs", "workspace"])?.isInvalidated,
    ).toBe(true);
    for (const key of KEYS.filter((key) => key[0] !== "import-runs"))
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(client.getQueryState(OTHER_BOARD)?.isInvalidated).toBe(false);
    client.clear();
  });

  it("leaves the caches alone while the run is still running", () => {
    const { client, wrapper } = setup();

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    rerender({
      value: run({ status: "running", message: "Reading comments (300)" }),
    });

    for (const key of KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    client.clear();
  });
});
