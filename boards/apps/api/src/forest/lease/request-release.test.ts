import { describe, expect, it } from "vite-plus/test";
import { capLeaseExpiry, LEASE_RELEASE_GRACE_SECONDS } from "./request-release";

const now = new Date("2026-10-27T10:00:00Z");

describe("capLeaseExpiry", () => {
  it("keeps a lease that already ends within a minute", () => {
    const soon = new Date(now.getTime() + 30_000);
    expect(capLeaseExpiry(soon, now)).toEqual(soon);
  });

  it("caps a longer lease to a minute from now", () => {
    const later = new Date(now.getTime() + 1800_000);
    expect(capLeaseExpiry(later, now)).toEqual(
      new Date(now.getTime() + LEASE_RELEASE_GRACE_SECONDS * 1000),
    );
  });
});
