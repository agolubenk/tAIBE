import { describe, expect, it } from "vite-plus/test";
import { forestRefusal } from "./forest-refusal";
import { HttpError } from "./http-error";

// The body as the API sends it for a ForestError (http-exception-response.ts).
const refused = (status: number, body: Record<string, unknown>) =>
  HttpError.fromResponse({
    status,
    text: async () => JSON.stringify(body),
  });

describe("forestRefusal", () => {
  it("takes the forest code from the message, not the generic body code", async () => {
    const error = await refused(400, {
      message: "permanence_invalid: reviewAt: Invalid date",
      code: "BAD_REQUEST",
    });
    expect(forestRefusal(error)).toEqual({
      code: "permanence_invalid",
      reason: "reviewAt: Invalid date",
    });
  });

  it("keeps an API error code when the message has no forest code", async () => {
    const error = await refused(403, {
      message: "Read-only key",
      code: "READ_ONLY_KEY",
    });
    expect(forestRefusal(error)).toEqual({
      code: "READ_ONLY_KEY",
      reason: "Read-only key",
    });
  });

  it("gives nothing for an error that is not an HTTP answer", () => {
    expect(forestRefusal(new Error("offline"))).toBeNull();
  });
});
