// A queue item is text the owner says «да» to, and parts of it are written by
// agents: card titles, names, reasons. The page and the bot split the body by
// line breaks, so a break inside such a part would forge a line of the item,
// for example «Действие: …» (Control #601, TB-320).

const CONTROLS = /[\p{Cc}\u2028\u2029]/gu;
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** One line of an item, whatever breaks its parts carry. */
export const oneLine = (text: string) => text.replace(CONTROLS, " ");

/**
 * Agent text of several lines as a quote: each line starts with «>», so no
 * line reads as the server's own and an empty one does not end the paragraph.
 */
export function quoted(text: string): string {
  return text
    .split(LINE_BREAK)
    .map((line) => `> ${oneLine(line)}`.trimEnd())
    .join("\n");
}
