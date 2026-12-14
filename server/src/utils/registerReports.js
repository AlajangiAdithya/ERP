// Printable registers: "Material in Store" (stock statement) and the Material
// Inward (MIR) register. Each builder returns one report shape, which the client
// draws into a locked PDF (date on top, "Page X of Y" at the bottom of every
// page, signature block after the last row):
//   { company, title, dateLine, columns, rows, signatures, fileBase, truncated }
//
// columns: [{ key, header, type: 'text' | 'qty' | 'date', flex, align? }]
// A cell value may be a single value or an ARRAY - one entry per lot - which the
// PDF prints one per line, so a material received in several lots reads like the
// paper register ("MIR 576 / 656, PO 210 / 263 …") with every column lined up.

const COMPANY = "Ramesh's Aerospace Products & Services Pvt.Ltd";
const REPORT_ROW_CAP = 5000;
const DASH = '-';
const TZ = 'Asia/Kolkata';

const fmtDay = (d) => (d ? new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' })
  .format(d instanceof Date ? d : new Date(d)).replace(/\//g, '-') : '');

const SIGNATURES = ['Prepared By (Stores)', 'Approved By'];

// "RAPS/MIR/26-27/107" → "107", "RAPS/PO/26-27/270A" → "270A" - the register
// is read by number, like the paper one. Anything non-standard (an old
// "RAPS/CNC/PO/07/25-26/129") is kept whole.
const shortNo = (v) => {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = /^RAPS\/[A-Z]+\/\d{2}-\d{2}\/(\S+)$/i.exec(s);
  return m ? m[1] : s;
};
const shortList = (v) => String(v || '').split(',').map((x) => shortNo(x)).filter(Boolean).join(', ');

// "Unit-5 (UNIT-5)" → "Unit-5", "stores (STORE_MANAGER)" → "STORE".
const cleanUnit = (label) => {
  const base = String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!base) return '';
  return /^stores?$/i.test(base) ? 'STORE' : base;
};

// One line per lot, but a column whose lots all agree prints once.
const lines = (vals) => {
  const list = vals.map((v) => (v === null || v === undefined || v === '' ? DASH : v));
  const keyOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));
  return list.every((v) => keyOf(v) === keyOf(list[0])) ? [list[0]] : list;
};

// ─────────────────────────── Material in Store ───────────────────────────

