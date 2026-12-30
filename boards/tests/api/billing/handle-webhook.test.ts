import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../../apps/api/src/database", () => ({ default: {} }));
vi.mock("../../../apps/api/src/billing/config", () => ({
  planForProductId: () => null,
}));

const { buildSubscriptionUpdates } = await import(
  "../../../apps/api/src/billing/controllers/handle-webhook"
);

describe("buildSubscriptionUpdates", () => {
  it("maps a known subscription event when the object carries no status", () => {
    expect(
      buildSubscriptionUpdates({
        type: "subscription.active",
        data: { id: "sub_1" },
      }).status,
    ).toBe("active");
  });

  it("prefers the status on the object itself", () => {
    expect(
      buildSubscriptionUpdates({
        type: "subscription.active",
        data: { id: "sub_1", status: "paused" },
      }).status,
    ).toBe("paused");
  });

  it("ignores an event type named like an Object property", () => {
    for (const type of ["constructor", "toString", "hasOwnProperty"]) {
      expect(
        buildSubscriptionUpdates({ type, data: { id: "sub_1" } }).status,
      ).toBeUndefined();
    }
  });
});
