import { describe, expect, it, vi } from "vite-plus/test";
import { runInBackground } from "./in-flight";
import { publishEvent, settleEventHandlers, subscribeToEvent } from "./index";
import { trackHandler } from "./in-flight";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("settleEventHandlers", () => {
  it("waits for a handler that publish did not wait for", async () => {
    const gate = deferred();
    let done = false;
    await subscribeToEvent("settle.slow", async () => {
      await gate.promise;
      await new Promise((r) => setTimeout(r, 10));
      done = true;
    });

    await publishEvent("settle.slow", {});
    expect(done).toBe(false);

    const settled = settleEventHandlers();
    gate.resolve();
    await settled;
    expect(done).toBe(true);
  });

  it("waits for a handler that a handler started", async () => {
    const gate = deferred();
    let done = false;
    await subscribeToEvent("settle.first", async () => {
      await gate.promise;
      await publishEvent("settle.second", {});
    });
    await subscribeToEvent("settle.second", async () => {
      await new Promise((r) => setTimeout(r, 10));
      done = true;
    });

    await publishEvent("settle.first", {});
    const settled = settleEventHandlers();
    gate.resolve();
    await settled;
    expect(done).toBe(true);
  });

  it("settles after a handler fails", async () => {
    await subscribeToEvent("settle.fail", async () => {
      throw new Error("handler failed");
    });

    await publishEvent("settle.fail", {});
    await expect(settleEventHandlers()).resolves.toBeUndefined();
  });

  it("still lets a bounded producer wait for its handlers", async () => {
    let done = false;
    await subscribeToEvent("settle.bounded", async () => {
      await new Promise((r) => setTimeout(r, 10));
      done = true;
    });

    await publishEvent("settle.bounded", {}, { waitForHandlers: true });
    expect(done).toBe(true);
  });
});

describe("settleEventHandlers limits (TB-321)", () => {
  it("does not leak an unhandled rejection from a failing handler", async () => {
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    try {
      trackHandler(Promise.reject(new Error("boom")), "test.rejecting");
      await new Promise((r) => setTimeout(r, 20));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("gives up after the timeout and names the stuck event", async () => {
    let release!: () => void;
    trackHandler(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
      "test.stuck",
    );
    await expect(settleEventHandlers(10)).rejects.toThrow(/test\.stuck/);
    release();
  });
});

describe("runInBackground", () => {
  it("is waited for by settleEventHandlers", async () => {
    const gate = deferred();
    let done = false;
    runInBackground(
      "Background work failed:",
      gate.promise.then(() => {
        done = true;
      }),
    );

    const settled = settleEventHandlers();
    gate.resolve();
    await settled;
    expect(done).toBe(true);
  });

  it("logs a failure and does not throw it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("provider is down");
    runInBackground("Background work failed:", Promise.reject(error));

    await expect(settleEventHandlers()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("Background work failed:", error);
    log.mockRestore();
  });
});
