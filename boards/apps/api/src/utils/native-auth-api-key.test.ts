import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { verifyApiKey } = vi.hoisted(() => ({ verifyApiKey: vi.fn() }));
vi.mock("./verify-api-key", () => ({ verifyApiKey }));

import { assertNativeAuthApiKeyAllowed } from "./native-auth-api-key";

type AuthContext = Parameters<typeof assertNativeAuthApiKeyAllowed>[0];

function context(path: string) {
  return {
    path,
    query: {},
    headers: new Headers({ "x-api-key": "test-key" }),
    context: {},
  } as unknown as AuthContext;
}

describe("assertNativeAuthApiKeyAllowed", () => {
  beforeEach(() => {
    verifyApiKey.mockReset();
  });

  it("refuses an unknown organization operation even when its name is on Object.prototype", async () => {
    await expect(
      assertNativeAuthApiKeyAllowed(context("/organization/constructor")),
    ).rejects.toMatchObject({ body: { code: "SESSION_REQUIRED" } });
    expect(verifyApiKey).not.toHaveBeenCalled();
  });

  it("allows a listed organization operation with a valid key", async () => {
    verifyApiKey.mockResolvedValue({
      status: "valid",
      key: { id: "key-1", userId: "user-1", permissions: null },
    });
    const ctx = context("/organization/list");

    await expect(assertNativeAuthApiKeyAllowed(ctx)).resolves.toBeUndefined();
    expect(
      (ctx.context as { kaneoApiKey?: { id: string } }).kaneoApiKey?.id,
    ).toBe("key-1");
  });
});
