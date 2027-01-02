import { HTTPException } from "hono/http-exception";

// Brevna guards (spec R-007, D-011): the closed column is a timber yard —
// a card enters it only from done, and never leaves it.
export function assertClosedColumnChange(from: string, to: string) {
  if (to === "closed" && from !== "closed") {
    if (from !== "done") {
      throw new HTTPException(409, {
        message: "Брёвна принимают только из Done",
      });
    }
  }
  if (from === "closed" && to !== "closed") {
    throw new HTTPException(409, {
      message: "Карточка в Брёвнах — терминальный статус",
    });
  }
}
