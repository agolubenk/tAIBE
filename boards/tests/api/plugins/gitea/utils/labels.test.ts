import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../../../../apps/api/src/database", () => ({ default: {} }));
vi.mock("../../../../../apps/api/src/plugins/gitea/utils/gitea-api", () => ({
  createGiteaClient: vi.fn(),
  getRepo: vi.fn(),
}));

const { getLabelColor } = await import(
  "../../../../../apps/api/src/plugins/gitea/utils/labels"
);
const { toHexColor } = await import(
  "../../../../../apps/api/src/plugins/gitea/utils/sync-label-to-gitea"
);

describe("Gitea label colors", () => {
  it("returns explicit and fallback colors", () => {
    expect(getLabelColor("priority:urgent")).toBe("EF4444");
    expect(getLabelColor("custom:label")).toBe("6B7280");
  });

  it("falls back for a color or label named like an Object property", () => {
    expect(getLabelColor("constructor")).toBe("6B7280");
    expect(toHexColor("constructor")).toBe("6B7280");
    expect(toHexColor("toString")).toBe("6B7280");
    expect(toHexColor("red")).toBe("EF4444");
  });
});
