// Excel / CSV files built in memory from demo data (no file system, no network). Cells that could be read as spreadsheet formulas are defused, as in the real exports.
import ExcelJS from "exceljs";
import type { Response } from "express";

const safe = (v: unknown): unknown => (typeof v === "string" ? (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v) : v);

export async function xlsxBuffer(sheetName: string, headers: string[], rows: unknown[][], summary?: [string, unknown][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Demo CRM (sample data)";
  const sheet = wb.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.addRow(headers).font = { bold: true };
  sheet.columns = headers.map((h) => ({ width: Math.max(14, h.length + 4) }));
  for (const r of rows) sheet.addRow(r.map(safe));
  const info = wb.addWorksheet("Summary");
  info.addRow(["Item", "Value"]).font = { bold: true };
  info.addRow(["Source", "Demo data - fictional records, nothing from a real account"]);
  info.addRow(["Rows", rows.length]);
  for (const [k, v] of summary ?? []) info.addRow([k, safe(v)]);
  info.columns = [{ width: 28 }, { width: 60 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function sendXlsx(res: Response, buffer: Buffer, filename: string, rows: number): void {
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("X-Export-Rows", String(rows));
  res.setHeader("X-Export-Truncated", "false");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Export-Rows, X-Export-Truncated");
  res.status(200).send(buffer);
}

export function sendCsv(res: Response, filename: string, headers: string[], rows: unknown[][]): void {
  const cell = (v: unknown) => `"${String(safe(v) ?? "").replace(/"/g, '""')}"`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  res.status(200).send([headers, ...rows].map((r) => r.map(cell).join(",")).join("\n"));
}
