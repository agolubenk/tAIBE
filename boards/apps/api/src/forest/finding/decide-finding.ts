// One finding against the cards that already carry its fingerprint (TB-170,
// S23-4), newest first. An open card takes a comment, once per run; with no
// open card a new one is made, linked to the last closed one (a regression).
export type FindingCard = { id: string; closed: boolean };

export type FindingDecision =
  | { action: "comment"; taskId: string }
  | { action: "unchanged"; taskId: string }
  | { action: "create"; regressionOf: string | null };

export function decideFinding(
  cards: readonly FindingCard[],
  openHasRun: boolean,
): FindingDecision {
  const open = cards.find((card) => !card.closed);
  if (open) {
    return openHasRun
      ? { action: "unchanged", taskId: open.id }
      : { action: "comment", taskId: open.id };
  }
  return { action: "create", regressionOf: cards[0]?.id ?? null };
}
