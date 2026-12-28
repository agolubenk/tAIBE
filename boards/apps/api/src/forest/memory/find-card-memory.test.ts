import type {
  CardMemoryAnswer,
  CardMemoryClient,
  CardMemoryKeyResult,
} from "@kaneo/claude-mem-reader";
import { describe, expect, it } from "vite-plus/test";
import { orderMemoryKeys } from "./card-memory-keys";
import {
  createCardMemoryFinder,
  FAILED_MS,
  FRESH_MS,
  STALE_MS,
} from "./find-card-memory";

function result(key: string, count: number): CardMemoryKeyResult {
  return {
    key,
    matchedOn: "key",
    count,
    capped: false,
    latest: [
      {
        id: count,
        title: `About ${key}`,
        project: "t-boards",
        createdAt: "2026-11-13T10:00:00.000Z",
      },
    ],
  };
}

// A client that answers from a script: a number is a count for every key,
// an Error is thrown. It records each call.
function scriptedClient(script: (number | Error)[]) {
  const calls: string[][] = [];
  const projects: (readonly string[] | undefined)[] = [];
  const client: CardMemoryClient = {
    async find(keys, roots) {
      calls.push(keys);
      projects.push(roots);
      const step = script.shift();
      if (step === undefined) throw new Error("script is over");
      if (step instanceof Error) throw step;
      const answer: CardMemoryAnswer = {
        keys: keys.map((key) => result(key, step)),
      };
      return answer;
    },
  };
  return { client, calls, projects };
}

// The workspace's claude-mem project roots (memoryRoots).
const ROOTS = ["tAIBE"];

function clockAt(start: number) {
  const clock = { now: start, tick: (ms: number) => (clock.now += ms) };
  return clock;
}

