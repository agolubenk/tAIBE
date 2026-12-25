import { describe, expect, it } from "vite-plus/test";
import { parseActor } from "./actor-ref";

describe("parseActor (R-023 S43-1)", () => {
  it("names the whole key for any session label (acceptance 6)", () => {
    expect(parseActor("key:K1")).toEqual({
      kind: "key",
      id: "K1",
      base: "key:K1",
    });
    expect(parseActor("key:K1:s1")).toMatchObject({
      base: "key:K1",
      label: "s1",
    });
    expect(parseActor("key:K1:a:b")).toMatchObject({
      base: "key:K1",
      label: "a:b",
    });
    expect(parseActor("bearer:U1:dev-1")).toEqual({
      kind: "bearer",
      id: "U1",
      base: "bearer:U1",
      label: "dev-1",
    });
  });

  it("takes an agent user only without a label", () => {
    expect(parseActor("agent:U1")?.base).toBe("agent:U1");
    expect(parseActor("agent:U1:s1")).toBeNull();
  });

  it("refuses other forms", () => {
    for (const actor of [
      "",
      "key",
      "key:",
      "key::s1",
      "session:abc",
      "KEY:K1",
      " key:K1",
      "key:K 1",
      "key:K1:",
    ]) {
      expect(parseActor(actor)).toBeNull();
    }
  });
});
