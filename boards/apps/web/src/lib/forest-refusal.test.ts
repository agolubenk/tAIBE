import { describe, expect, it } from "vite-plus/test";
import type { TFunction } from "i18next";
import { forestRefusal, refusalWords } from "./forest-refusal";
import { HttpError } from "./http-error";

// The body as the API sends it for a ForestError (http-exception-response.ts).
const refused = (status: number, body: Record<string, unknown>) =>
  HttpError.fromResponse({
    status,
    text: async () => JSON.stringify(body),
  });

describe("forestRefusal", () => {
  it("takes the forest code from body.reason, not the generic body code", async () => {
    const error = await refused(400, {
      message: "permanence_invalid: reviewAt: Invalid date",
      code: "BAD_REQUEST",
      reason: "permanence_invalid",
    });
    expect(forestRefusal(error)).toEqual({
      code: "permanence_invalid",
      reason: "reviewAt: Invalid date",
    });
  });

  it("falls back to body.code when the body has no reason", async () => {
    const error = await refused(400, {
      message: "permanence_invalid: reviewAt: Invalid date",
      code: "BAD_REQUEST",
    });
    expect(forestRefusal(error)).toEqual({
      code: "BAD_REQUEST",
      reason: "permanence_invalid: reviewAt: Invalid date",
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

const t = ((key: string) => key) as unknown as TFunction;

// TB-45 rule 1, acceptance 2: a status change of a permanent question names
// the reason, not the server's English text.
describe("refusalWords", () => {
  it("names the permanent refusal of a status change", async () => {
    const error = await refused(409, {
      message:
        "permanent: a permanent question does not change status: remove its category first",
      code: "CONFLICT",
      reason: "permanent",
    });
    expect(refusalWords(error, t)).toBe(
      "tasks:card.permanence.errors.permanent",
    );
  });

  it("gives nothing for another refusal", async () => {
    const error = await refused(409, {
      message: "lease_held: another session holds the lease",
      code: "CONFLICT",
    });
    expect(refusalWords(error, t)).toBeUndefined();
    expect(refusalWords(new Error("offline"), t)).toBeUndefined();
  });

  // GLM #601: a code from the prototype of an object is not a known refusal.
  it("gives nothing for a code that names an object method", async () => {
    for (const body of [
      {
        message: "constructor: something else",
        code: "CONFLICT",
        reason: "constructor",
      },
      { message: "something else", code: "CONFLICT", reason: "toString" },
    ]) {
      const error = await refused(409, body);
      expect(forestRefusal(error)?.code).toMatch(/^(constructor|toString)$/);
      expect(refusalWords(error, t)).toBeUndefined();
    }
  });
});
