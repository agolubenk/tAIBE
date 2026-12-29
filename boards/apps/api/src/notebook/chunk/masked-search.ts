import { redact } from "@kaneo/redact";
import { maskChunkEdges } from "./mask-chunk-edges";

// TB-206: the marker is a space in the text a keyword search reads
// (backend lens #388 B1), so its words never match as a word of the text.
const MARKER = /\[REDACTED:[a-z0-9_]+\]/g;

// The text that a token caller reads of one chunk, for its keyword search:
// heading and body masked apart (Claude lens #388 B1), the body with its
// neighbours (TB-203). Null when the chunk has no secret.
export function maskedSearchText(
  heading: string,
  text: string,
  before = "",
  after = "",
): string | null {
  const edges = maskChunkEdges(text, before, after);
  const masked = redact(heading);
  if (!edges.hidden && !masked.hits.length) return null;
  return `${masked.text} ${edges.text}`.replace(MARKER, " ");
}

// The same for every chunk of one source, in ordinal order: a neighbour is
// the chunk before or after it in the same section (textNear).
export function maskedSearchTexts(
  chunks: { heading: string; text: string }[],
): (string | null)[] {
  return chunks.map((chunk, index) => {
    const previous = chunks[index - 1];
    const next = chunks[index + 1];
    return maskedSearchText(
      chunk.heading,
      chunk.text,
      previous?.heading === chunk.heading ? previous.text : "",
      next?.heading === chunk.heading ? next.text : "",
    );
  });
}
