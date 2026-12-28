// The categories of a permanent question (R-100…R-104, TB-45 spec «Модель»).
export const PERMANENCE = ["check", "periodic", "focus", "accepted"] as const;
export type Permanence = (typeof PERMANENCE)[number];

// TB-243: the failure codes a failed approval starts with (owner queue and
// t-boards share the list).
export { FAIL_CODES, type FailCode, failCode } from "./fail-codes.js";
