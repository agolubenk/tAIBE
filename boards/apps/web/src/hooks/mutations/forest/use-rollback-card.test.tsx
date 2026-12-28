import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import rollbackCardHistory from "@/fetchers/forest/rollback-card-history";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import useRollbackCard from "./use-rollback-card";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/fetchers/forest/rollback-card-history", () => ({
  default: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const refused = (body: Record<string, unknown>) =>
  HttpError.fromResponse({
    status: 409,
    text: async () => JSON.stringify(body),
  });

afterEach(() => vi.clearAllMocks());

// TB-45 rule 1: a rollback that would close a permanent question is refused
// (`restore-task.ts`); the body is the one the live API sends.
describe("useRollbackCard", () => {
  it("names the reason when a permanent question refuses the rollback", async () => {
    vi.mocked(rollbackCardHistory).mockRejectedValueOnce(
      await refused({
        message:
          "permanent: a permanent question does not change status: remove its category first",
        code: "CONFLICT",
        reason: "permanent",
      }),
    );
    const { result } = renderHook(() => useRollbackCard("w", "t"), {
      wrapper,
    });
    act(() =>
      result.current.mutate({} as Parameters<typeof rollbackCardHistory>[0]),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "tasks:card.permanence.errors.permanent",
      ),
    );
  });

  it("keeps the server text for another refusal", async () => {
    vi.mocked(rollbackCardHistory).mockRejectedValueOnce(
      await refused({ message: "Version not found", code: "NOT_FOUND" }),
    );
    const { result } = renderHook(() => useRollbackCard("w", "t"), {
      wrapper,
    });
    act(() =>
      result.current.mutate({} as Parameters<typeof rollbackCardHistory>[0]),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Version not found"),
    );
  });
});
