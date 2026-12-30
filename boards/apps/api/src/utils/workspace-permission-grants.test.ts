import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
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
  users: Array<{ id?: string; role: string | null }>;
  members: Array<{ workspaceId: string; userId?: string; role: string | null }>;
  stored: Array<{
    workspaceId: string;
    role: string;
    permission: string | null;
  }>;
};

const dialect = new PgDialect();

// Columns the fake enforces: dropping one of these from the real query must
// fail a test, so the rows below are never returned wholesale.
const FILTERED_COLUMNS = new Set(["id", "user_id", "workspace_id", "role"]);

function wherePredicates(query: FakeQuery) {
  const where = step(query, "where")?.[0];
  if (!where) return [];
  const { sql, params } = dialect.sqlToQuery(where as SQL);
  const paramAt = (token: string) =>
    params[Number(token.trim().replace("$", "")) - 1];
  const predicates: Array<{ column: string; values: unknown[] }> = [];
  for (const match of sql.matchAll(/"\w+"\."(\w+)" in \(([^)]*)\)/g)) {
    predicates.push({
      column: match[1] ?? "",
      values: (match[2] ?? "").split(",").map(paramAt),
    });
  }
  for (const match of sql.matchAll(/"\w+"\."(\w+)" = (\$\d+)/g)) {
    predicates.push({
      column: match[1] ?? "",
      values: [paramAt(match[2] ?? "")],
    });
  }
  return predicates.filter(({ column }) => FILTERED_COLUMNS.has(column));
}

const camelCase = (column: string) =>
  column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

function filterRows<T extends object>(rows: T[], query: FakeQuery) {
  const predicates = wherePredicates(query);
  return rows.filter((row) =>
    predicates.every(({ column, values }) =>
      values.includes((row as Record<string, unknown>)[camelCase(column)]),
    ),
  );
}

function setup(fixtures: Partial<Fixtures>) {
  const all: Fixtures = {
    users: (fixtures.users ?? []).map((user) => ({ id: "user-1", ...user })),
    members: (fixtures.members ?? []).map((member) => ({
      userId: "user-1",
      ...member,
    })),
    stored: fixtures.stored ?? [],
  };
  m.state.respond = (query: FakeQuery) => {
    if (query.op !== "select") return undefined;
    const table = step(query, "from")?.[0];
    if (table === fakeSchema.userTable) return filterRows(all.users, query);
    if (table === fakeSchema.workspaceUserTable)
      return filterRows(all.members, query);
    if (table === fakeSchema.workspaceRoleTable)
      return filterRows(all.stored, query);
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

  it("reads roles past padded and empty list separators", async () => {
    for (const role of [
      "limited, reader",
      "limited,,reader",
      " ,limited, reader, ",
    ]) {
      setup({
        users: [{ role: "member" }],
        members: [{ workspaceId: "ws-a", role }],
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
    }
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

  it("ignores memberships that belong to another user", async () => {
    setup({
      users: [{ role: "member" }],
      members: [
        { workspaceId: "ws-a", role: "viewer" },
        { workspaceId: "ws-b", userId: "user-2", role: "viewer" },
      ],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1");

    expect(grants.workspaceIds).toEqual(["ws-a"]);
    expect(grants.allows("ws-b", { task: ["read"] })).toBe(false);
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
      members: [
        { workspaceId: "ws-a", role: "viewer" },
        { workspaceId: "ws-b", role: "viewer" },
      ],
      stored: [],
    });

    const grants = await workspacePermissionGrants("user-1", {
      workspaceIds: ["ws-a"],
    });

    expect(grants.workspaceIds).toEqual(["ws-a"]);
    expect(grants.allows("ws-b", { task: ["read"] })).toBe(false);
  });
});
