import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

vi.mock("../../../apps/api/src/events", () => ({
  subscribeToEvent: vi.fn(),
  publishEvent: vi.fn(),
}));

import {
  addConnection,
  addUserConnection,
  broadcastToUser,
  initializeWebSocketAdapter,
  removeConnection,
  removeUserConnection,
  revokeSessionConnections,
  shutdownWebSocketAdapter,
} from "../../../apps/api/src/ws/index";
import {
  forgetRevokedSessions,
  readSessionsRevoked,
  revokedSession,
  SESSION_REPLACED_CODE,
  SESSIONS_REVOKED,
} from "../../../apps/api/src/ws/session-connections";

type FakeWs = {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function fakeWs(): FakeWs {
  return { send: vi.fn(), close: vi.fn() };
}

const ws = (fake: FakeWs) => fake as never;

describe("revokeSessionConnections — TB-31 R-5 «Сокеты»", () => {
  const originalRedisUrl = process.env.REDIS_URL;
  const cleanup: Array<() => void> = [];

  function userSocket(userId: string, sessionId?: string) {
    const fake = fakeWs();
    const conn = addUserConnection(userId, ws(fake), sessionId);
    cleanup.push(() => removeUserConnection(userId, conn));
    return fake;
  }

  function projectSocket(userId: string, sessionId?: string) {
    const fake = fakeWs();
    const conn = addConnection(
      "project-1",
      ws(fake),
      userId,
      userId,
      "workspace-1",
      sessionId,
    );
    cleanup.push(() => removeConnection("project-1", conn));
    return fake;
  }

  beforeEach(async () => {
    delete process.env.REDIS_URL;
    await initializeWebSocketAdapter();
  });

  afterEach(async () => {
    for (const drop of cleanup.splice(0)) drop();
    await shutdownWebSocketAdapter();
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
  });

  it("replaced: closes the old session's sockets with 4001 and no message; the rest stay", async () => {
    const oldUser = userSocket("user-1", "s-old");
    const oldProject = projectSocket("user-1", "s-old");
    const otherTab = userSocket("user-1", "s-other");
    const apiKey = userSocket("user-1");

    await revokeSessionConnections("user-1", ["s-old"], "replaced");

    expect(oldUser.close).toHaveBeenCalledWith(
      SESSION_REPLACED_CODE,
      "Session replaced",
    );
    expect(oldProject.close).toHaveBeenCalledWith(
      SESSION_REPLACED_CODE,
      "Session replaced",
    );
    expect(oldUser.send).not.toHaveBeenCalled();
    expect(otherTab.close).not.toHaveBeenCalled();
    expect(apiKey.close).not.toHaveBeenCalled();

    broadcastToUser("user-1", { type: "NOTIFICATION_CREATED" });
    expect(otherTab.send).toHaveBeenCalledTimes(1);
    expect(apiKey.send).toHaveBeenCalledTimes(1);
    expect(oldUser.send).not.toHaveBeenCalled();
  });

  it("revoked: USER_ACCESS_REVOKED then 1008 on the user socket, 1008 on the project socket", async () => {
    const user = userSocket("user-1", "s-gone");
    const project = projectSocket("user-1", "s-gone");
    const kept = userSocket("user-1", "s-initiator");

    await revokeSessionConnections("user-1", ["s-gone"], "revoked");

    expect(JSON.parse(user.send.mock.calls[0][0])).toEqual({
      type: "USER_ACCESS_REVOKED",
    });
    expect(user.close).toHaveBeenCalledWith(1008, "User access revoked");
    expect(project.send).not.toHaveBeenCalled();
    expect(project.close).toHaveBeenCalledWith(1008, "User access revoked");
    expect(kept.send).not.toHaveBeenCalled();
    expect(kept.close).not.toHaveBeenCalled();
  });

  it("closes the socket even when the message cannot be sent", async () => {
    const user = userSocket("user-1", "s-gone");
    user.send.mockImplementation(() => {
      throw new Error("socket is gone");
    });

    await revokeSessionConnections("user-1", ["s-gone"], "revoked");

    expect(user.close).toHaveBeenCalledWith(1008, "User access revoked");
  });

  it("touches only the named user's sockets", async () => {
    const mine = userSocket("user-1", "s-1");
    const theirs = userSocket("user-2", "s-1");
    const theirProject = projectSocket("user-2", "s-1");

    await revokeSessionConnections("user-1", ["s-1"], "revoked");

    expect(mine.close).toHaveBeenCalled();
    expect(theirs.close).not.toHaveBeenCalled();
    expect(theirProject.close).not.toHaveBeenCalled();
  });

  it("remembers a revoked session so a socket opened late still closes (TB-281)", async () => {
    forgetRevokedSessions();
    expect(revokedSession("s-gone")).toBeNull();

    await revokeSessionConnections("user-1", ["s-gone"], "revoked");
    expect(revokedSession("s-gone")).toBe("revoked");

    await revokeSessionConnections("user-1", ["s-replaced"], "replaced");
    expect(revokedSession("s-replaced")).toBe("replaced");
    expect(revokedSession("s-other")).toBeNull();
    expect(revokedSession(undefined)).toBeNull();
    forgetRevokedSessions();
  });

  it("an empty list closes nothing", async () => {
    const user = userSocket("user-1", "s-1");
    await revokeSessionConnections("user-1", [], "revoked");
    expect(user.close).not.toHaveBeenCalled();
  });
});

describe("readSessionsRevoked — a message from another instance", () => {
  it("reads a well-formed message", () => {
    const read = readSessionsRevoked({
      type: SESSIONS_REVOKED,
      sessionIds: ["a", "b"],
      mode: "replaced",
    });
    expect(read?.mode).toBe("replaced");
    expect([...(read?.sessionIds ?? [])]).toEqual(["a", "b"]);
  });

  it.each([
    { type: "USER_ACCESS_REVOKED" },
    { type: SESSIONS_REVOKED, sessionIds: ["a"], mode: "all" },
    { type: SESSIONS_REVOKED, sessionIds: "a", mode: "revoked" },
    { type: SESSIONS_REVOKED, sessionIds: ["a", 7], mode: "revoked" },
    { type: SESSIONS_REVOKED, sessionIds: [""], mode: "revoked" },
    { type: SESSIONS_REVOKED, mode: "revoked" },
  ])("closes nothing on %o", (message) => {
    expect(readSessionsRevoked(message)).toBeNull();
  });
});
