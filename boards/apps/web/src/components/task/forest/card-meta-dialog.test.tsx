import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import updateCardMeta from "@/fetchers/forest/update-card-meta";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";
import { CardMetaDialog } from "./card-meta-dialog";
import type { CardMeta } from "./card-types";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  // The reason shows after "|" so a test sees what the text gets.
  useTranslation: () => ({
    t: (key: string, options?: { reason?: string }) =>
      options?.reason ? `${key}|${options.reason}` : key,
  }),
}));
vi.mock("@/fetchers/forest/update-card-meta", () => ({ default: vi.fn() }));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const meta: CardMeta = {
  kind: "task",
  severity: null,
  backlogId: null,
  halfBaked: false,
  report: null,
  notionPageId: null,
  notionStatus: null,
  executor: null,
  branch: null,
  pullRequests: [],
  files: [],
  tokens: null,
  costUsd: null,
  contextPack: null,
  permanence: null,
  permanenceParams: null,
  fingerprint: null,
  findingSource: null,
  nextDueAt: null,
  updatedBy: null,
  updatedAt: null,
  revision: null,
  mirrored: false,
};

function renderDialog() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <CardMetaDialog
        workspaceId="w"
        taskId="t"
        meta={meta}
        open
        onOpenChange={() => {}}
      />
    </QueryClientProvider>,
  );
  return { invalidate };
}

const type = (label: string, value: string) =>
  fireEvent.change(
    screen.getByLabelText(`tasks:card.permanence.fields.${label}`),
    {
      target: { value },
    },
  );
const save = () =>
  screen.getByRole("button", {
    name: "tasks:card.edit.save",
  }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CardMetaDialog: permanent question (TB-45)", () => {
  it("saves accepted only with its review date and reloads only My tasks", async () => {
    vi.mocked(updateCardMeta).mockResolvedValue(
      {} as Awaited<ReturnType<typeof updateCardMeta>>,
    );
    const { invalidate } = renderDialog();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:card.permanence.category.accepted",
      }),
    );
    type("reason", "Known and cheap");
    type("decidedBy", "owner");
    // Rule 3: accepted without a review date is not sent.
    expect(save().disabled).toBe(true);
    type("reviewAt", "2027-03-01");
    expect(save().disabled).toBe(false);
    fireEvent.click(save());

    await waitFor(() => expect(updateCardMeta).toHaveBeenCalled());
    expect(vi.mocked(updateCardMeta).mock.calls[0]?.[0]).toEqual({
      workspaceId: "w",
      taskId: "t",
      patch: {
        permanence: "accepted",
        permanenceParams: {
          reason: "Known and cheap",
          decidedBy: "owner",
          reviewAt: "2027-03-01",
        },
      },
    });
    // Rule 4: «My tasks» loads again for the badge. The board takes the
    // change from the socket event, not from a reload of the whole board.
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["assigned-tasks"] }),
    );
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["tasks"] });
  });

  // The bodies as the live API sends a ForestError: the forest code is in
  // body.reason, body.code is generic (TB-304).
  it.each([
    [
      403,
      {
        message:
          "approval_required: removing a category is the owner's decision",
        code: "FORBIDDEN",
        reason: "approval_required",
      },
      "tasks:card.permanence.errors.ownerDecision|removing a category is the owner's decision",
    ],
    [
      400,
      {
        message: "permanence_invalid: guard.ref: Too big",
        code: "BAD_REQUEST",
        reason: "permanence_invalid",
      },
      "tasks:card.permanence.errors.invalid|guard.ref: Too big",
    ],
  ])("names a %i refusal in words", async (status, body, text) => {
    vi.mocked(updateCardMeta).mockRejectedValue(
      await HttpError.fromResponse({
        status,
        text: async () => JSON.stringify(body),
      }),
    );
    renderDialog();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:card.permanence.category.check",
      }),
    );
    type("guardRef", "apps/api/src/a.test.ts");
    fireEvent.click(save());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text));
  });

  it("names each choice group for a screen reader", () => {
    renderDialog();
    expect(
      screen.getByRole("group", { name: "tasks:card.fields.permanence" }),
    ).toBeTruthy();
  });
});
