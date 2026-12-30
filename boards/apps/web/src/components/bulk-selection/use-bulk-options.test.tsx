import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { useBulkOptions } from "./use-bulk-options";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe("useBulkOptions", () => {
  it("uses the column slug as the status value", () => {
    const actions = {
      columns: [
        { id: "col-1", slug: "doing", name: "Doing", isFinal: false },
        { id: "col-2", slug: "shipped", name: "Shipped", isFinal: true },
      ],
      members: [],
      labels: [],
    } as unknown as Parameters<typeof useBulkOptions>[0];

    const { result } = renderHook(() => useBulkOptions(actions));

    expect(result.current.columnOptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "doing", label: "Doing" }),
        expect.objectContaining({ value: "shipped", label: "Shipped" }),
      ]),
    );
    expect(
      result.current.columnOptions.some(
        (option) => option.value === "col-1" || option.value === "col-2",
      ),
    ).toBe(false);
  });
});
