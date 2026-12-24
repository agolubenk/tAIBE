import type { QueueDoc, QueueEvent } from "./queue-client";

export type PrioritiesCheck =
  | { ok: true; version: number }
  | { ok: false; reason: string };

// TB-314: a queue item is the owner's «да» for set_priority only when the
// item was written by the owner's own console session (actor «console:…»),
// carries intent «priorities», is not archived, and belongs to the workspace's
// product. The source field is not an authorization: an agent must not be
// able to forge one by putting the same words into an item.
export function ownerPrioritiesItem(
  item: QueueDoc | null,
  events: readonly QueueEvent[],
  product: string | null,
): PrioritiesCheck {
  if (!item) return { ok: false, reason: "queue item not found" };
  if (item.data.archived === true) {
    return { ok: false, reason: "queue item is archived" };
  }
  if (item.data.intent !== "priorities") {
    return { ok: false, reason: "queue item is not a priorities request" };
  }
  if (!product) {
    return { ok: false, reason: "workspace has no queue product" };
  }
  if (events.length === 0) {
    return { ok: false, reason: "queue item has no write history" };
  }
  const newest = events[0];
  if (newest?.after?.intent !== "priorities") {
    return {
      ok: false,
      reason:
        "the current item snapshot was not written with intent priorities",
    };
  }
  const foreign = events.find((event) => !event.actor.startsWith("console:"));
  if (foreign) {
    return {
      ok: false,
      reason: `queue item was written by ${foreign.actor}, not the owner's console session`,
    };
  }
  return { ok: true, version: item.version };
}