const STORE_COLUMNS = [
  { key: 'sl', header: 'SL NO', type: 'qty', flex: 0.42 },
  { key: 'code', header: 'MAT. CODE', type: 'text', flex: 0.6, align: 'center' },
  { key: 'item', header: 'ITEM DESCRIPTION', type: 'text', flex: 3.1 },
  { key: 'qty', header: 'QTY', type: 'qty', flex: 0.62 },
  { key: 'uom', header: 'UOM', type: 'text', flex: 0.6, align: 'center' },
  { key: 'mirNo', header: 'MIR.NO', type: 'text', flex: 0.55, align: 'center' },
  { key: 'mirDate', header: 'MIR.DATE', type: 'date', flex: 0.85 },
  { key: 'prNo', header: 'PR.NO', type: 'text', flex: 0.6, align: 'center' },
  { key: 'poNo', header: 'PO.NO', type: 'text', flex: 0.75, align: 'center' },
  { key: 'batchNo', header: 'BATCH NO', type: 'text', flex: 1.05, align: 'center' },
  { key: 'testReport', header: 'TEST REPORT YES/NO', type: 'text', flex: 0.62, align: 'center' },
  { key: 'dom', header: 'DOM', type: 'date', flex: 0.85 },
  { key: 'doe', header: 'DOE', type: 'date', flex: 0.85 },
  { key: 'unit', header: 'REFERRED UNIT', type: 'text', flex: 0.9, align: 'center' },
  { key: 'remarks', header: 'REMARKS', type: 'text', flex: 1.3 },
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
          dateOfManufacturing: true, dateOfExpiry: true, assignedDept: true,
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
  for (const p of products) {
    const stock = Number(p.currentStock) || 0;
    const base = { sl: rows.length + 1, code: p.materialCode || p.sku || DASH, item: p.name, qty: stock > 0 ? stock : 0, uom: p.unit || DASH };
    if (stock <= 0) {
      rows.push({ ...base, mirNo: DASH, mirDate: DASH, prNo: DASH, poNo: DASH, batchNo: DASH, testReport: DASH, dom: DASH, doe: DASH, unit: DASH, remarks: 'Out of stock' });
      continue;
    }

    // Every lot still holding stock, oldest first.
    const lots = p.batches.map((b) => {
      const mir = b.referenceType === 'MaterialInwardRegister' ? mirById.get(b.referenceId) : null;
      return {
        mirNo: mir ? shortNo(mir.mirNo) : DASH,
        mirDate: mir?.inwardDate || DASH,
        prNo: mir ? (shortList(mir.prNumbers) || DASH) : DASH,
        poNo: mir ? (shortNo((mir.purchaseOrderId && poNo.get(mir.purchaseOrderId)) || mir.manualPoNumber) || DASH) : DASH,
        batchNo: b.batchNo || DASH,
        testReport: mir ? (hasTestReport(mir) ? 'YES' : 'NO') : DASH,
        dom: b.dateOfManufacturing || mir?.manufacturingDate || DASH,
        doe: b.dateOfExpiry || mir?.dateOfExpiry || DASH,
        unit: cleanUnit(b.assignedToUnit?.name || b.assignedDept || mir?.issuedToLabel) || 'STORE',
        remarks: (mir ? mir.purpose : b.notes) || '',
      };
    });
    // Stock with no batch behind it (opening balance, corrections).
    const batched = p.batches.reduce((a, b) => a + b.remaining, 0);
    if (Math.round((stock - batched) * 10000) / 10000 > 0) {
      lots.push({ mirNo: DASH, mirDate: DASH, prNo: DASH, poNo: DASH, batchNo: DASH, testReport: DASH, dom: DASH, doe: DASH, unit: 'STORE', remarks: 'Old stock - no inward record' });
    }

    const col = (k) => lines(lots.map((l) => l[k]));
    rows.push({
      ...base,
      mirNo: col('mirNo'), mirDate: col('mirDate'), prNo: col('prNo'), poNo: col('poNo'),
      batchNo: col('batchNo'), testReport: col('testReport'), dom: col('dom'), doe: col('doe'),
      unit: col('unit'),
      remarks: [...new Set(lots.map((l) => l.remarks).filter(Boolean))].join('; ') || DASH,
    });
  }

  const today = new Date();
  return {
    company: COMPANY,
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
  { key: 'sl', header: 'SL NO', type: 'qty', flex: 0.42 },
  { key: 'mirNo', header: 'MIR.NO', type: 'text', flex: 0.55, align: 'center' },
  { key: 'mirDate', header: 'MIR.DATE', type: 'date', flex: 0.85 },
  { key: 'supplier', header: 'SUPPLIER', type: 'text', flex: 1.7 },
  { key: 'doc', header: 'INVOICE / DC NO.', type: 'text', flex: 1.1 },
  { key: 'prNo', header: 'PR.NO', type: 'text', flex: 0.6, align: 'center' },
  { key: 'poNo', header: 'PO.NO', type: 'text', flex: 0.75, align: 'center' },
  { key: 'item', header: 'ITEM DESCRIPTION', type: 'text', flex: 2.6 },
  { key: 'qty', header: 'QTY RECD', type: 'qty', flex: 0.6 },
  { key: 'accepted', header: 'ACCEPTED QTY', type: 'qty', flex: 0.72 },
  { key: 'uom', header: 'UOM', type: 'text', flex: 0.55, align: 'center' },
  { key: 'batchNo', header: 'BATCH NO', type: 'text', flex: 1, align: 'center' },
  { key: 'qc', header: 'QC', type: 'text', flex: 0.75, align: 'center' },
  { key: 'unit', header: 'ISSUED TO', type: 'text', flex: 0.85, align: 'center' },
  { key: 'status', header: 'STATUS', type: 'text', flex: 0.85, align: 'center' },
];

const pretty = (v) => (v ? String(v).replace(/_/g, ' ') : DASH);
const DOC_LABEL = { INVOICE: 'INV', DELIVERY_CHALLAN: 'DC', CASH_PURCHASE: 'CASH', GATE_PASS: 'GP' };

// MIR numbers sort by their running number, then any back-dating suffix ("10A").
const mirKey = (m) => {
  const match = /(\d+)([A-Z]*)$/i.exec(String(m || ''));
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
    mirNo: shortNo(r.mirNo),
    mirDate: r.inwardDate,
    supplier: r.supplierName || DASH,
    doc: r.docNumber ? `${DOC_LABEL[r.docType] || pretty(r.docType)}: ${r.docNumber}` : (DOC_LABEL[r.docType] || pretty(r.docType)),
    prNo: shortList(r.prNumbers) || DASH,
    poNo: shortNo((r.purchaseOrderId && poNo.get(r.purchaseOrderId)) || r.manualPoNumber) || DASH,
    item: r.itemDescription || DASH,
    qty: r.qtyReceived ?? DASH,
    accepted: r.qtyAccepted ?? DASH,
    uom: r.uom || DASH,
    batchNo: r.batchNo || DASH,
    qc: r.qcWaived ? 'NOT REQD' : pretty(r.qcResult),
    unit: cleanUnit(r.issuedToLabel) || DASH,
    status: pretty(r.status),
  }));

  const period = fromDate || toDate
    ? `${fromDate ? fmtDay(fromDate) : 'START'} TO ${toDate ? fmtDay(toDate) : fmtDay(new Date())}`
    : 'ALL DATES';
  return {
    company: COMPANY,
    title: `MATERIAL INWARD REGISTER (${period})`,
    dateLine: `Date: ${fmtDay(new Date())}`,
    columns: MIR_COLUMNS,
    rows,
    signatures: SIGNATURES,
    fileBase: `MIR-Register-${fromDate || 'start'}-to-${toDate || fmtDay(new Date())}`,
    truncated: list.length >= REPORT_ROW_CAP,
  };
}

