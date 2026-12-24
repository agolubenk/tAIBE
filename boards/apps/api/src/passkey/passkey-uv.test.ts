import { describe, expect, it } from "vite-plus/test";
import { admitsNoUserVerification } from "./passkey-uv";

function body(flags: number, length = 37) {
  const data = Buffer.alloc(length);
  if (length > 32) data[32] = flags;
  return {
    response: { response: { authenticatorData: data.toString("base64url") } },
  };
}

describe("admitsNoUserVerification (TB-330)", () => {
  it("reads the UV flag of the authenticator data", () => {
    expect(admitsNoUserVerification(body(0x01))).toBe(true);
    expect(admitsNoUserVerification(body(0x41))).toBe(true);
    expect(admitsNoUserVerification(body(0x05))).toBe(false);
  });

  it.each([
    [undefined],
    [null],
    ["text"],
    [{}],
    [{ response: null }],
    [{ response: { response: {} } }],
    [{ response: { response: { authenticatorData: 7 } } }],
    [body(0, 32)],
  ])("leaves %j to the plugin's checks", (value) => {
    expect(admitsNoUserVerification(value)).toBe(false);
  });
});
