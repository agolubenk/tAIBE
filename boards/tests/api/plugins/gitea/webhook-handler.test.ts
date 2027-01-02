import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  integrationFindFirst: vi.fn(),
  handleGiteaPush: vi.fn(),
}));

vi.mock("../../../../apps/api/src/database", () => ({
  default: {
    query: {
      integrationTable: {
        findFirst: (...args: unknown[]) => mocks.integrationFindFirst(...args),
      },
    },
  },
}));

vi.mock("../../../../apps/api/src/plugins/gitea/webhooks/push", () => ({
  handleGiteaPush: (...args: unknown[]) => mocks.handleGiteaPush(...args),
}));

import { handleGiteaWebhookRequest } from "../../../../apps/api/src/plugins/gitea/webhook-handler";

const secret = "gitea-secret";

function sign(payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

const pushPayload = JSON.stringify({
  ref: "refs/heads/main",
  repository: { name: "web" },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.integrationFindFirst.mockResolvedValue({
    id: "integration-1",
    type: "gitea",
    config: JSON.stringify({ webhookSecret: secret }),
  });
});

describe("handleGiteaWebhookRequest handler failures", () => {
  it("reports a failing handler as a server error without its details", async () => {
    mocks.handleGiteaPush.mockRejectedValueOnce(
      new Error(
        'Failed query: insert into "comment" params: private card text',
      ),
    );
    const spy = vi
      .spyOn(console, "error")
      .mockImplementationOnce(() => undefined);

    const result = await handleGiteaWebhookRequest(
      "integration-1",
      pushPayload,
      sign(pushPayload),
      "push",
    );

    expect(result).toEqual({
      success: false,
      error: "Webhook handler failed",
      status: 500,
    });
    expect(spy).toHaveBeenCalledOnce();
  });

  it("still rejects a wrong signature without the server error status", async () => {
    const result = await handleGiteaWebhookRequest(
      "integration-1",
      pushPayload,
      "0".repeat(64),
      "push",
    );

    expect(result).toEqual({
      success: false,
      error: "Invalid webhook signature",
    });
    expect(mocks.handleGiteaPush).not.toHaveBeenCalled();
  });
});
