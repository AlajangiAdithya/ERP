// Printable registers: "Material in Store" (stock statement) and the Material
// Inward (MIR) register. Each builder returns one report shape -
//   { title, dateLine, columns, rows, signatures, fileBase }
// - which is served two ways from the same data:
//   • JSON → the client draws the locked PDF (date on top, "Page X of Y" at the
//     bottom of every page, signature block after the last row);
//   • .xlsx → printableWorkbook() below, laid out like the paper register Stores
//     keeps (company line, title, bordered grid, same footer + signatures).
//
// columns: [{ key, header, type: 'text' | 'qty' | 'date', width (Excel chars), flex (PDF) }]

const ExcelJS = require('exceljs');

const COMPANY = "Ramesh's Aerospace Products & Services Pvt.Ltd";
const REPORT_ROW_CAP = 5000;
const DASH = '-';
const TZ = 'Asia/Kolkata';

const fmtDay = (d) => (d ? new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' })
  .format(d instanceof Date ? d : new Date(d)).replace(/\//g, '-') : '');

const SIGNATURES = ['Prepared By (Stores)', 'Checked By', 'Approved By'];

// ─────────────────────────── Material in Store ───────────────────────────

const STORE_COLUMNS = [
  { key: 'sl', header: 'SL NO', type: 'qty', width: 6, flex: 0.45 },
  { key: 'code', header: 'MAT. CODE', type: 'text', width: 10, flex: 0.7 },
  { key: 'item', header: 'ITEM DESCRIPTION', type: 'text', width: 46, flex: 3 },
  { key: 'qty', header: 'QTY', type: 'qty', width: 9, flex: 0.6 },
  { key: 'uom', header: 'UOM', type: 'text', width: 8, flex: 0.55 },
  { key: 'mirNo', header: 'MIR.NO', type: 'text', width: 9, flex: 0.65 },
  { key: 'mirDate', header: 'MIR.DATE', type: 'date', width: 11, flex: 0.8 },
  { key: 'prNo', header: 'PR.NO', type: 'text', width: 16, flex: 1.1 },
  { key: 'poNo', header: 'PO.NO', type: 'text', width: 16, flex: 1.1 },
  { key: 'batchNo', header: 'BATCH NO', type: 'text', width: 14, flex: 0.95 },
  { key: 'testReport', header: 'TEST REPORT YES/NO', type: 'text', width: 10, flex: 0.7 },
  { key: 'dom', header: 'DOM', type: 'date', width: 11, flex: 0.75 },
  { key: 'doe', header: 'DOE', type: 'date', width: 11, flex: 0.75 },
  { key: 'unit', header: 'REFERRED UNIT', type: 'text', width: 16, flex: 1 },
  { key: 'remarks', header: 'REMARKS', type: 'text', width: 26, flex: 1.4 },
];

const STOCK_SCOPES = {
  in: { label: 'MATERIAL IN STORE', where: { currentStock: { gt: 0 } } },
  out: { label: 'MATERIAL OUT OF STOCK', where: { currentStock: { lte: 0 } } },
  all: { label: 'MATERIAL IN STORE - ALL ITEMS (IN STOCK & OUT OF STOCK)', where: {} },
};

const hasTestReport = (mir) => {
  const docs = Array.isArray(mir?.documents) ? mir.documents : [];
  return docs.length > 0 || !!mir?.qcReport;
};

// baseWhere: the Stock Details list filter (search / category) - the report
// holds exactly what that screen lists, plus the stock scope.
async function buildStoreStatement(prisma, { scope = 'in', baseWhere = {} } = {}) {
  const s = STOCK_SCOPES[scope] ? scope : 'in';
  const products = await prisma.product.findMany({
    where: { ...baseWhere, ...STOCK_SCOPES[s].where },
    orderBy: [{ name: 'asc' }],
    take: REPORT_ROW_CAP,
    select: {
      id: true, name: true, materialCode: true, sku: true, unit: true, currentStock: true,
      batches: {
        where: { remaining: { gt: 0 } },
        orderBy: { receivedDate: 'asc' },
        select: {
          id: true, batchNo: true, remaining: true, referenceType: true, referenceId: true, notes: true,
          dateOfManufacturing: true, dateOfExpiry: true, assignedDept: true, receivedDate: true,
          assignedToUnit: { select: { name: true, code: true } },
        },
      },
    },
  });

  const mirIds = new Set();
  products.forEach((p) => p.batches.forEach((b) => {
    if (b.referenceType === 'MaterialInwardRegister' && b.referenceId) mirIds.add(b.referenceId);
  }));
  const mirs = mirIds.size ? await prisma.materialInwardRegister.findMany({
    where: { id: { in: [...mirIds] } },
    select: {
      id: true, mirNo: true, inwardDate: true, prNumbers: true, purchaseOrderId: true, manualPoNumber: true,
      manufacturingDate: true, dateOfExpiry: true, documents: true, qcReport: true, issuedToLabel: true, purpose: true,
    },
  }) : [];
  const mirById = new Map(mirs.map((m) => [m.id, m]));
  const poIds = [...new Set(mirs.map((m) => m.purchaseOrderId).filter(Boolean))];
  const pos = poIds.length ? await prisma.purchaseOrder.findMany({ where: { id: { in: poIds } }, select: { id: true, orderNumber: true } }) : [];
  const poNo = new Map(pos.map((p) => [p.id, p.orderNumber]));

  const rows = [];
  const push = (r) => rows.push({ sl: rows.length + 1, ...r });
  for (const p of products) {
    const code = p.materialCode || p.sku || DASH;
    const stock = Number(p.currentStock) || 0;
    if (stock <= 0) {
      push({ code, item: p.name, qty: 0, uom: p.unit, mirNo: DASH, mirDate: null, prNo: DASH, poNo: DASH, batchNo: DASH, testReport: DASH, dom: null, doe: null, unit: DASH, remarks: 'Out of stock' });
      continue;
    }
    let batched = 0;
    for (const b of p.batches) {
      batched += b.remaining;
      const mir = b.referenceType === 'MaterialInwardRegister' ? mirById.get(b.referenceId) : null;
      push({
        code,
        item: p.name,
        qty: b.remaining,
        uom: p.unit,
        mirNo: mir?.mirNo || DASH,
        mirDate: mir?.inwardDate || null,
        prNo: mir?.prNumbers || DASH,
        poNo: (mir?.purchaseOrderId && poNo.get(mir.purchaseOrderId)) || mir?.manualPoNumber || DASH,
        batchNo: b.batchNo || DASH,
        testReport: mir ? (hasTestReport(mir) ? 'YES' : 'NO') : DASH,
        dom: b.dateOfManufacturing || mir?.manufacturingDate || null,
        doe: b.dateOfExpiry || mir?.dateOfExpiry || null,
        unit: b.assignedToUnit?.name || b.assignedDept || mir?.issuedToLabel || 'STORE',
        remarks: mir ? (mir.purpose || '') : (b.notes || ''),
      });
    }
    // Stock with no batch behind it (opening balance, corrections).
    const loose = Math.round((stock - batched) * 10000) / 10000;
    if (loose > 0) {
      push({ code, item: p.name, qty: loose, uom: p.unit, mirNo: DASH, mirDate: null, prNo: DASH, poNo: DASH, batchNo: DASH, testReport: DASH, dom: null, doe: null, unit: 'STORE', remarks: 'Stock without inward record' });
    }
  }

  const today = new Date();
  return {
    title: `${STOCK_SCOPES[s].label} AS ON ${fmtDay(today)}`,
    dateLine: `Date: ${fmtDay(today)}`,
    columns: STORE_COLUMNS,
    rows,
    signatures: SIGNATURES,
    fileBase: `${s === 'in' ? 'Material-In-Store' : s === 'out' ? 'Material-Out-Of-Stock' : 'Material-All-Items'}-${fmtDay(today)}`,
    truncated: products.length >= REPORT_ROW_CAP,
  };
}

// ─────────────────────────── MIR register ───────────────────────────

const MIR_COLUMNS = [
  { key: 'sl', header: 'SL NO', type: 'qty', width: 6, flex: 0.45 },
  { key: 'mirNo', header: 'MIR.NO', type: 'text', width: 9, flex: 0.65 },
  { key: 'mirDate', header: 'MIR.DATE', type: 'date', width: 11, flex: 0.8 },
  { key: 'supplier', header: 'SUPPLIER', type: 'text', width: 24, flex: 1.5 },
  { key: 'doc', header: 'INVOICE / DC NO.', type: 'text', width: 16, flex: 1 },
  { key: 'prNo', header: 'PR.NO', type: 'text', width: 16, flex: 1.05 },
  { key: 'poNo', header: 'PO.NO', type: 'text', width: 16, flex: 1.05 },
  { key: 'item', header: 'ITEM DESCRIPTION', type: 'text', width: 38, flex: 2.4 },
  { key: 'qty', header: 'QTY RECD', type: 'qty', width: 9, flex: 0.6 },
  { key: 'accepted', header: 'QTY ACCEPTED', type: 'qty', width: 9, flex: 0.65 },
  { key: 'uom', header: 'UOM', type: 'text', width: 8, flex: 0.5 },
  { key: 'batchNo', header: 'BATCH NO', type: 'text', width: 14, flex: 0.9 },
  { key: 'qc', header: 'QC', type: 'text', width: 12, flex: 0.75 },
  { key: 'unit', header: 'ISSUED TO', type: 'text', width: 16, flex: 0.95 },
  { key: 'status', header: 'STATUS', type: 'text', width: 14, flex: 0.85 },
];

const pretty = (v) => (v ? String(v).replace(/_/g, ' ') : DASH);

// MIR numbers can carry a back-dating suffix ("10A") - sort numerically first.
const mirKey = (m) => {
  const match = /^(\d+)(.*)$/.exec(String(m || ''));
  return match ? [Number(match[1]), match[2]] : [Number.MAX_SAFE_INTEGER, String(m || '')];
};

async function buildMirRegister(prisma, { fromDate, toDate, applyDateFilter } = {}) {
  const where = {};
  applyDateFilter(where, { fromDate, toDate }, 'inwardDate');
  const list = await prisma.materialInwardRegister.findMany({
    where,
    orderBy: [{ inwardDate: 'asc' }, { createdAt: 'asc' }],
    take: REPORT_ROW_CAP,
    select: {
      mirNo: true, inwardDate: true, supplierName: true, docType: true, docNumber: true, prNumbers: true,
      purchaseOrderId: true, manualPoNumber: true, itemDescription: true, qtyReceived: true, qtyAccepted: true,
      uom: true, batchNo: true, qcResult: true, qcWaived: true, issuedToLabel: true, status: true,
    },
  });
  list.sort((a, b) => {
    const [na, sa] = mirKey(a.mirNo);
    const [nb, sb] = mirKey(b.mirNo);
    return na - nb || sa.localeCompare(sb);
  });
  const poIds = [...new Set(list.map((r) => r.purchaseOrderId).filter(Boolean))];
  const pos = poIds.length ? await prisma.purchaseOrder.findMany({ where: { id: { in: poIds } }, select: { id: true, orderNumber: true } }) : [];
  const poNo = new Map(pos.map((p) => [p.id, p.orderNumber]));

  const rows = list.map((r, i) => ({
    sl: i + 1,
    mirNo: r.mirNo,
    mirDate: r.inwardDate,
    supplier: r.supplierName || DASH,
    doc: r.docNumber ? `${pretty(r.docType)}: ${r.docNumber}` : pretty(r.docType),
    prNo: r.prNumbers || DASH,
    poNo: (r.purchaseOrderId && poNo.get(r.purchaseOrderId)) || r.manualPoNumber || DASH,
    item: r.itemDescription || DASH,
    qty: r.qtyReceived ?? null,
    accepted: r.qtyAccepted ?? null,
    uom: r.uom || DASH,
    batchNo: r.batchNo || DASH,
    qc: r.qcWaived ? 'NOT REQUIRED' : pretty(r.qcResult),
    unit: r.issuedToLabel || DASH,
    status: pretty(r.status),
  }));

  const period = fromDate || toDate
    ? `${fromDate ? fmtDay(fromDate) : 'Start'} to ${toDate ? fmtDay(toDate) : fmtDay(new Date())}`
    : 'All dates';
  return {
    title: `MATERIAL INWARD REGISTER (${period})`,
    dateLine: `Date: ${fmtDay(new Date())}`,
    columns: MIR_COLUMNS,
    rows,
    signatures: SIGNATURES,
    fileBase: `MIR-Register-${fromDate || 'start'}-to-${toDate || fmtDay(new Date())}`,
    truncated: list.length >= REPORT_ROW_CAP,
  };
}

// ─────────────────────────── Excel (print-ready) ───────────────────────────

const thin = { style: 'thin', color: { argb: 'FF000000' } };
const box = { top: thin, left: thin, bottom: thin, right: thin };

function printableWorkbook(report) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RAPS ERP';
  wb.created = new Date();
  const ws = wb.addWorksheet('Register', {
    pageSetup: {
      paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
    },
    headerFooter: {
      oddHeader: `&R&8${report.dateLine}`,
      oddFooter: '&C&8Page &P of &N',
    },
  });
  const cols = report.columns;
  const n = cols.length;
  ws.columns = cols.map((c) => ({ key: c.key, width: c.width }));

  ws.mergeCells(1, 1, 1, n);
  Object.assign(ws.getCell(1, 1), { value: COMPANY });
  ws.getCell(1, 1).font = { name: 'Bookman Old Style', size: 12, bold: true, italic: true, underline: true };
  ws.getCell(1, 1).alignment = { horizontal: 'center' };

  ws.mergeCells(2, 1, 2, n - 3);
  ws.getCell(2, 1).value = report.title;
  ws.getCell(2, 1).font = { bold: true, size: 11 };
  ws.getCell(2, 1).alignment = { horizontal: 'center' };
  ws.mergeCells(2, n - 2, 2, n);
  ws.getCell(2, n - 2).value = report.dateLine;
  ws.getCell(2, n - 2).font = { bold: true, size: 10 };
  ws.getCell(2, n - 2).alignment = { horizontal: 'right' };

  const head = ws.getRow(3);
  cols.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.header;
    cell.font = { bold: true, size: 9 };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = box;
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8ECF1' } };
  });
  head.height = 30;
  ws.pageSetup.printTitlesRow = '3:3';
  ws.views = [{ state: 'frozen', ySplit: 3 }];

  report.rows.forEach((r) => {
    const row = ws.addRow(cols.map((c) => {
      const v = r[c.key];
      if (c.type === 'date') return v ? new Date(v) : DASH;
      if (c.type === 'qty') return v === null || v === undefined || v === '' ? DASH : Number(v);
      return v === null || v === undefined || v === '' ? DASH : String(v);
    }));
    row.eachCell({ includeEmpty: true }, (cell, i) => {
      const c = cols[i - 1];
      cell.border = box;
      cell.font = { size: 9 };
      cell.alignment = { vertical: 'top', wrapText: c.type === 'text', horizontal: c.type === 'text' ? 'left' : 'center' };
      if (c.type === 'date' && cell.value instanceof Date) cell.numFmt = 'dd-mm-yyyy';
      if (c.type === 'qty' && typeof cell.value === 'number') cell.numFmt = '#,##0.###';
    });
  });

  // Signature block after the last row.
  ws.addRow([]);
  ws.addRow([]);
  ws.addRow([]);
  const sigRow = ws.rowCount + 1;
  const span = Math.floor(n / report.signatures.length);
  report.signatures.forEach((label, i) => {
    const start = i * span + 1;
    const end = i === report.signatures.length - 1 ? n : start + span - 1;
    ws.mergeCells(sigRow, start, sigRow, end);
    const line = ws.getCell(sigRow, start);
    line.value = '';
    line.border = { top: thin };
    ws.mergeCells(sigRow + 1, start, sigRow + 1, end);
    const cap = ws.getCell(sigRow + 1, start);
    cap.value = label;
    cap.font = { bold: true, size: 9 };
    cap.alignment = { horizontal: 'center' };
    ws.mergeCells(sigRow + 2, start, sigRow + 2, end);
    const nm = ws.getCell(sigRow + 2, start);
    nm.value = 'Name / Sign / Date';
    nm.font = { size: 8, color: { argb: 'FF666666' } };
    nm.alignment = { horizontal: 'center' };
  });
  // Indent the signature lines so they don't touch each other.
  for (let c = 1; c <= n; c += 1) {
    const cell = ws.getCell(sigRow, c);
    if (cell.border?.top) cell.alignment = { horizontal: 'center' };
  }
  return wb;
}

async function sendReport(res, report, format) {
  if (format === 'xlsx') {
    const wb = printableWorkbook(report);
    const name = `${report.fileBase}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    await wb.xlsx.write(res);
    return res.end();
  }
  return res.json({ ...report, company: COMPANY });
}

module.exports = { buildStoreStatement, buildMirRegister, printableWorkbook, sendReport, STOCK_SCOPES };
