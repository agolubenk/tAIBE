import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { useActorRollback } from "./use-actor-rollback";

// R-023: the routes answer 403 to all but the owner (role "admin" itself,
// forest-types.ts isForestOwnerRole), so the rows give the action to the owner.
const auth = vi.hoisted(() => ({ role: "admin" as string | undefined }));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: { user: { role: auth.role } } }),
  },
}));

describe("useActorRollback", () => {
  it("lets the owner open the panel", () => {
    auth.role = "admin";
    const { result } = renderHook(() => useActorRollback("ws"));
    expect(result.current.open).toBeTypeOf("function");
    expect(result.current.sheet).toBeNull();
  });

  it("gives a member, an instance user-admin and a page without a workspace nothing", () => {
    for (const [role, workspaceId] of [
      ["user", "ws"],
      ["user,admin", "ws"],
      ["admin", undefined],
    ] as const) {
      auth.role = role;
      const { result } = renderHook(() => useActorRollback(workspaceId));
      expect(result.current.open).toBeUndefined();
    }
  });
});
