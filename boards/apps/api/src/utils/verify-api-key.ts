import { createHash } from "node:crypto";
import {
  and,
  eq,
  exists,
  getTableColumns,
  gt,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db, { schema } from "../database";
import { evaluateApiKeyUsage, type ApiKeyAllowance } from "./api-key-usage";
import { parsePermissions } from "./parse-permissions";
import { accessFromMetadata } from "./api-key-access";
import {
  readApiKeyMetadata,
  workspaceScopeFromMetadata,
} from "./api-key-workspace-scope";
import { notBannedCondition } from "./user-ban";

async function hashApiKey(key: string): Promise<string> {
  const hash = createHash("sha256").update(key).digest();
  return hash
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

export { parsePermissions };

const keyOwnerId = sql`coalesce(${schema.apikeyTable.referenceId}, ${schema.apikeyTable.userId})`;

// R-010: a key of an agent user acts under the agent's own name. Read with
// the key itself, so telling an agent apart costs no extra round trip.
const keyOwnerRole = sql<
  string | null
>`(select ${schema.userTable.role} from ${schema.userTable} where ${schema.userTable.id} = ${keyOwnerId})`;

const keyColumns = {
  ...getTableColumns(schema.apikeyTable),
  ownerRole: keyOwnerRole,
  ownerName: sql<
    string | null
  >`(select ${schema.userTable.name} from ${schema.userTable} where ${schema.userTable.id} = ${keyOwnerId})`,
};

function keyAgent(row: {
  ownerRole: string | null;
  ownerName: string | null;
}): { name: string } | null {
  return row.ownerRole === "agent" ? { name: row.ownerName ?? "agent" } : null;
}

export type ApiKeyRow = typeof schema.apikeyTable.$inferSelect & {
  ownerRole: string | null;
  ownerName: string | null;
};

// A damaged or double-encoded stored value stays fail-closed, but is no longer
// silent: warn with the key id only, never the metadata itself.
function metadataFields(metadata: string | null, id: string) {
  const state = readApiKeyMetadata(metadata);
  if (state.kind === "unreadable") {
    console.warn(`API key ${id}: stored metadata is unreadable`);
  } else if (state.kind === "decoded" && state.doubleEncoded) {
    console.warn(`API key ${id}: stored metadata is double-encoded`);
  }
  return {
    metadata: state.kind === "decoded" ? state.value : null,
    workspaceScope: workspaceScopeFromMetadata(state),
    access: accessFromMetadata(state),
  };
}

export function checkedApiKeyFromRow(row: ApiKeyRow) {
  const { ownerRole: _role, ownerName: _name, ...apiKey } = row;
  return {
    ...apiKey,
    userId: apiKey.referenceId ?? apiKey.userId ?? "",
    enabled: apiKey.enabled ?? false,
    permissions: parsePermissions(apiKey.permissions),
    ...metadataFields(apiKey.metadata, apiKey.id),
    agent: keyAgent(row),
  };
}

export function consumedApiKeyFromRow(
  row: ApiKeyRow,
  usage: ApiKeyAllowance,
  now: Date,
) {
  return {
    id: row.id,
    userId: row.referenceId ?? row.userId ?? "",
    name: row.name,
    prefix: row.prefix,
    start: row.start,
    enabled: row.enabled ?? false,
    expiresAt: row.expiresAt,
    permissions: parsePermissions(row.permissions),
    refillInterval: row.refillInterval,
    refillAmount: row.refillAmount,
    lastRefillAt: usage.lastRefillAt,
    rateLimitEnabled: row.rateLimitEnabled,
    rateLimitTimeWindow: row.rateLimitTimeWindow,
    rateLimitMax: row.rateLimitMax,
    requestCount: usage.requestCount,
    remaining: usage.remaining,
    lastRequest: now,
    ...metadataFields(row.metadata, row.id),
    agent: keyAgent(row),
  };
}

const agentOwner = alias(schema.userTable, "agent_owner");

// R-010: an agent works only while it is active and its owner may work. A
// disabled or archived agent (TB-74), a banned owner or one who deleted the
// account voids every key of the agent at once, whatever the key's own
// expiry; an archived agent comes back through a new key only.
function agentMayWork() {
  return or(
    sql`${keyOwnerRole} is distinct from 'agent'`,
    exists(
      db
        .select({ id: schema.agentProfileTable.userId })
        .from(schema.agentProfileTable)
        .innerJoin(
          agentOwner,
          eq(agentOwner.id, schema.agentProfileTable.ownerId),
        )
        .where(
          and(
            eq(schema.agentProfileTable.userId, keyOwnerId),
            isNull(schema.agentProfileTable.disabledAt),
            isNull(schema.agentProfileTable.archivedAt),
            notBannedCondition(agentOwner),
          ),
        ),
    ),
  );
}

function activeApiKey(hashedKey: string) {
  return and(
    eq(schema.apikeyTable.key, hashedKey),
    eq(schema.apikeyTable.enabled, true),
    // Fail closed even before legacy databases finish the repair migration.
    exists(
      db
        .select({ id: schema.userTable.id })
        .from(schema.userTable)
        .where(and(eq(schema.userTable.id, keyOwnerId), notBannedCondition())),
    ),
    agentMayWork(),
    or(
      isNull(schema.apikeyTable.expiresAt),
      gt(schema.apikeyTable.expiresAt, new Date()),
    ),
  );
}

async function checkApiKey(hashedKey: string) {
  const [row] = await db
    .select(keyColumns)
    .from(schema.apikeyTable)
    .where(activeApiKey(hashedKey))
    .limit(1);
  if (!row) return null;

  const usage = evaluateApiKeyUsage(row, new Date(), false);
  if (usage.status !== "valid") return usage;
  return {
    status: "valid" as const,
    rateLimit: usage.rateLimit,
    key: checkedApiKeyFromRow(row),
  };
}

export async function verifyApiKey(
  key: string,
  options: { consume?: boolean } = {},
) {
  const hashedKey = await hashApiKey(key);
  if (options.consume === false) return checkApiKey(hashedKey);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select(keyColumns)
      .from(schema.apikeyTable)
      .where(activeApiKey(hashedKey))
      .limit(1)
      .for("update");

    if (!row) {
      return null;
    }
    // A key may expire while SELECT waits for another request's row lock.
    const now = new Date();
    if (row.expiresAt && row.expiresAt <= now) return null;

    // Locking the key serializes quota/refill and window accounting across API
    // instances. Neither a stale lookup nor a rejected request can restore quota.
    const usage = evaluateApiKeyUsage(row, now, true);
    if (usage.status !== "valid") return usage;

    const { remaining, lastRefillAt, requestCount, rateLimit } = usage;
    await tx
      .update(schema.apikeyTable)
      .set({
        remaining,
        lastRefillAt,
        requestCount,
        lastRequest: now,
        updatedAt: now,
      })
      .where(eq(schema.apikeyTable.id, row.id));

    return {
      status: "valid" as const,
      rateLimit,
      key: consumedApiKeyFromRow(row, usage, now),
    };
  });
}

export async function readApiKeyCheck(key: string) {
  try {
    return await verifyApiKey(key, { consume: false });
  } catch (error) {
    console.error("Failed to read API key usage:", error);
    return null;
  }
}
