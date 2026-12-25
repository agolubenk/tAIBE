// R-023 S43-1 (TB-43): which actor a rollback names.

export type ActorKind = "agent" | "key" | "bearer";

// One key or one agent: `base` is the actor id without the session label.
export type ActorRef = {
  kind: ActorKind;
  id: string;
  base: string;
  label?: string;
};

// The actor ids forest/actor.ts writes: agent:<userId>, key:<apiKeyId>[:label],
// bearer:<userId>[:label]. A label never changes whose credential it is, so
// any form names the whole key (spec rule 1, acceptance 6).
const ACTOR_ID = /^(agent|key|bearer):([^:\s]+)(:.+)?$/;

export function parseActor(actor: string): ActorRef | null {
  const match = ACTOR_ID.exec(actor);
  if (!match) return null;
  const [, kind, id, suffix] = match;
  if (!kind || !id) return null;
  // An agent user is one session already; its id has no label.
  if (kind === "agent" && suffix) return null;
  const label = suffix?.slice(1);
  const base = `${kind}:${id}`;
  return label
    ? { kind: kind as ActorKind, id, base, label }
    : { kind: kind as ActorKind, id, base };
}
