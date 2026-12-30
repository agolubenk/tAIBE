import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type FakeDbState,
  type FakeQuery,
  fakeSchema,
  step,
} from "../agent-identity/fake-db.test-helper";
import { workspacePermissionGrants } from "./workspace-permission-grants";

const m = vi.hoisted(() => ({
  state: { respond: () => undefined, queries: [] } as FakeDbState,
}));

vi.mock("../database", async () => {
  const { createFakeDb, fakeSchema } =
    await import("../agent-identity/fake-db.test-helper");
  return { default: createFakeDb(m.state), schema: fakeSchema };
});

type Fixtures = {
  users: Array<{ role: string | null }>;
  members: Array<{ workspaceId: string; role: string | null }>;
  stored: Array<{
    workspaceId: string;
    role: string;
    permission: string | null;
  }>;
};

function setup(fixtures: Partial<Fixtures>) {
  const all: Fixtures = {
    users: [],
    members: [],
    stored: [],
    ...fixtures,
  };
  m.state.respond = (query: FakeQuery) => {
    if (query.op !== "select") return undefined;
    const table = step(query, "from")?.[0];
    if (table === fakeSchema.userTable) return all.users;
    if (table === fakeSchema.workspaceUserTable) return all.members;
    if (table === fakeSchema.workspaceRoleTable) return all.stored;
    return [];
  };
}

const storedRequirement = (permission: Record<string, string[]>) =>
  JSON.stringify(permission);

describe("workspacePermissionGrants", () => {
  beforeEach(() => {
    m.state.queries.length = 0;
    setup({});
  });

  it("keeps same-name roles separate per workspace", async () => {
    setup({
      users: [{ role: "member" }],
      members: [
        { workspaceId: "ws-a", role: "custom" },
        { workspaceId: "ws-b", role: "custom" },
      ],
      stored: [
        {
          workspaceId: "ws-a",
          role: "custom",
          permission: storedRequirement({ task: ["read"] }),
        },
        {
          workspaceId: "ws-b",
          role: "custom",
          permission: storedRequirement({ task: ["create"] }),
        },
      ],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.isInstanceAdmin).toBe(false);
    expect([...grants.workspaceIds].sort()).toEqual(["ws-a", "ws-b"]);
    expect(grants.allows("ws-a", { task: ["read"] })).toBe(true);
    expect(grants.allows("ws-b", { task: ["read"] })).toBe(false);
    expect(grants.allows("ws-b", { task: ["create"] })).toBe(true);
    expect(grants.allows("ws-c", { task: ["read"] })).toBe(false);
  });

  it("allows when any role of a multi-role membership grants the permission", async () => {
    setup({
      users: [{ role: "member" }],
      members: [{ workspaceId: "ws-a", role: "limited,reader" }],
      stored: [
        {
          workspaceId: "ws-a",
          role: "limited",
          permission: storedRequirement({ task: ["create"] }),
        },
        {
          workspaceId: "ws-a",
          role: "reader",
          permission: storedRequirement({ task: ["read"] }),
        },
      ],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.allows("ws-a", { task: ["read"] })).toBe(true);
    expect(grants.allows("ws-a", { task: ["create"] })).toBe(true);
    expect(grants.allows("ws-a", { task: ["delete"] })).toBe(false);
  });

  it("falls back to built-in role statements when no stored row exists", async () => {
    setup({
      users: [{ role: "member" }],
      members: [{ workspaceId: "ws-a", role: "viewer" }],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.allows("ws-a", { task: ["read"] })).toBe(true);
    expect(grants.allows("ws-a", { task: ["create"] })).toBe(false);
  });

  it("lets an instance admin read every workspace without stored grants", async () => {
    setup({
      users: [{ role: "admin" }],
      members: [],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.isInstanceAdmin).toBe(true);
    expect(grants.allows("ws-a", { workspace: ["delete"] })).toBe(true);
    expect(
      m.state.queries.filter(
        (query) => step(query, "from")?.[0] === fakeSchema.workspaceRoleTable,
      ),
    ).toHaveLength(0);
  });

  it("denies every workspace when the user has no active row", async () => {
    setup({
      users: [],
      members: [{ workspaceId: "ws-a", role: "owner" }],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.allows("ws-a", { workspace: ["read"] })).toBe(false);
  });

  it("requires the api key permissions to cover the requested permission", async () => {
    setup({
      users: [{ role: "member" }],
      members: [{ workspaceId: "ws-a", role: "member" }],
      stored: [
        {
          workspaceId: "ws-a",
          role: "member",
          permission: storedRequirement({ task: ["read", "update"] }),
        },
      ],
    });

    const keyed = await workspacePermissionGrants("user-1", {
      apiKeyPermissions: { task: ["read"] },
    });
    expect(keyed.allows("ws-a", { task: ["read"] })).toBe(true);
    expect(keyed.allows("ws-a", { task: ["update"] })).toBe(false);

    const unrestricted = await workspacePermissionGrants("user-1", {
      apiKeyPermissions: null,
    });
    expect(unrestricted.allows("ws-a", { task: ["update"] })).toBe(true);
  });

  it("reads only the requested workspaces' memberships", async () => {
    setup({
      users: [{ role: "member" }],
      members: [{ workspaceId: "ws-a", role: "viewer" }],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1", {
      workspaceIds: ["ws-a"],
    });

    expect(grants.workspaceIds).toEqual(["ws-a"]);
    const memberSelect = m.state.queries.find(
      (query) => step(query, "from")?.[0] === fakeSchema.workspaceUserTable,
    );
    expect(memberSelect && step(memberSelect, "where")).toHaveLength(1);
  });
});
