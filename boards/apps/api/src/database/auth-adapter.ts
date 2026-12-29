import { AsyncLocalStorage } from "node:async_hooks";
import type { BetterAuthOptions } from "better-auth";
import type { DBAdapter } from "better-auth/adapters";
import {
  type DrizzleAdapterConfig,
  drizzleAdapter,
} from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { asc, count, eq, inArray, sql } from "drizzle-orm";
import { answerTakenLoginAdapter } from "../username/username-taken";
import {
  hasInstanceAdminRole,
  instanceAdminRoleSql,
} from "../utils/instance-admin-role";
import db, { schema } from ".";

type OtherSessionRevocationAdapter = DBAdapter & {
  revokeOtherUserSessions(
    userId: string,
    currentToken: string,
    remove: (tokens: string[]) => Promise<void>,
  ): Promise<void>;
};

function supportsOtherSessionRevocation(
  adapter: DBAdapter,
): adapter is OtherSessionRevocationAdapter {
  return (
    "revokeOtherUserSessions" in adapter &&
    typeof adapter.revokeOtherUserSessions === "function"
  );
}

export async function revokeOtherUserSessions(
  adapter: DBAdapter,
  userId: string,
  currentToken: string,
  remove: (tokens: string[]) => Promise<void>,
) {
  if (!supportsOtherSessionRevocation(adapter)) {
    throw new Error("Session revocation requires the locking auth adapter");
  }
  await adapter.revokeOtherUserSessions(userId, currentToken, remove);
}

export function authDatabaseAdapter(config: DrizzleAdapterConfig) {
  return (options: BetterAuthOptions): OtherSessionRevocationAdapter => {
    const adapter = drizzleAdapter(db, config)(options);
    const otherSessionRevocation = new AsyncLocalStorage<{
      adapter: DBAdapter;
      where: Parameters<DBAdapter["deleteMany"]>[0]["where"];
    }>();
    const sessionDeleteBatch = 500;
    const userLockBatch = 500;
    async function deleteMatchingSessions(
      data: Parameters<DBAdapter["deleteMany"]>[0],
    ): Promise<number> {
      return db.transaction(async (tx) => {
        const transactionAdapter = drizzleAdapter(tx, config)(options);
        let deleted = 0;
        for (;;) {
          // Page instead of materializing every matching session at once.
          // Ordered by user so consecutive batches keep the same lock order.
          const batch = await transactionAdapter.findMany<{
            id: string;
            userId: string;
          }>({
            model: "session",
            where: data.where,
            select: ["id", "userId"],
            sortBy: { field: "userId", direction: "asc" },
            limit: sessionDeleteBatch,
          });
          if (batch.length === 0) break;
          const userIds = [
            ...new Set(batch.map((session) => session.userId)),
          ].sort();
          for (let index = 0; index < userIds.length; index += userLockBatch) {
            // MCP redemption takes the same user-before-session lock order.
            // Run DELETE after this lock: a DELETE started before waiting could
            // miss a newly redeemed session in its statement snapshot.
            await tx
              .select({ id: schema.userTable.id })
              .from(schema.userTable)
              .where(
                inArray(
                  schema.userTable.id,
                  userIds.slice(index, index + userLockBatch),
                ),
              )
              .orderBy(asc(schema.userTable.id))
              .for("update");
          }
          deleted += await transactionAdapter.deleteMany({
            model: "session",
            where: [
              {
                field: "id",
                value: batch.map((session) => session.id),
                operator: "in",
              },
            ],
          });
          if (batch.length < sessionDeleteBatch) break;
        }
        return deleted;
      });
    }
    const locked: OtherSessionRevocationAdapter = {
      ...adapter,
      async revokeOtherUserSessions(userId, currentToken, remove) {
        await db.transaction(async (tx) => {
          // Lock even when no other session existed before waiting. MCP code
          // redemption takes this user lock before validating its approver.
          await tx
            .select({ id: schema.userTable.id })
            .from(schema.userTable)
            .where(eq(schema.userTable.id, userId))
            .for("update");
          const transactionAdapter = drizzleAdapter(tx, config)(options);
          const where: Parameters<DBAdapter["deleteMany"]>[0]["where"] = [
            { field: "userId", value: userId },
            { field: "token", value: currentToken, operator: "ne" },
          ];
          const sessions = await transactionAdapter.findMany<{ token: string }>(
            {
              model: "session",
              where,
              select: ["token"],
              limit: Number.MAX_SAFE_INTEGER,
            },
          );
          const scope = { adapter: transactionAdapter, where };
          await otherSessionRevocation.run(scope, async () => {
            // Keep the provider's deletion hooks and secondary-cache cleanup.
            // The token list is only for those effects, never the bulk predicate.
            if (sessions.length) {
              await remove(sessions.map((session) => session.token));
            } else {
              await transactionAdapter.deleteMany({ model: "session", where });
            }
          });
        });
      },
      async findMany<T>(data: Parameters<DBAdapter["findMany"]>[0]) {
        const scope = otherSessionRevocation.getStore();
        if (data.model !== "session" || !scope)
          return adapter.findMany<T>(data);
        return scope.adapter.findMany<T>({
          ...data,
          limit: Number.MAX_SAFE_INTEGER,
        });
      },
      async delete<T>(data: Parameters<DBAdapter["delete"]>[0]) {
        if (data.model !== "session") return adapter.delete<T>(data);
        const scope = otherSessionRevocation.getStore();
        if (scope) return scope.adapter.delete<T>(data);
        // A single session delete serializes with MCP code redemption through
        // the session row lock itself; no user lock or transaction is needed.
        return adapter.delete<T>(data);
      },
      async deleteMany(data: Parameters<DBAdapter["deleteMany"]>[0]) {
        if (data.model !== "session") return adapter.deleteMany(data);
        const scope = otherSessionRevocation.getStore();
        if (scope) {
          return scope.adapter.deleteMany({ ...data, where: scope.where });
        }
        return deleteMatchingSessions(data);
      },
      async update<T>(data: Parameters<DBAdapter["update"]>[0]) {
        if (
          data.model !== "user" ||
          !Object.hasOwn(data.update, "role") ||
          hasInstanceAdminRole(data.update.role)
        ) {
          return adapter.update<T>(data);
        }

        return db.transaction(async (tx) => {
          // Serialize role removals across API instances, keeping the count
          // and write in the same transaction so cross-demotions cannot race.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(2026, 1732)`);
          const transactionAdapter = drizzleAdapter(tx, config)(options);
          const user = await transactionAdapter.findOne<{ role?: string }>({
            model: data.model,
            where: data.where,
          });

          if (hasInstanceAdminRole(user?.role)) {
            const [admins] = await tx
              .select({ value: count() })
              .from(schema.userTable)
              .where(instanceAdminRoleSql(schema.userTable.role));
            if ((admins?.value ?? 0) <= 1) {
              throw new APIError("BAD_REQUEST", {
                code: "CANNOT_REMOVE_LAST_ADMIN",
                message: "The instance must have at least one administrator.",
              });
            }
          }

          return transactionAdapter.update<T>(data);
        });
      },
    };
    // TB-248: a login taken by a parallel request is 400, not 500.
    return answerTakenLoginAdapter(locked) as OtherSessionRevocationAdapter;
  };
}
