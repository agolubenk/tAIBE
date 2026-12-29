// Extract unique mentioned user ids from a comment/description body. Matches the
// `<kaneo-mention id="...">` tag the editor serializes @mentions to.
const TAG_START = /<kaneo-mention/gi;
const ATTRIBUTE = /([^\s=/"'>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function findTagEnd(content: string, from: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = from; i < content.length; i++) {
    const ch = content[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

export function parseMentionIds(content: string | null | undefined): string[] {
  if (!content) return [];
  const ids = new Set<string>();
  TAG_START.lastIndex = 0;
  for (
    let m = TAG_START.exec(content);
    m !== null;
    m = TAG_START.exec(content)
  ) {
    const nameEnd = m.index + m[0].length;
    const boundary = content[nameEnd];
    if (boundary === undefined || !/[\s/>]/.test(boundary)) continue;
    const tagEnd = findTagEnd(content, nameEnd);
    if (tagEnd === -1) break;
    for (const attr of content.slice(nameEnd, tagEnd).matchAll(ATTRIBUTE)) {
      if (attr[1]?.toLowerCase() !== "id") continue;
      const value = attr[2] ?? attr[3] ?? attr[4];
      if (value) ids.add(value);
      break;
    }
    TAG_START.lastIndex = tagEnd + 1;
  }
  return [...ids];
}
