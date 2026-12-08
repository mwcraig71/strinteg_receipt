// The submission package: Excel workbook + one combined PDF + each receipt as its own file, in a ZIP.
import ExcelJS from "exceljs";
import { zipSync } from "fflate";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import * as lists from "./lists.ts";
import type { Row } from "./lists.ts";

export interface Meta { from: string; to: string; total: number; submittedAt?: string }
export interface Who { name?: string | null; email?: string | null; id: string }
/** A receipt's file for the package: a JPEG (scans), a PDF (emailed PDFs) or text (emailed e-receipts). */
export type PackFile = { kind: "jpg" | "pdf" | "txt"; data: Bytes };

const xlDate = (d: string | null) => (/^\d{4}-\d{2}-\d{2}$/.test(d || "") ? new Date(d + "T00:00:00Z") : d || "");
export const slug = (s: unknown) => String(s || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "receipt";
export const fileBase = (r: Row, i: number) => `${String(i + 1).padStart(2, "0")}_${r.receipt_date || "nodate"}_${slug(r.result?.vendor)}_${(r.total ?? 0).toFixed(2)}`;
const cardOf = (R: Row) => (R.payment_method || "") + (R.card_last4 ? " …" + R.card_last4 : "");

export async function workbook(user: Who, receipts: Row[], files: PackFile[], meta: Meta): Promise<Bytes> {
  const wb = new ExcelJS.Workbook(); wb.creator = "Strinteg Receipt Sorter"; wb.created = new Date();
  const head = (ws: ExcelJS.Worksheet) => { const r = ws.getRow(1); r.font = { bold: true, color: { argb: "FFFFFFFF" } }; r.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF003388" } }; ws.views = [{ state: "frozen", ySplit: 1 }]; ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } }; };
  const money = "$#,##0.00;[Red]-$#,##0.00";

  const lines = wb.addWorksheet("Expense lines");
  lines.columns = [
    { header: "Receipt #", key: "n", width: 9 }, { header: "Date", key: "date", width: 11, style: { numFmt: "yyyy-mm-dd" } }, { header: "Vendor", key: "vendor", width: 28 },
    { header: "Vendor status", key: "vstat", width: 12 }, { header: "Expense type", key: "cat", width: 34 }, { header: "Project #", key: "proj", width: 11 },
    { header: "Description", key: "desc", width: 40 }, { header: "Amount", key: "amt", width: 12, style: { numFmt: money } },
    { header: "Card", key: "card", width: 14 }, { header: "Receipt file", key: "file", width: 38 }, { header: "Check before filing", key: "flags", width: 50 }];
  const bycat = wb.addWorksheet("By expense type");
  bycat.columns = [{ header: "Expense type", key: "cat", width: 36 }, { header: "Project #", key: "proj", width: 12 }, { header: "Receipts", key: "cnt", width: 10 }, { header: "Amount", key: "amt", width: 14, style: { numFmt: money } }];
  const recs = wb.addWorksheet("Receipts");
  recs.columns = [{ header: "Receipt #", key: "n", width: 9 }, { header: "Date", key: "date", width: 11, style: { numFmt: "yyyy-mm-dd" } }, { header: "Vendor", key: "vendor", width: 28 }, { header: "Printed merchant", key: "merchant", width: 30 },
    { header: "Purpose", key: "purpose", width: 26 }, { header: "Total", key: "total", width: 12, style: { numFmt: money } }, { header: "Came in by", key: "src", width: 10 }, { header: "Receipt file", key: "file", width: 38 }];

  const agg = new Map<string, { cat: string; proj: string; amt: number; ids: Set<string> }>();
  receipts.forEach((r, i) => {
    const R = r.result; const vh = lists.findVendor(R.vendor); const file = fileBase(r, i) + "." + files[i]!.kind;
    const flags = lists.checks(r).filter((c) => c[0] !== "info").map((c) => c[1]).join(" | ");
    for (const l of lists.allocate(R)) {
      const proj = lists.isDirect(l.category) ? r.project : "";
      const extra = lists.r2(l.alloc - (l.amount || 0));
      lines.addRow({ n: i + 1, date: xlDate(R.date), vendor: vh ? vh.name : R.vendor, vstat: vh ? "Existing" : "New", cat: l.category, proj, desc: l.description + (extra ? ` (incl. ${lists.money(extra)} tax/fees)` : ""), amt: l.alloc, card: cardOf(R), file, flags });
      const k = l.category + "\u0000" + proj; const a = agg.get(k) || { cat: l.category, proj, amt: 0, ids: new Set<string>() };
      a.amt = lists.r2(a.amt + l.alloc); a.ids.add(r.id); agg.set(k, a);
    }
    recs.addRow({ n: i + 1, date: xlDate(R.date), vendor: vh ? vh.name : R.vendor, merchant: R.merchant, purpose: lists.purpose(r.purpose)[1], total: R.total, src: r.source === "email" ? "Email" : "Upload", file });
  });
  [...agg.values()].sort((a, b) => a.cat.localeCompare(b.cat)).forEach((a) => bycat.addRow({ cat: a.cat, proj: a.proj, cnt: a.ids.size, amt: a.amt }));
  const tot = (ws: ExcelJS.Worksheet, col: string, label: string, labelCol: string) => { const n = ws.rowCount; const row = ws.addRow({}); row.getCell(labelCol).value = label; row.getCell(col).value = { formula: `SUM(${ws.getColumn(col).letter}2:${ws.getColumn(col).letter}${n})` } as ExcelJS.CellFormulaValue; row.font = { bold: true }; };
  tot(lines, "amt", "Total", "desc"); tot(bycat, "amt", "Total", "cat"); tot(recs, "total", "Total", "purpose");
  [lines, bycat, recs].forEach(head);
  const info = wb.addWorksheet("About");
  info.columns = [{ width: 22 }, { width: 60 }];
  ([["Employee", user.name || user.email || user.id], ["Email", user.email || ""], ["Period", `${meta.from} to ${meta.to}`], ["Submitted", meta.submittedAt || "Not submitted (preview)"], ["Receipts", receipts.length], ["Total", lists.money(meta.total)]] as [string, string | number][])
    .forEach((r) => info.addRow(r));
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

export async function combinedPdf(receipts: Row[], files: PackFile[]): Promise<Bytes> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica); const mono = await pdf.embedFont(StandardFonts.Courier);
  const W = 612; const H = 792; const M = 36;
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i]!; const R = r.result; const f = files[i]!;
    let page = pdf.addPage([W, H]);
    page.drawText(`Receipt ${i + 1}  ·  ${R.date || "no date"}  ·  ${R.vendor || ""}  ·  ${lists.money(R.total)}`.replace(/[^\x20-\x7E·…]/g, ""), { x: M, y: H - M, size: 10, font, color: rgb(0.1, 0.1, 0.1) });
    page.drawLine({ start: { x: M, y: H - M - 6 }, end: { x: W - M, y: H - M - 6 }, thickness: 1.5, color: rgb(0.81, 0.22, 0.06) });
    const maxW = W - 2 * M; const maxH = H - 2 * M - 20;
    if (f.kind === "jpg") {
      const img = await pdf.embedJpg(f.data);
      const s = Math.min(maxW / img.width, maxH / img.height, 1.2);
      page.drawImage(img, { x: M + (maxW - img.width * s) / 2, y: H - M - 16 - img.height * s, width: img.width * s, height: img.height * s });
    } else if (f.kind === "pdf") {
      // Each page of an emailed PDF, scaled onto its own page under the header line.
      const src = await PDFDocument.load(f.data, { ignoreEncryption: true });
      const pages = await pdf.embedPages(src.getPages());
      pages.forEach((p, k) => {
        if (k) page = pdf.addPage([W, H]);
        const s = Math.min(maxW / p.width, maxH / p.height, 1.2);
        page.drawPage(p, { x: M + (maxW - p.width * s) / 2, y: H - M - 16 - p.height * s, width: p.width * s, height: p.height * s });
      });
    } else {
      const text = new TextDecoder().decode(f.data).replace(/[^\x09\x0A\x0D\x20-\x7E]/g, "");
      let y = H - M - 26;
      for (const raw of text.split(/\r?\n/)) {
        for (const line of raw.match(/.{1,95}/g) || [""]) {
          if (y < M) { page = pdf.addPage([W, H]); y = H - M; }
          page.drawText(line, { x: M, y, size: 8, font: mono }); y -= 10;
        }
      }
    }
  }
  return pdf.save();
}

/** The ZIP: workbook, combined PDF and receipts/ folder. */
export async function buildPackage(user: Who, receipts: Row[], files: PackFile[], meta: Meta): Promise<{ name: string; data: Bytes }> {
  const who = slug(user.name || (user.email || "").split("@")[0] || "employee");
  const base = `Receipts_${who}_${meta.from}_to_${meta.to}`;
  const [xlsx, pdf] = await Promise.all([workbook(user, receipts, files, meta), combinedPdf(receipts, files)]);
  const entries: Record<string, Bytes | [Bytes, { level: 0 }]> = {
    [`${base}.xlsx`]: [xlsx, { level: 0 }],
    [`${base}_all-receipts.pdf`]: pdf,
  };
  receipts.forEach((r, i) => { const f = files[i]!; entries[`receipts/${fileBase(r, i)}.${f.kind}`] = f.kind === "jpg" ? [f.data, { level: 0 }] : f.data; });
  return { name: `${base}.zip`, data: zipSync(entries, { level: 6 }) };
}