// ─────────────────────────── PO register ───────────────────────────

const PO_COLUMNS = [
  { key: 'sl', header: 'SL NO', type: 'qty', flex: 0.42 },
  { key: 'poNo', header: 'PO.NO', type: 'text', flex: 0.7, align: 'center' },
  { key: 'poDate', header: 'PO DATE', type: 'date', flex: 0.85 },
  { key: 'prNo', header: 'PR.NO', type: 'text', flex: 0.7, align: 'center' },
  { key: 'supplier', header: 'SUPPLIER', type: 'text', flex: 1.6 },
  { key: 'item', header: 'MATERIAL', type: 'text', flex: 2.6 },
  { key: 'ordered', header: 'ORDERED QTY', type: 'qty', flex: 0.7 },
  { key: 'received', header: 'RECEIVED QTY', type: 'qty', flex: 0.72 },
  { key: 'pending', header: 'PENDING QTY', type: 'qty', flex: 0.7 },
  { key: 'uom', header: 'UOM', type: 'text', flex: 0.55, align: 'center' },
  { key: 'amount', header: 'PO VALUE (RS)', type: 'money', flex: 0.95 },
  { key: 'status', header: 'STATUS', type: 'text', flex: 1, align: 'center' },
  { key: 'closedOn', header: 'CLOSED ON', type: 'date', flex: 0.85 },
];