describe("createCardMemoryFinder", () => {
  // Control lens on 20290bce9: no searchable key is not a proxy failure.
  it("answers an empty available list for no keys and does not call the proxy", async () => {
    const { client, calls } = scriptedClient([]);
    const find = createCardMemoryFinder(client);
    expect(await find([], ROOTS)).toEqual({
      available: true,
      reason: null,
      stale: false,
      fetchedAt: null,
      keys: [],
    });
    expect(calls).toHaveLength(0);
  });

  it("reuses a fresh answer for a minute, for the same key set in any order", async () => {
    const clock = clockAt(1_000_000);
    const { client, calls } = scriptedClient([3, 7]);
    const find = createCardMemoryFinder(client, () => clock.now);

    const first = await find(["TB-108", "g88se9086hag2gzm0fgjul5w"], ROOTS);
    expect(first).toMatchObject({ available: true, stale: false });
    expect(first.keys[0]?.count).toBe(3);
    expect(first.fetchedAt?.getTime()).toBe(1_000_000);

    clock.tick(FRESH_MS - 1);
    const second = await find(["g88se9086hag2gzm0fgjul5w", "TB-108"], ROOTS);
    expect(second.keys[0]?.count).toBe(3);
    expect(calls).toHaveLength(1);

    clock.tick(1);
    const third = await find(["TB-108", "g88se9086hag2gzm0fgjul5w"], ROOTS);
    expect(third.keys[0]?.count).toBe(7);
    expect(calls).toHaveLength(2);
  });

  it("returns the last answer as stale when the proxy fails within a day", async () => {
    const clock = clockAt(5_000_000);
    const { client } = scriptedClient([4, new Error("proxy down")]);
    const find = createCardMemoryFinder(client, () => clock.now);

    await find(["TB-113"], ROOTS);
    clock.tick(STALE_MS - 1);
    const stale = await find(["TB-113"], ROOTS);
    expect(stale).toMatchObject({ available: true, stale: true });
    expect(stale.fetchedAt?.getTime()).toBe(5_000_000);
    expect(stale.keys[0]?.count).toBe(4);
  });

  it("answers unavailable when the proxy fails and the last answer is a day old", async () => {
    const clock = clockAt(9_000_000);
    const { client, calls } = scriptedClient([
      2,
      new Error("proxy down"),
      new Error("proxy down"),
    ]);
    const find = createCardMemoryFinder(client, () => clock.now);

    await find(["TB-113"], ROOTS);
    clock.tick(STALE_MS);
    expect(await find(["TB-113"], ROOTS)).toMatchObject({
      available: false,
      reason: "worker-unreachable",
      stale: false,
      keys: [],
    });
    // The old answer is dropped, not shown again on the next failure.
    clock.tick(FAILED_MS);
    expect(await find(["TB-113"], ROOTS)).toMatchObject({ available: false });
    expect(calls).toHaveLength(3);
  });

  it("does not ask the proxy for 10 s after a failure, for any key set", async () => {
    const clock = clockAt(2_000_000);
    const { client, calls } = scriptedClient([5, new Error("proxy down"), 6]);
    const find = createCardMemoryFinder(client, () => clock.now);

    await find(["TB-1"], ROOTS);
    clock.tick(FRESH_MS);
    expect(await find(["TB-1"], ROOTS)).toMatchObject({ stale: true });
    expect(calls).toHaveLength(2);

    clock.tick(FAILED_MS - 1);
    expect(await find(["TB-1"], ROOTS)).toMatchObject({
      available: true,
      stale: true,
    });
    expect(await find(["TB-2"], ROOTS)).toMatchObject({ available: false });
    expect(calls).toHaveLength(2);

    clock.tick(1);
    expect(await find(["TB-2"], ROOTS)).toMatchObject({
      available: true,
      stale: false,
    });
    expect(calls).toHaveLength(3);
  });

  it("answers unavailable when the first call fails", async () => {
    const { client } = scriptedClient([new Error("proxy down")]);
    const find = createCardMemoryFinder(client);
    expect(await find(["TB-1"], ROOTS)).toMatchObject({ available: false });
  });

  it("coalesces concurrent calls of the same key set into one proxy call", async () => {
    let release: (value: CardMemoryAnswer) => void = () => {};
    const gate = new Promise<CardMemoryAnswer>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client: CardMemoryClient = {
      async find(keys) {
        calls += 1;
        await gate;
        return { keys: keys.map((key) => result(key, 2)) };
      },
    };
    const find = createCardMemoryFinder(client);
    const a = find(["TB-1"], ROOTS);
    const b = find(["TB-1"], ROOTS);
    await Promise.resolve();
    release({ keys: [result("TB-1", 2)] });
    expect((await a).keys[0]?.count).toBe(2);
    expect((await b).keys[0]?.count).toBe(2);
    expect(calls).toBe(1);
  });

  it("does not coalesce different key sets and forgets a finished call", async () => {
    const clock = clockAt(0);
    const { client, calls } = scriptedClient([1, 2, 3]);
    const find = createCardMemoryFinder(client, () => clock.now);
    await Promise.all([find(["TB-1"], ROOTS), find(["TB-2"], ROOTS)]);
    expect(calls).toHaveLength(2);
    clock.tick(FRESH_MS);
    expect((await find(["TB-1"], ROOTS)).keys[0]?.count).toBe(3);
    expect(calls).toHaveLength(3);
  });

  // TB-58 (R-002): fail closed, before the cache and the failure pause.
  it("answers no-product-map for a workspace without roots and does not call the proxy", async () => {
    const { client, calls } = scriptedClient([]);
    const find = createCardMemoryFinder(client);
    for (const keys of [["TB-1"], []]) {
      expect(await find(keys, [])).toEqual({
        available: false,
        reason: "no-product-map",
        stale: false,
        fetchedAt: null,
        keys: [],
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("sends the roots and keeps separate answers for separate root sets", async () => {
    const clock = clockAt(0);
    const { client, calls, projects } = scriptedClient([1, 2]);
    const find = createCardMemoryFinder(client, () => clock.now);
    expect((await find(["TB-1"], ["tAIBE", "tAIBE-lab"])).keys[0]?.count).toBe(
      1,
    );
    expect((await find(["TB-1"], ["HR_Helper-v2"])).keys[0]?.count).toBe(2);
    expect((await find(["TB-1"], ["tAIBE-lab", "tAIBE"])).keys[0]?.count).toBe(
      1,
    );
    expect(calls).toHaveLength(2);
    expect(projects).toEqual([["tAIBE", "tAIBE-lab"], ["HR_Helper-v2"]]);
  });

  it("keeps separate answers for separate key sets", async () => {
    const clock = clockAt(0);
    const { client, calls } = scriptedClient([1, 2]);
    const find = createCardMemoryFinder(client, () => clock.now);
    expect((await find(["TB-1"], ROOTS)).keys[0]?.count).toBe(1);
    expect((await find(["TB-2"], ROOTS)).keys[0]?.count).toBe(2);
    expect((await find(["TB-1"], ROOTS)).keys[0]?.count).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe("orderMemoryKeys", () => {
  it("keeps valid keys in order, drops repeats, empties and other words, caps at 6", () => {
    expect(
      orderMemoryKeys([
        "g88se9086hag2gzm0fgjul5w",
        "TB-108",
        null,
        "TB-108",
        "free text",
        undefined,
        "s-tb-update-tb108",
        "d-tb113-mem-1311",
        "m-166-1311",
        "s-tb-mcp-restart-1311",
        "q-extra-1311",
      ]),
    ).toEqual([
      "g88se9086hag2gzm0fgjul5w",
      "TB-108",
      "s-tb-update-tb108",
      "d-tb113-mem-1311",
      "m-166-1311",
      "s-tb-mcp-restart-1311",
    ]);
  });
});
