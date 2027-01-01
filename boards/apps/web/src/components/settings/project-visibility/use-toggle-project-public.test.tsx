import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { Project } from "@/types/project";
import { useToggleProjectPublic } from "./use-toggle-project-public";

const m = vi.hoisted(() => ({ updateProject: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: m.updateProject }),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe("useToggleProjectPublic (TB-368)", () => {
  beforeEach(() => {
    m.updateProject.mockReset().mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it.each([true, false])(
    "sends only the new visibility (was %s)",
    async (isPublic) => {
      const project = {
        id: "p1",
        name: "Old name",
        slug: "old",
        description: "Old text",
        icon: "Layout",
        isPublic,
      } as Project;
      const { result } = renderHook(() =>
        useToggleProjectPublic(project, "w1"),
      );

      await act(() => result.current());

      expect(m.updateProject.mock.calls).toEqual([
        [{ id: "p1", isPublic: !isPublic }],
      ]);
    },
  );
});
