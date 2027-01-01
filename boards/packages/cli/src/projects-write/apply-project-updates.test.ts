import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { KaneoApiLayer } from "../api/kaneo-api.js";
import {
  fakeHttpClient,
  json,
  memoryConfigStore,
  type RecordedRequest,
  testSession,
} from "../testing/test-layers.js";
import { applyProjectUpdates } from "./apply-project-updates.js";

const record = {
  id: "p1",
  workspaceId: "w1",
  slug: "KAN",
  name: "Web",
  icon: "Rocket",
  description: "",
  isPublic: false,
  archivedAt: null,
};

function run(second: () => Response) {
  const recorded: RecordedRequest[] = [];
  const layer = KaneoApiLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        fakeHttpClient(
          () => (recorded.length === 1 ? json(record) : second()),
          recorded,
        ),
        testSession(),
        memoryConfigStore().layer,
      ),
    ),
  );
  return {
    recorded,
    result: Effect.runPromise(
      Effect.result(
        applyProjectUpdates("p1", [{ name: "Web" }, { isPublic: true }]).pipe(
          Effect.provide(layer),
        ),
      ),
    ),
  };
}

describe("applyProjectUpdates", () => {
  it("sends the updates in order and returns the last answer", async () => {
    const { recorded, result } = run(() => json({ ...record, isPublic: true }));
    expect(Result.getOrThrow(await result).isPublic).toBe(true);
    expect(recorded.map((request) => request.body)).toEqual([
      { name: "Web" },
      { isPublic: true },
    ]);
  });

  it("fails and says what was saved when publishing is refused", async () => {
    const { result } = run(() => json({ message: "no project:share" }, 403));
    const outcome = await result;
    expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
      _tag: "InvalidArgument",
      message: expect.stringContaining(
        "The other fields are saved, but the visibility is not changed",
      ),
    });
  });
});
