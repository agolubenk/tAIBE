import { createHash } from "node:crypto";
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

const path = ".claude/rules/01-base.md";
const content = "served bytes";
const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

// TB-336: collectChangeset reads entities, versions, push states and blobs in
// that order; the GitHub call is where a hung upstream is modelled.
let selects: Array<() => unknown[]> = [];
vi.mock("../../../apps/api/src/database", () => ({
  default: {
    select: () => ({
      from: () => {
        const rows = selects.length > 0 ? (selects.shift()?.() ?? []) : [];
        return { where: () => Promise.resolve(rows) };
      },
    }),
  },
}));

import { pushChangeset } from "../../../apps/api/src/ssr/pushback";
import type { PushTarget } from "../../../apps/api/src/ssr/push-target";

const target = new Map<string, PushTarget>([
  ["workspace-1", { repo: "owner/repo", branch: "main" }],
]);

const hang = (signal?: AbortSignal | null) =>
  new Promise<Response>((_, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(signal.reason ?? new Error("aborted")),
      { once: true },
    );
  });

describe("SSR push-back GitHub call deadline (TB-336)", () => {
  let directory: string;
  const saved = process.env.SSR_PUSH_GITHUB_TOKEN_FILE;

  beforeEach(() => {
    selects = [
      () => [{ latestVersionId: "version-1" }],
      () => [{ id: "version-1", files: [{ path, sha256: sha256(content) }] }],
      () => [],
      () => [{ sha256: sha256(content), content }],
    ];
    directory = mkdtempSync(join(tmpdir(), "tb336-pushback-timeout-"));
    const tokenFile = join(directory, "ssr_push_github_token");
    writeFileSync(tokenFile, "test-token\n", { mode: 0o400 });
    process.env.SSR_PUSH_GITHUB_TOKEN_FILE = tokenFile;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      realTimeout(Math.min(ms, 50)),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => hang(init?.signal)),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
    if (saved === undefined) delete process.env.SSR_PUSH_GITHUB_TOKEN_FILE;
    else process.env.SSR_PUSH_GITHUB_TOKEN_FILE = saved;
  });

  it("gives up on an unresponsive GitHub after 10 s", async () => {
    await expect(
      pushChangeset("workspace-1", "test push", undefined, target),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(AbortSignal.timeout).toHaveBeenCalledWith(10_000);
  });
});
