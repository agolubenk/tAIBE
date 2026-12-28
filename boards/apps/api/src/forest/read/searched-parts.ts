import { HISTORY_CONTENT_CHARS } from "../fell/build-log";
import { upToLastSpace } from "./uncut-text";

// A log's searchText glues its fields with "\n" and is cut at
// SEARCH_TEXT_CHARS; a caller with a token reads each field masked on its
// own (TB-143). Masked glued, a title that ends with a label
// ("Authorization: Bearer") took the first word of the description as its
// value, and the secret after the description's own label stayed open, so a
// right guess found the log and a wrong one did not (Claude #388 B1). So a
// match counts in each field on its own, and only in the part of it that
// searchText holds, where SQL found the query: else a word read past the cut
// would tell whether a secret before the cut holds it.
//
// Each part is a field, or the start of the field that the cut ends, and is
// found in searchText. A field sits at the place the previous one ends
// (TB-208 N1): only a history comment kept at HISTORY_CONTENT_CHARS may go
// on in searchText past its cut text, so only after such a comment is the
// next field looked up further on. A field that is not found ends the
// parts: a match after it does not count.
export type SearchedField = { text: string; tail?: boolean };

export function searchedParts(
  searchText: string,
  fields: SearchedField[],
): string[] {
  const parts: string[] = [];
  let at = 0;
  let open = false;
  for (const field of fields) {
    const found = open
      ? searchText.indexOf(field.text, at)
      : searchText.startsWith(field.text, at)
        ? at
        : -1;
    if (found >= 0) {
      parts.push(field.text);
      at = field.tail
        ? found + HISTORY_CONTENT_CHARS + 1
        : found + field.text.length + 1;
      open = field.tail === true;
      continue;
    }
    const rest = searchText.slice(at);
    // The field that the cut ends: up to its last whitespace (uncut-text.ts).
    if (rest && field.text.startsWith(rest)) parts.push(upToLastSpace(rest));
    break;
  }
  return parts;
}