const CLOSED_PO = ['COMPLETED', 'CLOSED'];
const PO_SCOPE_LABEL = {
  open: 'ACTIVE PURCHASE ORDERS (NOT CLOSED)',
  closed: 'CLOSED PURCHASE ORDERS',
  all: 'ALL PURCHASE ORDERS (ACTIVE & CLOSED)',
};
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

// Status as the register reads it: closed POs say so plainly; an open PO whose
// every line has come in is flagged as ready for Purchase to close.
const poStatusText = (po) => {
  if (po.status === 'COMPLETED') return 'CLOSED (COMPLETED)';
  if (po.status === 'CLOSED') return po.forceClosed ? 'CLOSED (FORCE CLOSED)' : 'CLOSED';
  const items = po.items || [];
  if (items.length && items.every((it) => (it.receivedQty || 0) >= (it.quantity || 0) - 1e-9)) return 'ALL RECEIVED - TO CLOSE';
  return pretty(po.status);
};

// where: the PO list clause (role visibility + filters) from purchaseOrder.routes.
async function buildPoRegister(prisma, { where, closure, fromDate, toDate } = {}) {
  const scope = PO_SCOPE_LABEL[closure] ? closure : 'all';
  const orders = await prisma.purchaseOrder.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    take: REPORT_ROW_CAP,
    select: {
      orderNumber: true, createdAt: true, supplierName: true, totalAmount: true, status: true,
      closedAt: true, forceClosed: true, isUnion: true,
      purchaseRequest: { select: { requestNumber: true } },
      sourceRequests: { select: { purchaseRequest: { select: { requestNumber: true } } } },
      items: { orderBy: { id: 'asc' }, select: { productName: true, productUnit: true, quantity: true, receivedQty: true } },
    },
  });
  const rows = orders.map((po, i) => {
    const prs = po.isUnion
      ? (po.sourceRequests || []).map((x) => x.purchaseRequest?.requestNumber)
      : [po.purchaseRequest?.requestNumber];
    const items = po.items.length ? po.items : [{ productName: DASH, productUnit: DASH, quantity: null, receivedQty: null }];
    return {
      sl: i + 1,
      poNo: po.orderNumber ? shortNo(po.orderNumber) : 'NOT ISSUED',
      poDate: po.createdAt,
      prNo: [...new Set(prs.filter(Boolean).map(shortNo))].join(', ') || DASH,
      supplier: po.supplierName || DASH,
      item: items.map((it) => it.productName || DASH),
      ordered: items.map((it) => (it.quantity == null ? DASH : round3(it.quantity))),
      received: items.map((it) => (it.quantity == null ? DASH : round3(it.receivedQty))),
      pending: items.map((it) => (it.quantity == null ? DASH : round3(Math.max(0, (it.quantity || 0) - (it.receivedQty || 0))))),
      uom: items.map((it) => it.productUnit || DASH),
      amount: Math.round((po.totalAmount || 0) * 100) / 100,
      status: poStatusText(po),
      closedOn: CLOSED_PO.includes(po.status) ? (po.closedAt || DASH) : DASH,
    };
  });

  const period = fromDate || toDate
    ? ` (${fromDate ? fmtDay(fromDate) : 'START'} TO ${toDate ? fmtDay(toDate) : fmtDay(new Date())})`
    : '';
  const fileScope = { open: 'Active', closed: 'Closed', all: 'All' }[scope];
  return {
    company: COMPANY,
    title: `${PO_SCOPE_LABEL[scope]}${period}`,
    dateLine: `Date: ${fmtDay(new Date())}`,
    columns: PO_COLUMNS,
    rows,
    signatures: ['Prepared By (Purchase)', 'Approved By'],
    fileBase: `PO-Register-${fileScope}-${fmtDay(new Date())}`,
    truncated: orders.length >= REPORT_ROW_CAP,
  };
}

module.exports = { buildStoreStatement, buildMirRegister, buildPoRegister, STOCK_SCOPES, shortNo, cleanUnit };
