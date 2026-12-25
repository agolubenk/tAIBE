import { generateKeyPairSync } from "node:crypto";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

vi.mock("dotenv-mono", () => ({ config: () => {} }));

const config = {
  repositoryOwner: "example",
  repositoryName: "repo",
  repositoryId: 7,
  installationId: 5,
  verifiedGithubAccountId: "30",
  verifiedByUserId: "user-1",
};

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    query: {
      externalLinkTable: {
        findFirst: async () => ({
          id: "link-1",
          taskId: "task-1",
          integrationId: "integration-1",
          resourceType: "issue",
          externalId: "42",
          integration: {
            id: "integration-1",
            type: "github",
            isActive: true,
            config: JSON.stringify(config),
          },
        }),
      },
    },
  },
}));
vi.mock("../../../apps/api/src/plugins/sync/eligibility", () => ({
  canSyncTask: async () => true,
}));
vi.mock("../../../apps/api/src/plugins/sync/dispatch-issue-write", () => ({
  dispatchIssueWrite: async (
    _link: unknown,
    _config: unknown,
    send: () => Promise<unknown>,
  ) => ({ value: await send() }),
}));

const request = vi.fn<typeof fetch>();

type Routed = {
  method?: string;
  match: string;
  respond: (
    url: string,
    signal?: AbortSignal | null,
  ) => Response | Promise<Response>;
};

let routes: Routed[] = [];

function hang(signal?: AbortSignal | null) {
  return new Promise<Response>((_, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(signal.reason ?? new Error("aborted")),
      { once: true },
    );
  });
}

const callsTo = (path: string, method = "GET") =>
  request.mock.calls.filter(([input, init]) => {
    const url = input instanceof Request ? input.url : String(input);
    const verb =
      input instanceof Request ? input.method : (init?.method ?? "GET");
    return url.includes(path) && verb === method;
  });

beforeAll(() => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  vi.stubEnv("GITHUB_APP_ID", "123");
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", "test-only-secret");
  vi.stubEnv("GITHUB_PRIVATE_KEY_BASE64", "");
  vi.stubEnv("GITHUB_PRIVATE_KEY", privateKey);
});

beforeEach(() => {
  routes = [];
  request.mockReset();
  request.mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method =
      input instanceof Request ? input.method : (init?.method ?? "GET");
    const signal = input instanceof Request ? input.signal : init?.signal;
    for (const route of routes) {
      if (url === route.match && (!route.method || route.method === method))
        return route.respond(url, signal);
    }
    return Response.json({ message: "unexpected request" }, { status: 500 });
  });
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function importLabelSync() {
  const { syncLabelToGitHub } =
    await import("../../../apps/api/src/plugins/github/utils/sync-label-to-github");
  return syncLabelToGitHub;
}

const installedBase: Routed[] = [
  {
    match: "https://api.github.com/app/installations/5/access_tokens",
    method: "POST",
    respond: () =>
      Response.json(
        {
          token: "test-only-token",
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        },
        { status: 201 },
      ),
  },
  {
    match: "https://api.github.com/repos/example/repo",
    respond: () => Response.json({ id: config.repositoryId }),
  },
];

async function warmGitHubAuth() {
  routes = [...installedBase];
  const { getVerifiedInstallationOctokit } =
    await import("../../../apps/api/src/plugins/github/utils/github-app");
  await getVerifiedInstallationOctokit(config, true);
}

describe("GitHub label sync deadlines", () => {
  it("gives up on an unresponsive label write after 10 s, logs it, and answers the user", async () => {
    await warmGitHubAuth();
    const syncLabelToGitHub = await importLabelSync();
    vi.useFakeTimers();
    routes = [
      ...installedBase,
      {
        match: "https://api.github.com/repos/example/repo/labels/bug",
        respond: () => Response.json({ name: "bug" }),
      },
      {
        match: "https://api.github.com/repos/example/repo/issues/42/labels",
        method: "POST",
        respond: (_url, signal) => hang(signal),
      },
    ];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const pending = syncLabelToGitHub("task-1", "bug", "#ff0000");
    const settled = expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(callsTo("/issues/42/labels", "POST")).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('Failed to add label "bug"'),
      expect.anything(),
    );
  });

  it("does not turn a lookup timeout into a duplicate label creation and still adds it", async () => {
    await warmGitHubAuth();
    vi.useFakeTimers();
    routes = [
      ...installedBase,
      {
        match: "https://api.github.com/repos/example/repo/labels/bug",
        respond: (_url, signal) => hang(signal),
      },
      {
        match: "https://api.github.com/repos/example/repo/issues/42/labels",
        method: "POST",
        respond: () => Response.json({}, { status: 200 }),
      },
    ];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const syncLabelToGitHub = await importLabelSync();

    const pending = syncLabelToGitHub("task-1", "bug", "#ff0000");
    const settled = expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(callsTo("/repos/example/repo/labels", "POST")).toHaveLength(0);
    expect(callsTo("/issues/42/labels", "POST")).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('Failed to look up label "bug"'),
      expect.anything(),
    );
  });
});
