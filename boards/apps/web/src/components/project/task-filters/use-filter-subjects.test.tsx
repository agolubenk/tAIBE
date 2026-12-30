import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import type { TaskFilterControls } from "./filter-subject";
import { useFilterSubjects } from "./use-filter-subjects";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const controls = {
  filters: {
    status: null,
    priority: null,
    assignee: null,
    dueDate: null,
    labels: null,
    customFields: null,
    negated: null,
  },
  updateFilter: vi.fn(),
  toggleFilter: vi.fn(),
  setNegated: vi.fn(),
  updateCustomFieldFilter: vi.fn(),
  clearFilters: vi.fn(),
  activeFilterCount: 0,
} as unknown as TaskFilterControls;

describe("useFilterSubjects", () => {
  it("uses the column slug for the status option value and its count", () => {
    const columns = [
      { id: "col-1", slug: "doing", name: "Doing", isFinal: false },
    ];
    const tasks = [{ id: "t1", status: "doing", labels: [] }];
    const { result } = renderHook(() =>
      useFilterSubjects({
        controls,
        options: {
          members: [],
          labels: [],
          customFields: [],
          usedCustomFieldValues: {},
        } as unknown as Parameters<typeof useFilterSubjects>[0]["options"],
        columns: columns as unknown as Parameters<
          typeof useFilterSubjects
        >[0]["columns"],
        tasks: tasks as unknown as Parameters<
          typeof useFilterSubjects
        >[0]["tasks"],
        showStatus: true,
      }),
    );

    const status = result.current.find((subject) => subject.id === "status");
    expect(status?.options).toEqual([
      expect.objectContaining({ value: "doing", count: 1 }),
    ]);
  });
});
