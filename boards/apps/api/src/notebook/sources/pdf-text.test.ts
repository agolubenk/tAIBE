import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("unpdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("unpdf")>();
  return {
    ...actual,
    getDocumentProxy: vi.fn(actual.getDocumentProxy),
  };
});

import { getDocumentProxy } from "unpdf";
import { chunkMarkdown } from "../chunk/chunk-markdown";
import { linkSourceText } from "./link-text";
import { extractPdfText, pdfRefusal } from "./pdf-text";

// A one-page PDF with a Helvetica text run and an optional document title.
function pdfBytes(text: string, title?: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  ];
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  if (title) objects.push(`<< /Title (${title}) >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  const info = title ? `/Info ${objects.length} 0 R ` : "";
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${info}>>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const PDF_URL = new URL("https://docs.example.com/lease.pdf");

describe("extractPdfText (TB-257)", () => {
  it("extracts the text and the document title", async () => {
    await expect(
      extractPdfText(pdfBytes("Lease expires in one hour", "Lease Policy")),
    ).resolves.toEqual({
      title: "Lease Policy",
      text: "Lease expires in one hour",
    });
  });

  it("turns a PDF link into a chunked source through the cascade", async () => {
    const page = await linkSourceText(PDF_URL, {
      mime: "application/pdf",
      bytes: pdfBytes("Lease expires in one hour", "Lease Policy"),
    });

    expect(page.title).toBe("Lease Policy");
    expect(page.body).toBe("Lease expires in one hour");
    expect(chunkMarkdown(page.text).map((chunk) => chunk.heading)).toEqual([
      "Lease Policy",
    ]);
  });

  it("refuses a damaged PDF with a clear code", async () => {
    await expect(
      extractPdfText(new TextEncoder().encode("%PDF-1.7 broken")),
    ).rejects.toEqual(
      expect.objectContaining({ status: 422, code: "LINK_PDF_INVALID" }),
    );
  });

  it("maps password and damage errors to their own codes", () => {
    expect(pdfRefusal({ name: "PasswordException" })).toMatchObject({
      status: 422,
      code: "LINK_PDF_ENCRYPTED",
    });
    expect(pdfRefusal({ name: "InvalidPDFException" })).toMatchObject({
      status: 422,
      code: "LINK_PDF_INVALID",
    });
  });

  it("stops reading a PDF that runs past the time limit", async () => {
    vi.mocked(getDocumentProxy).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    await expect(
      extractPdfText(pdfBytes("slow"), { timeoutMs: 20 }),
    ).rejects.toEqual(
      expect.objectContaining({ status: 422, code: "LINK_PDF_TIMEOUT" }),
    );
  });
});
