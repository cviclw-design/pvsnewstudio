import ExcelJS from 'exceljs';

export interface SheetDefinition {
  name: string;
  rows: Array<Record<string, unknown>>;
  columns?: string[];
}

function unwrapCellValue(val: ExcelJS.CellValue): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val;
  if (typeof val === 'object') {
    if ('result' in val && val.result !== undefined) {
      return unwrapCellValue(val.result as ExcelJS.CellValue);
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((part) => part.text ?? '').join('');
    }
    if ('text' in val && typeof val.text === 'string') {
      return val.text;
    }
    if ('hyperlink' in val && typeof val.hyperlink === 'string') {
      return 'text' in val && typeof val.text === 'string' ? val.text : val.hyperlink;
    }
    if ('error' in val) {
      return null;
    }
  }
  return val;
}

function parseCsvLines(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const cleanText = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleanText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (cleanText[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell !== '')) {
    rows.push(row);
  }
  return rows;
}

function isZipHeader(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

function looksLikeCsv(filename: string | undefined, buffer: Buffer): boolean {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.txt')) return true;
  if (lower.endsWith('.xlsx')) return false;
  return !isZipHeader(buffer);
}

/**
 * Safely parses an uploaded .xlsx or .csv buffer into an array of row objects
 * keyed by header name (compatible with previous sheet_to_json({ defval: null })).
 */
export async function parseSpreadsheetBuffer(
  buffer: Buffer,
  filename?: string
): Promise<Array<Record<string, unknown>>> {
  if (!buffer || buffer.length === 0) return [];

  if (looksLikeCsv(filename, buffer)) {
    const text = buffer.toString('utf-8');
    const matrix = parseCsvLines(text);
    if (matrix.length < 2) return [];
    const headers = matrix[0].map((h, idx) => (h ? h.trim() : `__EMPTY_${idx}`));
    const result: Array<Record<string, unknown>> = [];
    for (let r = 1; r < matrix.length; r++) {
      const cells = matrix[r];
      const obj: Record<string, unknown> = {};
      let hasValue = false;
      for (let c = 0; c < headers.length; c++) {
        const raw = cells[c] ?? '';
        obj[headers[c]] = raw === '' ? null : raw;
        if (raw !== '') hasValue = true;
      }
      if (hasValue) result.push(obj);
    }
    return result;
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const worksheet = workbook.worksheets[0];
  if (!worksheet || worksheet.rowCount < 2) return [];

  const headerRow = worksheet.getRow(1);
  const headers: Array<{ col: number; name: string }> = [];
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const raw = unwrapCellValue(cell.value);
    const name = String(raw ?? '').trim();
    if (name) {
      headers.push({ col: colNumber, name });
    }
  });
  if (headers.length === 0) return [];

  const rows: Array<Record<string, unknown>> = [];
  for (let rowIdx = 2; rowIdx <= worksheet.rowCount; rowIdx++) {
    const wsRow = worksheet.getRow(rowIdx);
    const obj: Record<string, unknown> = {};
    let hasAnyValue = false;
    for (const h of headers) {
      const val = unwrapCellValue(wsRow.getCell(h.col).value);
      if (val !== null && val !== undefined && val !== '') {
        obj[h.name] = val;
        hasAnyValue = true;
      } else {
        obj[h.name] = null;
      }
    }
    if (hasAnyValue) rows.push(obj);
  }
  return rows;
}

/**
 * Generates a styled .xlsx workbook buffer using ExcelJS.
 */
export async function buildWorkbookBuffer(sheets: SheetDefinition[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PVC Calculation Studio';
  workbook.created = new Date();

  for (const def of sheets) {
    const safeName = def.name.replace(/[*?:\\/[\]]/g, '_').slice(0, 31) || 'Sheet1';
    const ws = workbook.addWorksheet(safeName, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    const cols =
      def.columns && def.columns.length > 0
        ? def.columns
        : Array.from(
            def.rows.reduce((set, row) => {
              for (const k of Object.keys(row)) set.add(k);
              return set;
            }, new Set<string>())
          );

    if (cols.length === 0) continue;

    ws.columns = cols.map((key) => {
      const maxValLen = def.rows.reduce((max, r) => {
        const s = r[key] === null || r[key] === undefined ? '' : String(r[key]);
        return Math.max(max, Math.min(48, s.length));
      }, key.length);
      return {
        header: key,
        key,
        width: Math.max(12, Math.min(42, maxValLen + 4)),
      };
    });

    const headerRow = ws.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F172A' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
    headerRow.height = 22;

    for (const row of def.rows) {
      const record: Record<string, unknown> = {};
      for (const col of cols) {
        const v = row[col];
        record[col] = v === undefined ? '' : v;
      }
      ws.addRow(record);
    }
  }

  const out = await workbook.xlsx.writeBuffer();
  return Buffer.isBuffer(out) ? out : Buffer.from(out as ArrayBuffer);
}
