import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  getGithubApp: vi.fn(),
  verifyAndReceive: vi.fn(),
}));

vi.mock("../../../../apps/api/src/plugins/github/utils/github-app", () => ({
  getGithubApp: () => mocks.getGithubApp(),
}));

import { handleGitHubWebhook } from "../../../../apps/api/src/plugins/github/webhook-handler";

function signatureError() {
  return new AggregateError(
    [
      Object.assign(
        new Error(
          "[@octokit/webhooks] signature does not match event payload and secret",
        ),
        { status: 400 },
      ),
    ],
    "[@octokit/webhooks] signature does not match event payload and secret",
  );
}

function invalidJsonError() {
  return new AggregateError(
    [Object.assign(new SyntaxError("Unexpected token"), { status: 400 })],
    "Invalid JSON",
  );
}

function handlerFailure() {
  return new AggregateError(
    [
      new Error(
        'Failed query: insert into "task" ("title") values ($1)\nparams: private card text',
      ),
    ],
    "Failed query",
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getGithubApp.mockReturnValue({
    webhooks: { verifyAndReceive: mocks.verifyAndReceive },
  });
});

describe("handleGitHubWebhook failures", () => {
  it("reports a failing handler as a server error without its details", async () => {
    mocks.verifyAndReceive.mockRejectedValueOnce(handlerFailure());
    const spy = vi
      .spyOn(console, "error")
      .mockImplementationOnce(() => undefined);

    const result = await handleGitHubWebhook(
      "{}",
      "sha256=abc",
      "issues",
      "delivery-1",
    );

    expect(result).toEqual({
      success: false,
      error: "Webhook handler failed",
      status: 500,
    });
    expect(spy).toHaveBeenCalledOnce();
  });

  it("keeps a signature mismatch a client error", async () => {
    mocks.verifyAndReceive.mockRejectedValueOnce(signatureError());
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);

    const result = await handleGitHubWebhook(
      "{}",
      "sha256=abc",
      "issues",
      "delivery-1",
    );

    expect(result).toEqual({
      success: false,
      error: "Invalid webhook signature",
      status: 400,
    });
  });

  it("keeps an invalid JSON payload a client error", async () => {
    mocks.verifyAndReceive.mockRejectedValueOnce(invalidJsonError());
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);

    const result = await handleGitHubWebhook(
      "not-json",
      "sha256=abc",
      "issues",
      "delivery-1",
    );

    expect(result).toEqual({
      success: false,
      error: "Invalid JSON payload",
      status: 400,
    });
  });
});
