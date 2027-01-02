import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ImportRun } from "@/fetchers/import/get-import-run";
import { useImportRunFinished } from "./use-import-run-finished";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

afterEach(cleanup);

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

describe("useImportRunFinished", () => {
  it("invalidates boards, labels and my work once the run stops running", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    for (const key of KEYS) client.setQueryData(key, {});

    const { rerender } = renderHook(
      ({ value }: { value: ImportRun }) => useImportRunFinished(value),
      { wrapper, initialProps: { value: run({}) } },
    );
    for (const key of KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    rerender({ value: run({ status: "completed" }) });

    for (const key of KEYS)
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("leaves the caches alone while the run is still running", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    for (const key of KEYS) client.setQueryData(key, {});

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
