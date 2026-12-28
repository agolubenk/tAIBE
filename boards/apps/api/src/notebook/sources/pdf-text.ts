import { extractText, getDocumentProxy, getMeta } from "unpdf";
import { ApiError } from "../../errors/api-error";
import { linkRefusal } from "./link-fetch";

// TB-257: one link holds the process while its PDF is read, so the time and
// the page count are capped as well as the bytes in link-fetch.ts. The text
// of 500 pages reaches SOURCE_TEXT_MAX long before the last page.
export const PDF_EXTRACT_TIMEOUT_MS = 10_000;
export const PDF_MAX_PAGES = 500;

export type ExtractedPdf = { title: string; text: string };

function isPasswordError(error: unknown) {
  const { name, message } = (error ?? {}) as {
    name?: unknown;
    message?: unknown;
  };
  return (
    name === "PasswordException" || /password/i.test(String(message ?? ""))
  );
}

// unpdf bundles PDF.js (Apache-2.0): a broken file and an encrypted one are
// the reader's refusals (422), not a server error.
export function pdfRefusal(error: unknown) {
  if (error instanceof ApiError) return error;
  if (isPasswordError(error)) {
    return linkRefusal(
      422,
      "LINK_PDF_ENCRYPTED",
      "This PDF is password-protected. Remove the password and add it again.",
    );
  }
  return linkRefusal(
    422,
    "LINK_PDF_INVALID",
    "The PDF is damaged and its text could not be read.",
  );
}

const timedOut = () =>
  linkRefusal(422, "LINK_PDF_TIMEOUT", "The PDF took too long to read.");

// PDFDocumentProxy frees its worker on destroy(); the bundled type does not
// declare it, so the call is optional.
function release(doc: unknown) {
  const destroy = (doc as { destroy?: () => unknown } | undefined)?.destroy;
  if (typeof destroy !== "function") return;
  void Promise.resolve(destroy.call(doc)).catch(() => {});
}

export async function extractPdfText(
  bytes: Uint8Array,
  { timeoutMs = PDF_EXTRACT_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<ExtractedPdf> {
  let doc: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      release(doc);
      reject(timedOut());
    }, timeoutMs);
  });

  const work = (async () => {
    const document = await getDocumentProxy(bytes);
    doc = document;
    const meta = await getMeta(document);
    const pages = Array.from(
      { length: Math.min(document.numPages, PDF_MAX_PAGES) },
      (_, index) => index + 1,
    );
    const { text } = await extractText(document, {
      mergePages: false,
      pages,
    });
    const title =
      typeof meta.info.Title === "string" ? meta.info.Title.trim() : "";
    return { title, text: text.join("\n\n") };
  })();
  // A timeout may win the race; the loser's rejection is still handled.
  work.catch(() => {});

  try {
    return await Promise.race([deadline, work]);
  } catch (error) {
    throw pdfRefusal(error);
  } finally {
    clearTimeout(timer);
    release(doc);
  }
}
