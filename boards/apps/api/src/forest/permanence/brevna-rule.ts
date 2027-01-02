// R-8: «Брёвна» (closed) take a card only from done and are terminal. One
// rule for a request (closed-column-guard) and an incoming sync
// (statusFromSync), so the two cannot drift apart.
export type BrevnaRefusal = "closed-needs-done" | "closed-terminal";

export function brevnaRefusal(from: string, to: string): BrevnaRefusal | null {
  if (from === to) return null;
  if (from === "closed") return "closed-terminal";
  if (to === "closed" && from !== "done") return "closed-needs-done";
  return null;
}

export function isBrevnaTransitionAllowed(from: string, to: string) {
  return brevnaRefusal(from, to) === null;
}
