import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const runNightlyPush = vi.fn();
vi.mock("../../../apps/api/src/ssr/pushback", () => ({
  runNightlyPush: (...args: unknown[]) => runNightlyPush(...args),
}));
vi.mock("../../../apps/api/src/database", () => ({
  default: {
    select: () => ({
      from: () =>
        Promise.resolve([{ id: "workspace-1" }, { id: "workspace-2" }]),
    }),
  },
}));

import { runNightlySsrPush } from "../../../apps/api/src/scheduler/ssr-nightly-push";

describe("SSR nightly push after a GitHub timeout (TB-336)", () => {
  let directory: string;
  const saved = {
    tokenFile: process.env.SSR_PUSH_GITHUB_TOKEN_FILE,
    targets: process.env.SSR_PUSH_TARGETS,
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "tb336-nightly-push-"));
    const tokenFile = join(directory, "ssr_push_github_token");
    writeFileSync(tokenFile, "test-token\n", { mode: 0o400 });
    process.env.SSR_PUSH_GITHUB_TOKEN_FILE = tokenFile;
    process.env.SSR_PUSH_TARGETS =
      "workspace-1=owner-a/repo-a@main,workspace-2=owner-b/repo-b@main";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    runNightlyPush.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
    for (const [name, value] of [
      ["SSR_PUSH_GITHUB_TOKEN_FILE", saved.tokenFile],
      ["SSR_PUSH_TARGETS", saved.targets],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("continues with the next workspace and reports degraded", async () => {
    runNightlyPush
      .mockRejectedValueOnce(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      )
      .mockResolvedValueOnce({
        pushed: true,
        commitSha: "commit-2",
        files: [],
        conflicts: [],
      });

    expect(await runNightlySsrPush()).toEqual({ degraded: true });
    expect(runNightlyPush).toHaveBeenCalledTimes(2);
    expect(runNightlyPush.mock.calls[1]?.[0]).toBe("workspace-2");
  });
});
