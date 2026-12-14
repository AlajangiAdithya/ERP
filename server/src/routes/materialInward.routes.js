const express = require('express');
const prisma = require('../config/db');
const { authenticate } = require('../middleware/auth');
const { authorize } = require('../middleware/rbac');
const {
  paginate, applyDateFilter, generateSequentialNumber, withDocRetry, OWNER_DEPTS, deptForRole,
  formatDDMMYY, normalizeMaterialType, getFinancialYear, generateProductSku,
} = require('../utils/helpers');
const { qcDocsUpload, publicUrlFor } = require('../middleware/upload');
const { validateReason } = require('../utils/reasonValidation');
const { syncPRStatusAfterChange } = require('../utils/prClosure');
const { resolveLineProduct, findActiveTwin } = require('../utils/productResolve');
const { buildMirRegister } = require('../utils/registerReports');

const router = express.Router();

// ── Role groups ──
// Stores does the actual inward work (create rows, request QC, final inward).
const WRITE_ROLES = ['ADMIN', 'STORE_MANAGER'];
// QC reviews each lot inside the register. INWARD_QC and IN_PROCESS_QC are the
// inspection-only QC operators - they share exactly this one capability
// (take/finish review) and nothing else (no create, no request-QC, no
// inward-into-stock).
const QC_ROLES = ['ADMIN', 'QC', 'INWARD_QC', 'IN_PROCESS_QC'];
// The inspection-only operators. They carry out the review like QC does, but the
// outcome is not final on its own - it parks at QC_PENDING_APPROVAL until QC signs
// it off (see /finish-review + /approve-review below).
const QC_OPERATOR_ROLES = ['INWARD_QC', 'IN_PROCESS_QC'];
// Who signs an operator's inspection off. QC proper owns the call; Admin keeps the
// usual override. Deliberately not Stores - Stores receives the goods.
const QC_APPROVE_ROLES = ['ADMIN', 'QC'];
// Who may waive the inspection on a lot ("QC not required"). Deliberately does
// NOT include Stores: Stores raises the receipt, so letting it also wave the
// receipt past QC would remove the check entirely. Nor INWARD_QC /
// IN_PROCESS_QC - those logins perform inspections, they don't decide which
// materials need one. The call belongs to QC proper, the unit manager the
// material is bound for, or Admin.
const QC_WAIVE_ROLES = ['ADMIN', 'QC', 'MANAGER'];
// Statuses a lot can be waived from - anything before a QC outcome has been filed.
const QC_WAIVABLE_STATUSES = ['DRAFT', 'QC_REQUESTED', 'QC_IN_REVIEW'];
// Everyone with oversight may read the register (INWARD_QC / IN_PROCESS_QC must
// read it to review).
const VIEW_ROLES = [
  'ADMIN', 'STORE_MANAGER', 'QC', 'INWARD_QC', 'IN_PROCESS_QC', 'PURCHASE_OFFICER', 'PLANNING',
  'SAFETY', 'MANAGER', 'SUPPLY_CHAIN', 'ACCOUNTING', 'FINANCE',
];

// Inward-write = Stores roles only. Unit managers (including Unit 5) get just the
// generic own-unit read/edit grant below - no Stores-like inward-entry access
// (create rows, request/resend QC, inward into stock).
const canInwardWrite = (user) => !!user && WRITE_ROLES.includes(user.role);
const requireInwardWrite = (req, res, next) => {
  if (req.user?.role === 'SUPERADMIN' || canInwardWrite(req.user)) return next();
  return res.status(403).json({ error: 'Insufficient permissions' });
};

// Who may EDIT an existing register row's fields (a lighter grant than creating /
// QC-ing / inwarding). Stores may edit any row; any unit manager (Units 1–5) may
// edit any row regardless of which unit it is bound for - the register is shared
// across units so managers can set up / correct each other's receipts.
const canEditInwardRow = (user, row) => {
  if (!user || !row) return false;
  if (user.role === 'SUPERADMIN' || canInwardWrite(user)) return true; // Stores
  if (user.role === 'MANAGER') return true; // any unit manager may edit any row
  return false;
};

// ── Inline edit log ───────────────────────────────────────────────────
// Which fields are tracked on the row's append-only edit history, and how their
// before/after values read in the eye-icon popover.
const INWARD_EDIT_FIELDS = {
  vehicleDetails: 'Vehicle',
  docType: 'Document type',
  docNumber: 'Document number',
  documentDate: 'Document date',
  purpose: 'Purpose',
  itemDescription: 'Item name',
  uom: 'UOM',
  materialType: 'Product type',
  supplierName: 'Supplier',
  manualPoNumber: 'PO number',
  prNumbers: 'PR number',
  issuedToLabel: 'Assigned to',
  qtyReceived: 'Qty received',
  batchNo: 'Batch no.',
  dateOfExpiry: 'Expiry date',
  manufacturingDate: 'Mfg date',
};
const INWARD_DATE_FIELDS = new Set(['documentDate', 'dateOfExpiry', 'manufacturingDate']);
const INWARD_DOC_LABELS = { INVOICE: 'Invoice', CASH_PURCHASE: 'Cash Purchase', DELIVERY_CHALLAN: 'Delivery Challan', GATE_PASS: 'Gate Pass' };
const inwardEditVal = (field, v) => {
  if (v === undefined || v === null || v === '') return '-';
  if (field === 'docType') return INWARD_DOC_LABELS[v] || v;
  if (INWARD_DATE_FIELDS.has(field)) { const d = new Date(v); return Number.isNaN(+d) ? String(v) : d.toLocaleDateString('en-GB'); }
  return String(v);
};
// Compare a pending patch against the current row → the list of fields that
// actually change, each with a human label and formatted from/to value.
function diffInwardChanges(row, patch) {
  const changes = [];
  for (const [field, label] of Object.entries(INWARD_EDIT_FIELDS)) {
    if (!(field in patch)) continue;
    const before = row[field];
    const after = patch[field];
    const same = INWARD_DATE_FIELDS.has(field)
      ? (+new Date(before || 0) === +new Date(after || 0))
      : ((before ?? '') === (after ?? ''));
    if (same) continue;
    changes.push({ field, label, from: inwardEditVal(field, before), to: inwardEditVal(field, after) });
  }
  return changes;
}

// ── MIR numbering with back-dating ────────────────────────────────────
// A new inward dated on the newest day in the register gets the plain next
// sequential MIR number. A *back-dated* entry - one whose date falls behind a
// later entry - instead slots a letter onto the last MIR number on-or-before that
// day (10 → 10A, then 10B …). This keeps the register reading chronologically
// without ever renumbering existing rows or disturbing the forward chain:
// parseInt('10A') === 10, so the main max+1 counter is unaffected.
const MIR_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function nextMirSuffix(used) {
  for (const a of MIR_LETTERS) if (!used.has(a)) return a;
  for (const a of MIR_LETTERS) for (const b of MIR_LETTERS) if (!used.has(a + b)) return a + b;
  return `Z${Date.now()}`; // pathological fallback (>700 same-day back-dates)
}
async function generateMirForDate(prisma, inwardDate) {
  const date = inwardDate ? new Date(inwardDate) : new Date();
  const prefix = `RAPS/MIR/${getFinancialYear(date)}/`;
  const dayEnd = new Date(date);
  dayEnd.setHours(23, 59, 59, 999);

  // Anything dated strictly after this day? If not, this is the newest day →
  // plain next number.
  const laterCount = await prisma.materialInwardRegister.count({
    where: { mirNo: { startsWith: prefix }, inwardDate: { gt: dayEnd } },
  });
  if (laterCount === 0) return generateSequentialNumber(prisma, 'MIR', date);

  // Back-dated: base = the highest numeric MIR on-or-before this day (the last
  // MIR of that day, or - for an empty day - the last MIR of the day before).
  const priorRows = await prisma.materialInwardRegister.findMany({
    where: { mirNo: { startsWith: prefix }, inwardDate: { lte: dayEnd } },
    select: { mirNo: true },
  });
  if (!priorRows.length) return generateSequentialNumber(prisma, 'MIR', date); // before the FY's first entry
  let base = 0;
  for (const r of priorRows) {
    const n = parseInt((r.mirNo || '').slice(prefix.length), 10);
    if (!Number.isNaN(n) && n > base) base = n;
  }
  if (base < 1) return generateSequentialNumber(prisma, 'MIR', date);

  // Pick the next free letter on that base (skip any already taken).
  const baseStr = `${prefix}${base}`;
  const sameBase = await prisma.materialInwardRegister.findMany({
    where: { mirNo: { startsWith: baseStr } },
    select: { mirNo: true },
  });
  const used = new Set();
  const re = new RegExp(`^${base}([A-Z]+)$`);
  for (const r of sameBase) {
    const m = (r.mirNo || '').slice(prefix.length).match(re);
    if (m) used.add(m[1]);
  }
  return `${baseStr}${nextMirSuffix(used)}`;
}

const USER_SELECT = { select: { id: true, name: true, role: true } };

// Tools & Fixtures fast-path. Such items may be inwarded straight to the unit,
// bypassing BOTH the QC requirement AND the master-data hold; QC is performed
// later on the already-inwarded lot. Category comes from the linked product
// (falling back to the register row's own materialType for free-text entries).
const isToolsAndFixtures = (product, row) =>
  normalizeMaterialType(product?.category || row?.materialType) === 'Tools & Fixtures';

// Hand Tools need NO QC at all - they are inwarded straight into the store (or
// assigned to units), bypassing both the QC requirement and the master-data
// hold. Unlike Tools & Fixtures there is no deferred QC to perform later.
// 'Hand Tools' is a retired category (the material-code register replaced it),
// but products entered under it keep the label - and this exemption with it.
const isHandTools = (product, row) =>
  normalizeMaterialType(product?.category || row?.materialType) === 'Hand Tools';

// Machinery needs NO QC at all - like Hand Tools it is inwarded straight into the
// store (or assigned to units), bypassing both the QC requirement and the
// master-data hold. There is no deferred QC to perform later. The category was
// renamed 'Machinery' → 'Plant & Machinery' with the material-code register;
// normalizeMaterialType maps the old label onto the new one, so both are covered.
const isMachinery = (product, row) =>
  normalizeMaterialType(product?.category || row?.materialType) === 'Plant & Machinery';

// Notify QC + the owning unit's manager that a material is held at inward because
// its master data hasn't been added yet (or, on deferred-QC failure, to flag it).
async function notifyMasterDataHold(row, sentById, { title, message }) {
  const base = { type: 'INWARD_MASTER_DATA_HOLD', title, message, sentById };
  const notes = [{ ...base, targetRole: 'QC', targetUserId: null }];
  if (row.issuedToUnitId) {
    const mgr = await prisma.user.findFirst({
      where: { role: 'MANAGER', unitId: row.issuedToUnitId, isActive: true },
      select: { id: true },
    });
    if (mgr) notes.push({ ...base, targetRole: null, targetUserId: mgr.id });
  }
  await prisma.notification.createMany({ data: notes });
}

// The "concerned manager(s)" for a register row - the people who decide whether
// this material actually needs an inspection. That is the manager(s) of the unit
// the lot is bound for, plus the indenter who raised the PR when they are someone
// else (a department head, another unit's manager). De-duped user ids.
async function concernedManagerIds(row) {
  const ids = new Set();
  if (row.issuedToUnitId) {
    const mgrs = await prisma.user.findMany({
      where: { role: 'MANAGER', unitId: row.issuedToUnitId, isActive: true },
      select: { id: true },
    });
    mgrs.forEach((m) => ids.add(m.id));
  }
  if (row.indenterId) {
    const indenter = await prisma.user.findFirst({
      where: { id: row.indenterId, isActive: true },
      select: { id: true },
    });
    if (indenter) ids.add(indenter.id);
  }
  return [...ids];
}

// POs that can still receive material (anything that isn't fully closed).
const ACTIVE_PO_STATUSES = [
  'CREDIT_PLACED', 'ORDERED', 'PLACED', 'ADVANCE_PAID', 'PAYMENT_PENDING',
  'PAID', 'GOODS_ARRIVED', 'QC_PENDING', 'QC_PASSED', 'QC_FAILED', 'PARTIAL',
  'INWARD_DONE', 'COMPLETED',
];

// Collect every PurchaseRequest behind a PO (union POs carry several).
function prsOf(po) {
  const list = [];
  if (po.purchaseRequest) list.push(po.purchaseRequest);
  (po.sourceRequests || []).forEach((s) => { if (s.purchaseRequest) list.push(s.purchaseRequest); });
  // de-dupe by id
  const byId = new Map();
  list.forEach((pr) => byId.set(pr.id, pr));
  return [...byId.values()];
}

// Derive the "issued to" target from a PO's PR(s). A union PO may map to many
// units - we keep the joined human label, and only bind a single owning unit
// when the PO maps to exactly one unit (so unit-stock stays unambiguous).
//
// The indenter - whoever raised the PR - is also resolved. When a PR carries no
// unit (raised by a department/global role: Designs, QC, Lab, Metrology, NDT,
// Safety, Planning), the material is reserved to that indenter's department
// (issuedToDept), mirroring the PO→inward attribution, instead of being left in
// the general pool.
function issuedToFromPo(po) {
  const prs = prsOf(po);
  const prNumbers = prs.map((p) => p.requestNumber).filter(Boolean).join(', ');

  const units = [];
  const seenU = new Set();
  prs.forEach((p) => {
    if (p.unit && !seenU.has(p.unit.id)) { seenU.add(p.unit.id); units.push(p.unit); }
  });

  // Indenter(s): the manager(s) who raised the PR(s) - who the material is for.
  const indenters = [];
  const seenI = new Set();
  prs.forEach((p) => {
    if (p.manager && !seenI.has(p.manager.id)) { seenI.add(p.manager.id); indenters.push(p.manager); }
  });
  const indenterId = indenters.length === 1 ? indenters[0].id : null;
  const indenterName = indenters.map((m) => m.name).filter(Boolean).join(' · ') || null;

  let issuedToUnitId = null;
  let issuedToDept = null;
  let issuedToLabel = '';
  if (units.length === 1) {
    issuedToUnitId = units[0].id;
    issuedToLabel = `${units[0].name} (${units[0].code})`;
  } else if (units.length > 1) {
    // Union across several units - show them all; leave stock in general pool.
    issuedToLabel = units.map((u) => `${u.name} (${u.code})`).join(' · ');
  } else {
    // No unit → raised by a department/global role. Reserve to that department
    // and label by the indenter, matching the PO→inward attribution.
    const raiserRole = indenters[0]?.role || null;
    issuedToDept = deptForRole(raiserRole);
    issuedToLabel = indenterName ? `${indenterName}${raiserRole ? ` (${raiserRole})` : ''}` : '';
  }
  return { prNumbers, issuedToUnitId, issuedToDept, issuedToLabel, indenterId, indenterName };
}

const PO_PICKER_INCLUDE = {
  items: {
    select: {
      id: true, productId: true, productName: true, productUnit: true, quantity: true, receivedQty: true,
      purchaseRequestItemId: true,
      // Union PO lines carry per-PR-item allocations; each points back to the
      // raising unit so we can auto-split the received qty across every unit.
      // materialType comes along so the register row can be categorised even
      // when the line has no catalogue product behind it yet.
      allocations: {
        select: {
          allocatedQty: true,
          purchaseRequestItem: {
            select: {
              materialType: true,
              request: { select: { unit: { select: { id: true, name: true, code: true } }, manager: USER_SELECT } },
            },
          },
        },
      },
    },
  },
  supplier: { select: { id: true, name: true } },
  // `items` is the non-union counterpart of the allocation select above -
  // PurchaseOrderItem.purchaseRequestItemId is a bare column (no relation), so
  // the PR's lines are pulled in and matched by id.
  purchaseRequest: {
    select: {
      id: true, requestNumber: true,
      unit: { select: { id: true, name: true, code: true } },
      manager: USER_SELECT,
      items: { select: { id: true, materialType: true } },
    },
  },
  sourceRequests: {
    select: {
      purchaseRequest: { select: { id: true, requestNumber: true, unit: { select: { id: true, name: true, code: true } }, manager: USER_SELECT } },
    },
  },
};

// Per-line unit allocation. A union PO line splits across every unit that raised
// a PR for the material (weighted by the allocated qty); a non-union line falls
// back to the PO's single PR unit (full line qty). Empty when the PR was raised
// by a department/global role (no unit) - that material stays dept-reserved.
function unitAllocsForPoItem(po, item) {
  const byUnit = new Map();
  (item?.allocations || []).forEach((a) => {
    const u = a.purchaseRequestItem?.request?.unit;
    if (!u) return;
    const cur = byUnit.get(u.id) || { unitId: u.id, unitName: u.name, unitCode: u.code, allocatedQty: 0 };
    cur.allocatedQty += a.allocatedQty || 0;
    byUnit.set(u.id, cur);
  });
  // Non-union (or a union line whose allocations carry no unit): use the PO's
  // PR unit(s). A non-union PO ties to exactly one PR → one unit; the whole line
  // qty is attributed to it.
  if (!byUnit.size) {
    prsOf(po).forEach((p) => {
      if (!p.unit || byUnit.has(p.unit.id)) return;
      byUnit.set(p.unit.id, { unitId: p.unit.id, unitName: p.unit.name, unitCode: p.unit.code, allocatedQty: item?.quantity || 0 });
    });
  }
  return [...byUnit.values()];
}

// The material type behind a PO line, taken from the requisition that asked for
// it. A union line reads it off its first allocation; a plain line matches the
// PR item by id. Snapshotted onto the register row because a line need not have
// a catalogue product yet - a Tools & Fixtures requisition may be free-typed
// (see purchaseRequest.routes.js), and without this the row would be treated as
// "Others": no T&F fast-path, and the product auto-created at inward would land
// in the wrong category.
function materialTypeForPoItem(po, item) {
  const fromAllocation = (item?.allocations || [])
    .map((a) => a.purchaseRequestItem?.materialType)
    .find(Boolean);
  if (fromAllocation) return normalizeMaterialType(fromAllocation);
  const prItem = (po?.purchaseRequest?.items || []).find((i) => i.id === item?.purchaseRequestItemId);
  return prItem?.materialType ? normalizeMaterialType(prItem.materialType) : null;
}

// Resolve the issued-to snapshot for a single PO line: prNumbers/indenter come
// from the PO, but unit binding is per-line (drives the per-unit stock split).
function issuedToForItem(po, item) {
  const base = issuedToFromPo(po);
  const unitAllocations = unitAllocsForPoItem(po, item);
  let { issuedToUnitId, issuedToDept, issuedToLabel } = base;
  if (unitAllocations.length === 1) {
    issuedToUnitId = unitAllocations[0].unitId;
    issuedToDept = null;
    issuedToLabel = `${unitAllocations[0].unitName} (${unitAllocations[0].unitCode})`;
  } else if (unitAllocations.length > 1) {
    issuedToUnitId = null;
    issuedToDept = null;
    issuedToLabel = unitAllocations.map((u) => `${u.unitName} (${u.unitCode})`).join(' · ');
  }
  // else: no units → keep the department fallback from issuedToFromPo.
  return { ...base, issuedToUnitId, issuedToDept, issuedToLabel, unitAllocations };
}

// Resolve the issued-to target for a direct / cash-purchase entry from what
// Stores picked: a unit (issuedToUnitId) or an owner department (issuedToDept).
// The human label is derived server-side so it always matches the chosen target
// - no trust in client text. Mutates `target` (the create data or a PATCH patch)
// in place.
//
// An owner is REQUIRED. A PO row inherits its unit from the PR, so it always has
// one; hand-entered material (cash purchase, an old PO typed in during rollout)
// has nothing to inherit, and leaving it in the general pool meant the stock
// never showed up against the unit that actually asked for and consumed it.
// Returns { ok } / { ok: false, error }.
const ASSIGN_REQUIRED_ERROR =
  'Assign this entry to a unit or an owner department - hand-entered material cannot be left in the general pool.';

// Same reasoning for the requisition behind a hand-entered receipt: a PO row
// snapshots its PR number(s) off the order, a cash purchase or an old PO typed
// in during rollout has nothing to read them from, so Stores must supply them.
const PR_NUMBER_REQUIRED_ERROR =
  'Enter the PR number(s) this material was bought against - required on cash purchases and existing POs entered by hand.';

// Stores receives materials; it does not author the catalogue. Every hand-entered
// register line names a material that is ALREADY in Master Data - new materials
// are added by Admin / QC / the unit managers (PRODUCT_CREATE_ROLES in
// middleware/rbac.js) and only then can they be received.
const MASTER_DATA_REQUIRED_ERROR =
  'Pick the material from Master Data. New materials can only be added by Admin, QC or a unit manager - ask them to add it, then receive it here.';

// Central Stores: a cash purchase Stores keeps as common stock - nobody's
// reservation, so any unit or department's MIV can draw it (it is the
// unassigned pool, named). Only cash purchases may go there; an existing PO
// typed in by hand still has to name its owner.
const CENTRAL_STORES_LABEL = 'Central Stores';
const isCentralPick = (b) => b.issuedToCentral === true || b.issuedToCentral === 'true';

async function resolveDirectIssuedTo(target, b, { allowCentral = false } = {}) {
  target.issuedToUnitId = null;
  target.issuedToDept = null;
  target.issuedToLabel = null;
  target.unitAllocations = null;
  if (isCentralPick(b)) {
    if (!allowCentral) return { ok: false, error: 'Central Stores is only for cash purchases - an existing PO must be assigned to its unit or department.' };
    target.issuedToLabel = CENTRAL_STORES_LABEL;
    return { ok: true };
  }
  if (b.issuedToUnitId) {
    const unit = await prisma.unit.findUnique({
      where: { id: b.issuedToUnitId },
      select: { id: true, name: true, code: true },
    });
    if (!unit) return { ok: false, error: 'The unit picked for this entry no longer exists.' };
    target.issuedToUnitId = unit.id;
    target.issuedToLabel = `${unit.name} (${unit.code})`;
    return { ok: true };
  }
  const dept = (b.issuedToDept || '').trim();
  if (dept) {
    if (!OWNER_DEPTS.includes(dept)) return { ok: false, error: `"${dept}" is not an owner department.` };
    target.issuedToDept = dept;
    target.issuedToLabel = dept;
    return { ok: true };
  }
  return { ok: false, error: ASSIGN_REQUIRED_ERROR };
}

// Split an accepted qty across the row's units at inward time. A single bound
// unit takes the whole qty; a multi-unit (union) row splits proportionally to
// each unit's allocated qty (even split if allocations are unweighted). The last
// unit absorbs any rounding remainder so the parts always sum to qty. Returns []
// when the row binds no unit (stock then stays in the general / dept pool).
function splitQtyAcrossUnits(row, qty) {
  if (row.issuedToUnitId) return [{ unitId: row.issuedToUnitId, qty }];
  const allocs = Array.isArray(row.unitAllocations) ? row.unitAllocations.filter((a) => a && a.unitId) : [];
  if (!allocs.length) return [];
  const total = allocs.reduce((s, a) => s + (a.allocatedQty || 0), 0);
  const round3 = (n) => Math.round(n * 1000) / 1000;
  let assigned = 0;
  return allocs.map((a, i) => {
    let q;
    if (i === allocs.length - 1) {
      q = round3(qty - assigned);
    } else {
      q = total > 0 ? round3(qty * ((a.allocatedQty || 0) / total)) : round3(qty / allocs.length);
      assigned += q;
    }
    return { unitId: a.unitId, unitName: a.unitName, qty: q };
  });
}

// Build the auto / locked Inward-Inspection-Request fields (rows 1–11) for a
// register row. Everything here is snapshotted from earlier actions - the PR,
// the PO, the approved quotation and the supplier - so Stores never types it.
// Rows 12–16 (DC / gate pass / receipt date) and the stores remark stay editable.
const fmtDMY = (d) => (d ? new Date(d).toLocaleDateString('en-GB') : ''); // DD/MM/YYYY
async function buildIirAuto(row) {
  const out = {
    ionNoDate: row.ionNo ? `${row.ionNo}  ·  ${fmtDMY(row.qcRequestedAt || new Date())}` : '',
    prNoDate: row.prNumbers || '',          // 01
    materialDesc: row.itemDescription || '', // 02
    qtyAsPerPR: '',                          // 03
    supplierDetails: row.supplierName || '', // 04
    budgetaryQuote: '',                      // 05
    supplierAssessment: '',                  // 06
    poNoDate: '',                            // 07
    qtyOrdered: '',                          // 08
    deliveryRequiredBy: '',                  // 09
    scopeOfWork: '',                         // 10
    invoiceNoDate: '',                       // 11
  };
  // 11 - invoice / cash receipt doc lives on the row itself.
  if (['INVOICE', 'CASH_PURCHASE'].includes(row.docType) && row.docNumber) {
    out.invoiceNoDate = `${row.docNumber} · ${fmtDMY(row.inwardDate)}`;
  }
  if (!row.purchaseOrderId) {
    // Manual PO (not in the system) - surface the typed number as the PO ref.
    if (row.manualPoNumber) out.poNoDate = row.manualPoNumber;
    return out; // direct / cash / manual-PO entry - no PR/PO chain to pull.
  }

  const po = await prisma.purchaseOrder.findUnique({
    where: { id: row.purchaseOrderId },
    select: {
      orderNumber: true, createdAt: true, supplierName: true,
      supplier: { select: { supplierAssessmentPdfUrl: true, assessmentFiscalYear: true } },
      quotation: { select: { quotationNumber: true, totalAmount: true } },
    },
  });
  if (po) {
    out.poNoDate = `${po.orderNumber}${po.createdAt ? ` · ${fmtDMY(po.createdAt)}` : ''}`;
    out.supplierDetails = po.supplierName || out.supplierDetails;
    out.supplierAssessment = po.supplier?.supplierAssessmentPdfUrl
      ? `Attached${po.supplier.assessmentFiscalYear ? ` (FY ${po.supplier.assessmentFiscalYear})` : ''}`
      : 'Not on file';
    out.budgetaryQuote = po.quotation
      ? `${po.quotation.quotationNumber}${po.quotation.totalAmount != null ? ` · ₹${po.quotation.totalAmount}` : ''}`
      : '';
  }

  if (row.purchaseOrderItemId) {
    const poItem = await prisma.purchaseOrderItem.findUnique({
      where: { id: row.purchaseOrderItemId },
      select: {
        quantity: true, productUnit: true, purchaseRequestItemId: true,
        // Union PO lines bind PR items via allocations rather than a direct FK.
        allocations: { select: { purchaseRequestItemId: true } },
      },
    });
    if (poItem) {
      if (poItem.quantity != null) out.qtyOrdered = `${poItem.quantity} ${poItem.productUnit || row.uom || ''}`.trim();
      const prItemIds = [
        poItem.purchaseRequestItemId,
        ...(poItem.allocations || []).map((a) => a.purchaseRequestItemId),
      ].filter(Boolean);
      if (prItemIds.length) {
        const prItems = await prisma.purchaseRequestItem.findMany({
          where: { id: { in: [...new Set(prItemIds)] } },
          select: { requestedQty: true, productUnit: true, requiredByDate: true, scopeOfWork: true },
        });
        if (prItems.length) {
          const totalReq = prItems.reduce((s, p) => s + (p.requestedQty || 0), 0);
          const uom = prItems[0].productUnit || row.uom || '';
          out.qtyAsPerPR = totalReq ? `${totalReq} ${uom}`.trim() : '';
          const dates = prItems.map((p) => p.requiredByDate).filter(Boolean);
          if (dates.length) out.deliveryRequiredBy = fmtDMY(dates.sort((a, b) => new Date(a) - new Date(b))[0]);
          out.scopeOfWork = [...new Set(prItems.map((p) => p.scopeOfWork).filter(Boolean))].join(' · ');
        }
      }
    }
  }
  return out;
}

// Register display order: by MIR number - newest financial year first, highest
// base number first, then suffix ascending so a back-dated 10A sits immediately
// after 10 (…12, 11, 10, 10A, 10B, 9…). Cash sub-items (which share one MIR)
// keep their lot order. Done in JS because a plain string sort would mis-order
// the numeric part ("10" < "2").
const mirParts = (mirNo) => {
  const m = /\/(\d{2}-\d{2})\/(\d+)([A-Z]*)$/.exec(mirNo || '');
  return m ? { fy: m[1], base: parseInt(m[2], 10), suffix: m[3] || '' } : { fy: '', base: 0, suffix: '' };
};
const compareMirForList = (a, b) => {
  const ka = mirParts(a.mirNo);
  const kb = mirParts(b.mirNo);
  if (ka.fy !== kb.fy) return ka.fy < kb.fy ? 1 : -1;                  // newer FY first
  if (ka.base !== kb.base) return kb.base - ka.base;                  // higher base first
  if (ka.suffix !== kb.suffix) return ka.suffix < kb.suffix ? -1 : 1; // 10 before 10A
  return (a.lotNo || 0) - (b.lotNo || 0);                             // cash sub-items in order
};

// ── GET /api/material-inward/cash-purchase-prs ───────────────────────
// PRs converted to cash purchase (status = CASH_PURCHASE) that are awaiting
// store receipt. Used by the InwardEntry dropdown so Stores can link a cash
// inward entry to the originating PR.
router.get('/cash-purchase-prs', authenticate, requireInwardWrite, async (req, res) => {
  try {
    // Two kinds of PR belong here: one wholly converted to cash (status
    // CASH_PURCHASE), and one where only SOME lines were - that PR keeps its
    // normal status, so filtering on status alone used to hide it from Stores.
    const prs = await prisma.purchaseRequest.findMany({
      where: {
        OR: [
          { status: 'CASH_PURCHASE' },
          { items: { some: { itemQuotationStatus: 'CASH_PURCHASE' } } },
        ],
      },
      include: {
        manager: { select: { id: true, name: true } },
        unit: { select: { id: true, name: true, code: true } },
        items: {
          select: {
            id: true,
            productId: true,
            productName: true,
            productUnit: true,
            requestedQty: true,
            adminApprovedQty: true,
            purchasedQty: true,
            itemQuotationStatus: true,
            itemStatus: true,
            materialType: true,
            materialSpecification: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    // Tell the client, per line, whether it is a cash line and whether it has
    // already been received, so the picker can tick the right boxes and grey out
    // what is done instead of offering the whole PR every time.
    const shaped = prs.map((pr) => {
      const items = pr.items.map((it) => ({
        ...it,
        isCashLine: it.itemQuotationStatus === 'CASH_PURCHASE',
        isReceived: it.itemStatus === 'RECEIVED',
        isCancelled: it.itemQuotationStatus === 'CANCELLED',
      }));
      const cashLines = items.filter((i) => i.isCashLine);
      return {
        ...pr,
        items,
        cashLineCount: cashLines.length,
        cashLinesPending: cashLines.filter((i) => !i.isReceived).length,
        // A PR whose cash lines are all received has nothing left for Stores.
        fullyCash: items.filter((i) => !i.isCancelled).every((i) => i.isCashLine),
      };
    }).filter((pr) => pr.cashLinesPending > 0 || pr.cashLineCount === 0);

    res.json({ prs: shaped });
  } catch (err) {
    console.error('cash-purchase-prs error:', err);
    res.status(500).json({ error: 'Failed to load cash purchase PRs' });
  }
});

// ── GET /api/material-inward/active-pos ───────────────────────────────
// Active POs the stores person can attach an inward row to. Each entry carries
// just enough to auto-fill the register: supplier, PR no(s), items, issued-to.
//
// A line counts as received as soon as it is ENTERED in the register, not only
// once its lot is finally inwarded (PurchaseOrderItem.receivedQty only moves at
// that last step, after QC) - otherwise a delivery already sitting in the MIR
// register kept offering itself again. A lot QC rejected (fully or in part)
// counts only its accepted qty, so the rejected balance stays open for the
// replacement. Fully-entered lines are dropped, and POs with nothing left.
router.get('/active-pos', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const orders = await prisma.purchaseOrder.findMany({
      where: { status: { in: ACTIVE_PO_STATUSES } },
      include: PO_PICKER_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    const itemIds = orders.flatMap((po) => (po.items || []).map((it) => it.id));
    const entries = itemIds.length ? await prisma.materialInwardRegister.findMany({
      where: { purchaseOrderItemId: { in: itemIds } },
      select: { purchaseOrderItemId: true, qtyReceived: true, qtyAccepted: true },
    }) : [];
    const enteredByItem = {};
    for (const r of entries) {
      const q = r.qtyAccepted != null ? r.qtyAccepted : (r.qtyReceived || 0);
      enteredByItem[r.purchaseOrderItemId] = (enteredByItem[r.purchaseOrderItemId] || 0) + q;
    }
    const EPS = 1e-9;

    const out = orders.map((po) => {
      const { prNumbers, issuedToUnitId, issuedToDept, issuedToLabel, indenterName } = issuedToFromPo(po);
      return {
        id: po.id,
        orderNumber: po.orderNumber,
        customName: po.customName,
        supplierName: po.supplierName,
        isUnion: po.isUnion,
        prNumbers,
        issuedToUnitId,
        issuedToDept,
        issuedToLabel,
        indenterName,
        items: (po.items || []).map((it) => {
          const ua = unitAllocsForPoItem(po, it);
          const enteredQty = Math.max(enteredByItem[it.id] || 0, it.receivedQty || 0);
          return {
            id: it.id,
            productId: it.productId,
            productName: it.productName,
            productUnit: it.productUnit,
            quantity: it.quantity,
            receivedQty: it.receivedQty,
            // Already entered in the MIR register (pending QC or inwarded).
            enteredQty,
            remainingQty: Math.max(0, (it.quantity || 0) - enteredQty),
            // Where this specific line is bound for (auto, per-unit).
            unitAllocations: ua,
            issuedToLabel: ua.length
              ? ua.map((u) => `${u.unitName} (${u.unitCode})`).join(' · ')
              : (issuedToDept || issuedToLabel || ''),
          };
        }),
      };
    })
      .map((po) => ({ ...po, items: po.items.filter((it) => it.remainingQty > EPS) }))
      .filter((po) => po.items.length > 0);
    res.json({ orders: out });
  } catch (err) {
    console.error('active-pos error:', err);
    res.status(500).json({ error: 'Failed to load purchase orders' });
  }
});

// ── GET /api/material-inward/qc-stats ─────────────────────────────────
// Numbers behind the QC dashboard cards. Inspection happens on this register
// (request-qc → take-review → finish-review → approve-review), so the cards are
// counted here, over every lot, rather than from a page of the legacy
// QCInspection table - that capped each card at the page size and never moved
// once QC stopped filing lots there.
//   awaiting       - sent to QC, nobody has taken it yet
//   pendingResults - being inspected, or inspected by an operator and waiting on
//                    QC's sign-off
//   passed / failed / partial - the CURRENT outcome of a finalised lot. A lot
//                    resent for re-inspection has its outcome cleared, so it
//                    drops back into "awaiting" instead of being counted twice.
//   onHold         - parked by QC for re-inspection
// The dashboard is shared with NDT / R&D / Designs, hence the wider role list.
const QC_STATS_ROLES = [...VIEW_ROLES, 'NDT', 'RND', 'DESIGNS'];
const QC_FINAL_STATUSES = ['QC_DONE', 'INWARDED'];
const QC_STATS_LIST_SIZE = 10;
const QC_STATS_SELECT = {
  id: true, mirNo: true, itemDescription: true, supplierName: true, qtyReceived: true, uom: true,
  status: true, qcResult: true, qcReportNo: true, qcRequestedAt: true, qcFinishedAt: true,
};

router.get('/qc-stats', authenticate, authorize(...QC_STATS_ROLES), async (_req, res) => {
  try {
    const model = prisma.materialInwardRegister;
    const finalised = (qcResult) => model.count({ where: { qcResult, status: { in: QC_FINAL_STATUSES } } });
    const [awaiting, pendingResults, passed, failed, partial, onHold, awaitingRows, recentRows] = await Promise.all([
      model.count({ where: { status: 'QC_REQUESTED' } }),
      model.count({ where: { status: { in: ['QC_IN_REVIEW', 'QC_PENDING_APPROVAL'] } } }),
      finalised('PASSED'),
      finalised('FAILED'),
      finalised('PARTIAL'),
      model.count({ where: { status: 'ON_HOLD' } }),
      // Oldest request first - the lot that has waited longest is the one to pick up.
      model.findMany({
        where: { status: 'QC_REQUESTED' },
        orderBy: { qcRequestedAt: 'asc' },
        take: QC_STATS_LIST_SIZE,
        select: QC_STATS_SELECT,
      }),
      model.findMany({
        where: { qcFinishedAt: { not: null } },
        orderBy: { qcFinishedAt: 'desc' },
        take: QC_STATS_LIST_SIZE,
        select: QC_STATS_SELECT,
      }),
    ]);
    res.json({ counts: { awaiting, pendingResults, passed, failed, partial, onHold }, awaitingRows, recentRows });
  } catch (err) {
    console.error('material-inward qc-stats error:', err);
    res.status(500).json({ error: 'Failed to load QC stats' });
  }
});

// ── GET /api/material-inward ──────────────────────────────────────────
// The register. Rows are enriched with resolved user / unit / product names
// and the MIV number(s) that later drew this lot (matched on product + batch).
// GET /api/material-inward/register-report?fromDate&toDate
// The MIR register for a date range (by inward date) - data for the locked PDF.
router.get('/register-report', authenticate, authorize(...VIEW_ROLES), async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    const report = await buildMirRegister(prisma, { fromDate, toDate, applyDateFilter });
    res.json(report);
  } catch (err) {
    console.error('MIR register report error:', err);
    res.status(500).json({ error: 'Could not build the inward register' });
  }
});

router.get('/', authenticate, authorize(...VIEW_ROLES), async (req, res) => {
  try {
    const { status, fromDate, toDate, page, limit } = req.query;
    const { skip, take } = paginate(page, limit);
    const where = {};
    applyDateFilter(where, { fromDate, toDate }, 'inwardDate');
    if (status) where.status = status;
    // The register is shared across units: all unit managers (Units 1–5) see
    // every row, regardless of which unit it is bound for.

    const [rows, total] = await Promise.all([
      // Fetch window: newest receipts first. Final display order is by MIR number
      // (compareMirForList below) so a back-dated 10A lands right after 10.
      prisma.materialInwardRegister.findMany({ where, orderBy: [{ inwardDate: 'desc' }, { createdAt: 'desc' }], skip, take }),
      prisma.materialInwardRegister.count({ where }),
    ]);

    // ── Enrichment lookups (batched) ──
    const userIds = new Set();
    const unitIds = new Set();
    const productIds = new Set();
    const batchNos = new Set();
    const poIds = new Set();
    const poItemIds = new Set();
    const linkIds = new Set(); // failed ↔ replacement MIR cross-links
    rows.forEach((r) => {
      [r.createdById, r.qcRequestedById, r.qcReviewerId, r.qcWaivedById, r.qcApprovedById].forEach((id) => id && userIds.add(id));
      if (r.issuedToUnitId) unitIds.add(r.issuedToUnitId);
      if (r.productId) productIds.add(r.productId);
      if (r.batchNo) batchNos.add(r.batchNo);
      if (r.purchaseOrderId) poIds.add(r.purchaseOrderId);
      if (r.purchaseOrderItemId) poItemIds.add(r.purchaseOrderItemId);
      if (r.replacesInwardId) linkIds.add(r.replacesInwardId);
      if (r.replacedByInwardId) linkIds.add(r.replacedByInwardId);
    });

    const [users, units, products, mivItems, pos, poItems] = await Promise.all([
      userIds.size ? prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true, role: true } }) : [],
      unitIds.size ? prisma.unit.findMany({ where: { id: { in: [...unitIds] } }, select: { id: true, name: true, code: true } }) : [],
      productIds.size ? prisma.product.findMany({ where: { id: { in: [...productIds] } }, select: { id: true, name: true, sku: true, materialCode: true, unit: true, category: true, shelfLife: true, storageTemp: true, msdsUrl: true, masterDataComplete: true } }) : [],
      // Scoped by product, NOT by batch number alone. Batch numbers are typed in
      // by Stores, so the same string (a supplier lot, or plain "1") routinely
      // sits on receipts of completely unrelated materials. Keying on batchNo by
      // itself handed every one of those rows the union of all their MIVs, which
      // is why one MIR showed dozens and the same list repeated down the register.
      (batchNos.size && productIds.size) ? prisma.requestItem.findMany({
        where: { productId: { in: [...productIds] }, materialBatchNo: { not: null } },
        select: {
          materialBatchNo: true, qtyIssued: true, productId: true,
          request: { select: { requestNumber: true, unit: { select: { name: true, code: true } } } },
        },
      }) : [],
      poIds.size ? prisma.purchaseOrder.findMany({
        where: { id: { in: [...poIds] } },
        select: {
          id: true, orderNumber: true, poDocumentUrl: true,
          supplier: { select: { name: true, supplierAssessmentPdfUrl: true, vendorEvaluationPdfUrl: true } },
          purchaseRequest: { select: { id: true, requestNumber: true, materialSpecsPdfUrl: true, noteAttachments: { select: { url: true, name: true } }, items: { select: { specAttachmentUrl: true, specAttachmentName: true, productName: true, attachments: { select: { url: true, name: true } } } } } },
          sourceRequests: { select: { purchaseRequest: { select: { id: true, requestNumber: true, materialSpecsPdfUrl: true, noteAttachments: { select: { url: true, name: true } }, items: { select: { specAttachmentUrl: true, specAttachmentName: true, productName: true, attachments: { select: { url: true, name: true } } } } } } } },
        },
      }) : [],
      poItemIds.size ? prisma.purchaseOrderItem.findMany({ where: { id: { in: [...poItemIds] } }, select: { id: true, quantity: true } }) : [],
    ]);

    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
    const unitMap = Object.fromEntries(units.map((u) => [u.id, u]));
    const productMap = Object.fromEntries(products.map((p) => [p.id, p]));
    const poMap = Object.fromEntries(pos.map((p) => [p.id, p]));
    const poItemMap = Object.fromEntries(poItems.map((it) => [it.id, it]));

    // Cross-link rows: for a failed lot, its replacement MIR; for a replacement,
    // the failed lot it stands in for (with the NCR + failed-report details QC
    // needs to see while inspecting the replacement).
    const linkRows = linkIds.size
      ? await prisma.materialInwardRegister.findMany({
        where: { id: { in: [...linkIds] } },
        select: {
          id: true, mirNo: true, status: true, qcResult: true, itemDescription: true,
          qcReportNo: true, qcReportRemark: true, qcReport: true,
          ncrNo: true, ncrDocUrl: true, ncrDocName: true, ncrUploadedAt: true,
        },
      })
      : [];
    const linkMap = Object.fromEntries(linkRows.map((l) => [l.id, l]));

    // Reference documents QC views alongside the invoice: the signed PO PDF,
    // the supplier's assessment / vendor-evaluation forms, and each source PR's
    // material-spec PDFs. The T&C annexure is a static client asset (added there).
    const refDocsMap = {};
    pos.forEach((po) => {
      const docs = [];
      if (po.poDocumentUrl) docs.push({ label: 'Purchase Order (PO) PDF', url: po.poDocumentUrl });
      if (po.supplier?.supplierAssessmentPdfUrl) docs.push({ label: 'Supplier Assessment Form', url: po.supplier.supplierAssessmentPdfUrl });
      if (po.supplier?.vendorEvaluationPdfUrl) docs.push({ label: 'Vendor Evaluation Form', url: po.supplier.vendorEvaluationPdfUrl });
      const prs = [];
      const seen = new Set();
      if (po.purchaseRequest) prs.push(po.purchaseRequest);
      (po.sourceRequests || []).forEach((s) => { if (s.purchaseRequest) prs.push(s.purchaseRequest); });
      prs.forEach((pr) => {
        if (!pr || seen.has(pr.id)) return;
        seen.add(pr.id);
        if (pr.materialSpecsPdfUrl) docs.push({ label: `PR ${pr.requestNumber} - Material Specs`, url: pr.materialSpecsPdfUrl });
        (pr.items || []).forEach((it) => {
          // Prefer the multi-file attachments list; fall back to the legacy single spec.
          const specs = (it.attachments && it.attachments.length)
            ? it.attachments
            : (it.specAttachmentUrl ? [{ url: it.specAttachmentUrl, name: it.specAttachmentName }] : []);
          specs.forEach((s) => {
            docs.push({ label: `PR ${pr.requestNumber} - Spec: ${s.name || it.productName || 'attachment'}`, url: s.url });
          });
        });
        (pr.noteAttachments || []).forEach((n) => {
          docs.push({ label: `PR ${pr.requestNumber} - Note: ${n.name || 'attachment'}`, url: n.url });
        });
      });
      refDocsMap[po.id] = docs;
    });
    // "<productId>|<batchNo>" -> [{ mivNo, qty, unit }]
    //
    // RequestItem.materialBatchNo holds the FIFO-picked lots as a comma-joined
    // list ("B-1, B-2"), so split it and index each lot on its own - an exact
    // string compare also missed every issue that spanned more than one lot.
    const mivMap = {};
    const mivSeen = {}; // key -> mivNo -> entry; one chip per MIV, not per line
    mivItems.forEach((mi) => {
      if (!mi.productId) return;
      const mivNo = mi.request?.requestNumber || null;
      if (!mivNo) return;
      const batches = [...new Set(
        (mi.materialBatchNo || '').split(',').map((b) => b.trim()).filter(Boolean),
      )];
      if (!batches.length) return;
      // Per-lot quantity is only known when the line drew from a single lot.
      // Across several, the split lives nowhere structured (StockMovement stores
      // the same joined string), so report no quantity rather than charge the
      // whole issue to each lot and inflate the register's "issued" total.
      const qty = batches.length === 1 && mi.qtyIssued != null ? mi.qtyIssued : null;
      batches.forEach((batch) => {
        const key = `${mi.productId}|${batch}`;
        const seen = (mivSeen[key] = mivSeen[key] || {});
        // One MIV can carry several lines drawing the same lot. Show it once and
        // add the quantities up instead of repeating the number down the cell.
        if (seen[mivNo]) {
          if (qty != null) seen[mivNo].qty = (seen[mivNo].qty || 0) + qty;
          return;
        }
        const entry = {
          mivNo,
          qty,
          unit: mi.request?.unit ? `${mi.request.unit.name} (${mi.request.unit.code})` : null,
        };
        seen[mivNo] = entry;
        (mivMap[key] = mivMap[key] || []).push(entry);
      });
    });

    const decorated = rows.map((r) => ({
      ...r,
      createdBy: userMap[r.createdById] || null,
      qcRequestedBy: r.qcRequestedById ? userMap[r.qcRequestedById] || null : null,
      qcReviewer: r.qcReviewerId ? userMap[r.qcReviewerId] || null : null,
      qcWaivedBy: r.qcWaivedById ? userMap[r.qcWaivedById] || null : null,
      qcApprovedBy: r.qcApprovedById ? userMap[r.qcApprovedById] || null : null,
      issuedToUnit: r.issuedToUnitId ? unitMap[r.issuedToUnitId] || null : null,
      product: r.productId ? productMap[r.productId] || null : null,
      poNumber: r.purchaseOrderId ? (poMap[r.purchaseOrderId]?.orderNumber || null) : (r.manualPoNumber || null),
      orderedQty: r.purchaseOrderItemId ? (poItemMap[r.purchaseOrderItemId]?.quantity ?? null) : null,
      mivs: (r.batchNo && r.productId) ? (mivMap[`${r.productId}|${r.batchNo.trim()}`] || []) : [],
      refDocs: r.purchaseOrderId ? (refDocsMap[r.purchaseOrderId] || []) : [],
      // Replacement chain (NCR rejection → fresh inward).
      replacesInward: r.replacesInwardId ? (linkMap[r.replacesInwardId] || null) : null,
      replacedByInward: r.replacedByInwardId ? (linkMap[r.replacedByInwardId] || null) : null,
      // On hold: a material whose master data hasn't been added yet - Stores can't
      // inward it until a unit head / QC completes it. Tools & Fixtures and Hand
      // Tools bypass the master-data gate entirely.
      masterDataPending: (() => {
        const p = r.productId ? productMap[r.productId] : null;
        if (!p || r.inwardedAt) return false;
        if (isToolsAndFixtures(p, r) || isHandTools(p, r) || isMachinery(p, r)) return false;
        return p.masterDataComplete === false;
      })(),
      // Tools & Fixtures inwarded to a unit before QC - QC still pending. Scoped to
      // T&F only: Hand Tools are inwarded with no qcResult but never need QC.
      qcPending: isToolsAndFixtures(r.productId ? productMap[r.productId] : null, r) && !!(r.inwardedAt && !r.qcResult),
      isToolsAndFixtures: isToolsAndFixtures(r.productId ? productMap[r.productId] : null, r),
      isHandTools: isHandTools(r.productId ? productMap[r.productId] : null, r),
      isMachinery: isMachinery(r.productId ? productMap[r.productId] : null, r),
    }));

    // Order by MIR number so a back-dated 10A lands right after 10.
    decorated.sort(compareMirForList);

    res.json({ rows: decorated, total });
  } catch (err) {
    console.error('material-inward list error:', err);
    res.status(500).json({ error: 'Failed to load inward register' });
  }
});

// ── POST /api/material-inward ─────────────────────────────────────────
// Create a register row. With a PO it snapshots PR / supplier / item /
// issued-to; without one it's a direct / cash entry.
router.post('/', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const b = req.body || {};
    const docType = ['INVOICE', 'CASH_PURCHASE', 'DELIVERY_CHALLAN', 'GATE_PASS'].includes(b.docType) ? b.docType : 'INVOICE';

    const data = {
      inwardDate: b.inwardDate ? new Date(b.inwardDate) : new Date(),
      vehicleDetails: b.vehicleDetails?.trim() || null,
      docType,
      docNumber: b.docNumber?.trim() || null,
      documentDate: b.documentDate ? new Date(b.documentDate) : null,
      manufacturingDate: b.manufacturingDate ? new Date(b.manufacturingDate) : null,
      purchaseOrderId: b.purchaseOrderId || null,
      purchaseOrderItemId: b.purchaseOrderItemId || null,
      // Manual PO ref only when no real PO is linked (mutually exclusive).
      manualPoNumber: b.purchaseOrderId ? null : (b.manualPoNumber?.trim() || null),
      supplierName: b.supplierName?.trim() || null,
      prNumbers: b.prNumbers?.trim() || null,
      itemDescription: b.itemDescription?.trim() || null,
      uom: b.uom?.trim() || null,
      materialType: b.materialType?.trim() || null,
      qtyReceived: b.qtyReceived != null && b.qtyReceived !== '' ? Number(b.qtyReceived) : null,
      productId: b.productId || null,
      issuedToUnitId: b.issuedToUnitId || null,
      issuedToDept: b.issuedToDept?.trim() || null,
      issuedToLabel: b.issuedToLabel?.trim() || null,
      purpose: b.purpose?.trim() || null,
      batchNo: b.batchNo?.trim() || null,
      dateOfExpiry: b.dateOfExpiry ? new Date(b.dateOfExpiry) : null,
      createdById: req.user.id,
    };

    // When a PO is linked, (re)derive the trusted snapshot fields server-side.
    if (data.purchaseOrderId) {
      const po = await prisma.purchaseOrder.findUnique({ where: { id: data.purchaseOrderId }, include: PO_PICKER_INCLUDE });
      if (!po) return res.status(404).json({ error: 'Purchase order not found' });
      const item = (po.items || []).find((it) => it.id === data.purchaseOrderItemId);
      // Unit binding is per-line (a union line may span several units).
      const { prNumbers, issuedToUnitId, issuedToDept, issuedToLabel, indenterId, indenterName, unitAllocations } = issuedToForItem(po, item);
      data.supplierName = po.supplierName || data.supplierName;
      data.prNumbers = prNumbers || data.prNumbers;
      data.issuedToUnitId = issuedToUnitId;
      data.issuedToDept = issuedToDept;
      data.issuedToLabel = issuedToLabel;
      data.indenterId = indenterId;
      data.indenterName = indenterName;
      data.unitAllocations = unitAllocations;
      if (item) {
        data.itemDescription = item.productName;
        data.uom = item.productUnit;
        data.materialType = materialTypeForPoItem(po, item) || data.materialType;
        data.productId = item.productId || null;
        // The PO line may name a material deleted from Master Data since the
        // order was placed - point the receipt at its live twin / revived entry.
        if (data.productId) {
          const { product } = await resolveLineProduct(prisma, data.productId, {
            name: item.productName, unit: item.productUnit, category: data.materialType,
          });
          data.productId = product?.id || null;
        }
      }
    } else {
      // Direct / cash purchase - Stores chooses where the material is bound
      // (a unit or an owner department; required). Resolved + labelled
      // server-side so the assignment is trusted, mirroring the PO flow.
      const assigned = await resolveDirectIssuedTo(data, b, { allowCentral: !data.manualPoNumber });
      if (!assigned.ok) return res.status(400).json({ error: assigned.error });
      // A PO receipt snapshots its PR number(s) from the order above; a
      // hand-entered one has no order to read them off, so Stores types them.
      if (!data.prNumbers) return res.status(400).json({ error: PR_NUMBER_REQUIRED_ERROR });
      // Master-data gate: the material is a catalogue pick, never free text, and
      // its name / UOM / category are taken from there.
      if (!data.productId) return res.status(400).json({ error: MASTER_DATA_REQUIRED_ERROR });
      // A PR line raised before its material was deleted still carries the old
      // id - resolve it (live twin, or revived as "needs master data") instead
      // of refusing the receipt.
      const { product: prod } = await resolveLineProduct(prisma, data.productId, {
        name: data.itemDescription, unit: data.uom, category: data.materialType,
      });
      if (!prod) return res.status(400).json({ error: 'That material is no longer in Master Data. Pick it again from the catalogue.' });
      data.productId = prod.id;
      data.itemDescription = prod.name;
      data.uom = prod.unit || null;
      data.materialType = prod.category || null;
    }

    if (!data.itemDescription) return res.status(400).json({ error: 'Item description is required' });

    // Lot number - sequential per PO (Lot 1, 2, 3 … N). Each partial receipt
    // against the same PO gets the next lot. Direct/cash entries have no lot.
    if (data.purchaseOrderId) {
      const lotCount = await prisma.materialInwardRegister.count({ where: { purchaseOrderId: data.purchaseOrderId } });
      data.lotNo = lotCount + 1;
    }

    const row = await withDocRetry(async () => {
      const mirNo = await generateMirForDate(prisma, data.inwardDate);
      return prisma.materialInwardRegister.create({ data: { ...data, mirNo } });
    });

    res.status(201).json(row);
  } catch (err) {
    console.error('material-inward create error:', err);
    res.status(500).json({ error: 'Failed to create inward entry' });
  }
});

// ── POST /api/material-inward/bulk ────────────────────────────────────
// One delivery against a PO usually carries several lines (and a line may arrive
// in batches over time). Stores ticks the received lines + per-line qty/batch and
// this creates one register row per line - each its own MIR, lot, and QC track.
router.post('/bulk', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.purchaseOrderId) return res.status(400).json({ error: 'A purchase order is required' });
    const lines = Array.isArray(b.lines) ? b.lines.filter((l) => l && l.purchaseOrderItemId) : [];
    if (!lines.length) return res.status(400).json({ error: 'Select at least one material line' });

    const po = await prisma.purchaseOrder.findUnique({ where: { id: b.purchaseOrderId }, include: PO_PICKER_INCLUDE });
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const docType = ['INVOICE', 'CASH_PURCHASE', 'DELIVERY_CHALLAN', 'GATE_PASS'].includes(b.docType) ? b.docType : 'INVOICE';
    const header = {
      inwardDate: b.inwardDate ? new Date(b.inwardDate) : new Date(),
      vehicleDetails: b.vehicleDetails?.trim() || null,
      docType,
      docNumber: b.docNumber?.trim() || null,
      documentDate: b.documentDate ? new Date(b.documentDate) : null,
      purpose: b.purpose?.trim() || null,
    };

    // Lot numbers continue from however many lots this PO already has.
    let lot = await prisma.materialInwardRegister.count({ where: { purchaseOrderId: po.id } });
    const created = [];
    for (const ln of lines) {
      const item = (po.items || []).find((it) => it.id === ln.purchaseOrderItemId);
      if (!item) continue;
      const qty = ln.qtyReceived != null && ln.qtyReceived !== '' ? Number(ln.qtyReceived) : null;
      if (!qty || qty <= 0) return res.status(400).json({ error: `Enter a received quantity for ${item.productName}` });

      const { prNumbers, issuedToUnitId, issuedToDept, issuedToLabel, indenterId, indenterName, unitAllocations } = issuedToForItem(po, item);
      const { product: lineProduct } = await resolveLineProduct(prisma, item.productId, {
        name: item.productName, unit: item.productUnit, category: materialTypeForPoItem(po, item),
      });
      lot += 1;
      const row = await withDocRetry(async () => {
        const mirNo = await generateMirForDate(prisma, header.inwardDate);
        return prisma.materialInwardRegister.create({
          data: {
            ...header,
            purchaseOrderId: po.id,
            purchaseOrderItemId: item.id,
            supplierName: po.supplierName || null,
            prNumbers: prNumbers || null,
            itemDescription: item.productName,
            uom: item.productUnit,
            materialType: materialTypeForPoItem(po, item),
            qtyReceived: qty,
            productId: lineProduct?.id || null,
            issuedToUnitId, issuedToDept, issuedToLabel, indenterId, indenterName, unitAllocations,
            batchNo: ln.batchNo?.trim() || null,
            dateOfExpiry: ln.dateOfExpiry ? new Date(ln.dateOfExpiry) : null,
            manufacturingDate: ln.manufacturingDate ? new Date(ln.manufacturingDate) : null,
            lotNo: lot,
            createdById: req.user.id,
            mirNo,
          },
        });
      });
      created.push(row);
    }

    if (!created.length) return res.status(400).json({ error: 'No valid lines to record' });
    res.status(201).json({ rows: created, count: created.length });
  } catch (err) {
    console.error('material-inward bulk create error:', err);
    res.status(500).json({ error: 'Failed to create inward entries' });
  }
});

// ── POST /api/material-inward/cash-bulk ───────────────────────────────
// A cash purchase often brings several items from the same supplier on one
// invoice. Stores enters them together: one shared header (supplier / document /
// assign-to) plus a list of items, each with its own qty / batch / dates. All
// items become their own register row - each with its own QC track - but share a
// single MIR number (and a sub-lot index when there's more than one).
//
// Every item must be an EXISTING master-data material. Stores used to be able to
// type a brand-new item here and the catalogue entry was minted on the spot;
// that route is closed. Master data is added by Admin / QC / the unit managers
// (PRODUCT_CREATE_ROLES) and only then can it be received.
router.post('/cash-bulk', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const b = req.body || {};
    const rawItems = Array.isArray(b.items) ? b.items : [];
    const items = rawItems.filter((it) => it && (it.productId || (it.itemDescription || '').trim()));
    if (!items.length) return res.status(400).json({ error: 'Add at least one item' });

    // Validate quantities up front so a bad batch never burns a MIR number.
    for (const it of items) {
      const qty = it.qtyReceived != null && it.qtyReceived !== '' ? Number(it.qtyReceived) : null;
      if (!qty || qty <= 0) return res.status(400).json({ error: `Enter a received quantity for ${(it.itemDescription || '').trim() || 'each item'}` });
    }

    // Master-data gate: every line names a catalogue material, never free text.
    const unlisted = items.find((it) => !it.productId);
    if (unlisted) {
      const label = (unlisted.itemDescription || '').trim();
      return res.status(400).json({
        error: `${label ? `"${label}"` : 'One of the items'} is not in Master Data. Only materials that are already in Master Data can be received - ask Admin, QC or a unit manager to add it first.`,
      });
    }

    // A row pre-filled from an old PR line can carry a material deleted from
    // Master Data since - swap it for its live twin, or revive it as "needs
    // master data" (the inward hold then applies), rather than refusing it.
    // `resolvedIds` remembers old → new so the PR-line match below still holds.
    const resolvedIds = {};
    const resolveId = async (id, it = {}) => {
      if (!id) return id;
      if (!(id in resolvedIds)) {
        const { product } = await resolveLineProduct(prisma, id, {
          name: (it.itemDescription || '').trim(), unit: (it.uom || '').trim(), category: it.materialType || null,
        });
        resolvedIds[id] = product?.id || id;
      }
      return resolvedIds[id];
    };
    for (const it of items) it.productId = await resolveId(it.productId, it);

    // Resolve linked products once → trusted name / UOM / category snapshots.
    const productIds = [...new Set(items.map((it) => it.productId))];
    // isCustomerProperty rows are FIM plumbing, not catalogue materials - they
    // are invisible in the picker, so one arriving here means a stale or forged
    // id. Excluding them makes it fail as "not in Master Data" rather than
    // quietly receiving purchased stock against customer property.
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, isActive: true, isCustomerProperty: false },
      select: { id: true, name: true, unit: true, category: true },
    });
    const productMap = Object.fromEntries(products.map((p) => [p.id, p]));

    const gone = items.find((it) => !productMap[it.productId]);
    if (gone) {
      const label = (gone.itemDescription || '').trim();
      return res.status(400).json({
        error: `${label ? `"${label}"` : 'A material'} is no longer in Master Data. Pick it again from the catalogue.`,
      });
    }

    const docType = ['INVOICE', 'CASH_PURCHASE', 'DELIVERY_CHALLAN', 'GATE_PASS'].includes(b.docType) ? b.docType : 'CASH_PURCHASE';

    // Shared assign-to for the whole cash batch (a unit or an owner department;
    // required) - resolved + labelled server-side, mirroring the PO flow.
    const issuedTo = {};
    const assigned = await resolveDirectIssuedTo(issuedTo, b, { allowCentral: !(b.manualPoNumber || '').trim() });
    if (!assigned.ok) return res.status(400).json({ error: assigned.error });

    // Validate the linked cash purchase PR if provided.
    const cashPrId = b.cashPurchaseRequestId?.trim() || null;
    let cashPr = null;
    let cashPrItems = [];
    if (cashPrId) {
      cashPr = await prisma.purchaseRequest.findUnique({
        where: { id: cashPrId },
        select: {
          id: true, status: true, requestNumber: true, managerId: true, unitId: true,
          items: { select: { id: true, productId: true, productName: true, itemQuotationStatus: true, itemStatus: true } },
        },
      });
      if (!cashPr) return res.status(400).json({ error: 'Cash purchase PR not found' });
      cashPrItems = cashPr.items || [];
      // The PR as a whole no longer has to be CASH_PURCHASE: only SOME of its
      // lines may be cash while the rest run through quotation/PO as normal.
      const hasCashLine = cashPrItems.some((i) => i.itemQuotationStatus === 'CASH_PURCHASE');
      if (cashPr.status !== 'CASH_PURCHASE' && !hasCashLine) {
        return res.status(400).json({
          error: `PR ${cashPr.requestNumber} has no line marked for cash purchase. Purchase must mark the lines being bought over the counter first.`,
        });
      }

      // Each received line must name the PR line it settles, so only those close.
      // The link decides which line gets marked RECEIVED and credited, so it is
      // checked hard: it must be ON this PR, be a cash line, still be open, and
      // name the same material as the row. Without the last two checks, changing
      // the row's material after ticking would settle the wrong line (and credit
      // it with the wrong quantity), and a hand-made request could force a line
      // that is mid-PO onto the cash track.
      for (const it of items) {
        const linkId = typeof it.purchaseRequestItemId === 'string'
          ? it.purchaseRequestItemId.trim() || null
          : (it.purchaseRequestItemId || null);
        if (!linkId) continue;
        const prItem = cashPrItems.find((p) => p.id === linkId);
        if (!prItem) {
          return res.status(400).json({ error: `A received line points at a material that is not on PR ${cashPr.requestNumber}.` });
        }
        if (prItem.itemQuotationStatus !== 'CASH_PURCHASE') {
          return res.status(400).json({
            error: `"${prItem.productName}" is not marked for cash purchase on PR ${cashPr.requestNumber}. Purchase must mark that line first.`,
          });
        }
        if (prItem.itemStatus === 'RECEIVED') {
          return res.status(400).json({ error: `"${prItem.productName}" has already been received against PR ${cashPr.requestNumber}.` });
        }
        // Only enforced when the PR line names a catalogue material - a free-text
        // line (Tools & Fixtures) has no productId to compare against.
        const prLineProductId = await resolveId(prItem.productId, { itemDescription: prItem.productName });
        if (prLineProductId && it.productId && prLineProductId !== it.productId) {
          return res.status(400).json({
            error: `The material on this row does not match the PR line it is ticked against ("${prItem.productName}"). Untick that line and tick the right one.`,
          });
        }
      }
    }

    // The PR number is mandatory on a hand-entered receipt. A linked cash
    // purchase PR supplies it when Stores didn't type one.
    const prNumbers = b.prNumbers?.trim() || cashPr?.requestNumber || null;
    if (!prNumbers) return res.status(400).json({ error: PR_NUMBER_REQUIRED_ERROR });

    const header = {
      inwardDate: b.inwardDate ? new Date(b.inwardDate) : new Date(),
      vehicleDetails: b.vehicleDetails?.trim() || null,
      docType,
      docNumber: b.docNumber?.trim() || null,
      documentDate: b.documentDate ? new Date(b.documentDate) : null,
      // Existing PO not yet in the system - typed by hand, shared across items.
      manualPoNumber: b.manualPoNumber?.trim() || null,
      // The requisition behind the purchase - typed by hand, or taken from the
      // linked cash purchase PR. Required (see above).
      prNumbers,
      supplierName: b.supplierName?.trim() || null,
      purpose: b.purpose?.trim() || null,
      issuedToUnitId: issuedTo.issuedToUnitId,
      issuedToDept: issuedTo.issuedToDept,
      issuedToLabel: issuedTo.issuedToLabel,
      cashPurchaseRequestId: cashPrId,
    };

    // One MIR number shared across every item in this cash purchase. mirNo is not
    // unique, so there's no constraint to race on - generate it once and reuse it.
    // Date-aware: a back-dated cash purchase gets a letter-suffixed MIR.
    const mirNo = await generateMirForDate(prisma, header.inwardDate);
    const multi = items.length > 1;

    const created = [];
    let lot = 0;
    for (const it of items) {
      lot += 1;
      // Guaranteed by the master-data gate above; name / UOM / category are taken
      // from the catalogue, never from what the client sent, so the register can
      // never disagree with master data.
      const prod = productMap[it.productId];
      // The PR line this row settles (when the receipt is against a PR). Matched
      // on the explicit link the client sends, falling back to the PR's own cash
      // line for the same product so an older client still links correctly.
      const linkedPrItem = cashPr
        ? (cashPrItems.find((p) => p.id === it.purchaseRequestItemId)
          || cashPrItems.find((p) => p.productId && (resolvedIds[p.productId] || p.productId) === it.productId
            && p.itemQuotationStatus === 'CASH_PURCHASE' && p.itemStatus !== 'RECEIVED'))
        : null;

      const row = await prisma.materialInwardRegister.create({
        data: {
          ...header,
          mirNo,
          cashPurchaseRequestItemId: linkedPrItem?.id || null,
          // Sub-lot index so several items under one MIR stay distinguishable.
          lotNo: multi ? lot : null,
          itemDescription: prod.name,
          uom: (prod.unit || '').trim() || null,
          materialType: (prod.category || '').trim() || null,
          qtyReceived: Number(it.qtyReceived),
          productId: it.productId,
          batchNo: (it.batchNo || '').trim() || null,
          dateOfExpiry: it.dateOfExpiry ? new Date(it.dateOfExpiry) : null,
          manufacturingDate: it.manufacturingDate ? new Date(it.manufacturingDate) : null,
          createdById: req.user.id,
        },
      });
      created.push(row);
    }

    // Settle ONLY the PR lines this receipt actually covers. Closing the whole PR
    // here is what made a 10-line PR vanish when 2 cash items arrived.
    if (cashPr) {
      // Which PR lines did the store tick? Each created row carries its own link.
      const receivedItemIds = [...new Set(
        created.map((row) => row.cashPurchaseRequestItemId).filter(Boolean),
      )];

      await prisma.$transaction(async (tx) => {
        if (receivedItemIds.length > 0) {
          // Received, and credited with what came in - these lines are done.
          for (const row of created) {
            if (!row.cashPurchaseRequestItemId) continue;
            await tx.purchaseRequestItem.update({
              where: { id: row.cashPurchaseRequestItemId },
              data: {
                itemStatus: 'RECEIVED',
                itemQuotationStatus: 'CASH_PURCHASE',
                purchasedQty: { increment: Number(row.qtyReceived) || 0 },
              },
            });
          }
        }
        // Re-derive the PR from what is left. It closes only when nothing is
        // outstanding; otherwise it stays open for the lines still to come.
        await syncPRStatusAfterChange(tx, cashPr.id);
      });

      const after = await prisma.purchaseRequest.findUnique({
        where: { id: cashPr.id },
        select: {
          status: true,
          items: { select: { itemStatus: true, itemQuotationStatus: true } },
        },
      });
      const live = (after?.items || []).filter((i) => i.itemQuotationStatus !== 'CANCELLED');
      const settled = live.filter((i) => i.itemStatus === 'RECEIVED').length;
      const closed = after?.status === 'COMPLETED';

      await prisma.notification.create({
        data: {
          type: 'PURCHASE_REQUEST_APPROVED',
          title: closed
            ? `Cash Purchase PR received - ${cashPr.requestNumber}`
            : `Cash Purchase part-received - ${cashPr.requestNumber}`,
          message: closed
            ? `Material for PR ${cashPr.requestNumber} has been received at stores (MIR: ${mirNo}). Every line is now settled and the PR is closed.`
            : `${receivedItemIds.length || created.length} line(s) of PR ${cashPr.requestNumber} were received at stores as a cash purchase (MIR: ${mirNo}). ${settled} of ${live.length} line(s) are settled - the rest are still open.`,
          targetUserId: cashPr.managerId,
          sentById: req.user.id,
        },
      });
    }

    res.status(201).json({ rows: created, count: created.length, mirNo });
  } catch (err) {
    console.error('material-inward cash-bulk error:', err);
    res.status(500).json({ error: 'Failed to create inward entries' });
  }
});

// ── PATCH /api/material-inward/:id ────────────────────────────────────
// Edit row fields. Stores may edit any row; any other unit manager may edit the
// rows bound for their own unit. The inward date is never
// editable here (it's fixed at creation, and drives the MIR numbering). Metadata
// (vehicle / document / PO no. / item name / assign-to / supplier / purpose) is
// editable until the row is inwarded; the stock fields (qty / batch / expiry /
// mfg) stay draft-only so a QC'd or in-flight lot can't be silently re-quantified.
router.patch('/:id', authenticate, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (!canEditInwardRow(req.user, row)) return res.status(403).json({ error: 'Insufficient permissions' });
    if (row.status === 'INWARDED') return res.status(400).json({ error: 'Inwarded entries can no longer be edited' });
    const isDraft = row.status === 'DRAFT';

    const b = req.body || {};
    const patch = {};
    // ── Metadata - editable for any not-yet-inwarded row ──
    if (b.vehicleDetails !== undefined) patch.vehicleDetails = b.vehicleDetails?.trim() || null;
    if (b.docType && ['INVOICE', 'CASH_PURCHASE', 'DELIVERY_CHALLAN', 'GATE_PASS'].includes(b.docType)) patch.docType = b.docType;
    if (b.docNumber !== undefined) patch.docNumber = b.docNumber?.trim() || null;
    if (b.documentDate !== undefined) patch.documentDate = b.documentDate ? new Date(b.documentDate) : null;
    if (b.purpose !== undefined) patch.purpose = b.purpose?.trim() || null;
    // Item identity / source / assignment - only on non-system-PO rows (real PO
    // rows derive these from the PR and stay locked).
    if (!row.purchaseOrderId) {
      // The material itself is a master-data pick, not free text - the same rule
      // the create routes enforce. Changing it means pointing the row at another
      // catalogue material, and the name / UOM / category then come from there.
      // Re-typing a description was the one remaining way to smuggle a new item
      // into the catalogue (the inward step mints a product from the description
      // when a row has no product), so it is no longer editable on its own.
      if (b.productId !== undefined) {
        const nextProductId = b.productId || null;
        if (!nextProductId) {
          return res.status(400).json({ error: MASTER_DATA_REQUIRED_ERROR });
        }
        const prod = await prisma.product.findFirst({
          where: { id: nextProductId, isActive: true },
          select: { id: true, name: true, unit: true, category: true },
        });
        if (!prod) {
          return res.status(400).json({ error: 'That material is no longer in Master Data. Pick it again from the catalogue.' });
        }
        patch.productId = prod.id;
        patch.itemDescription = prod.name;
        patch.uom = prod.unit || null;
        patch.materialType = prod.category || null;
      } else if (b.itemDescription !== undefined && !row.productId) {
        // Legacy free-text row with nothing behind it: link it to a catalogue
        // material rather than editing the loose description.
        return res.status(400).json({ error: MASTER_DATA_REQUIRED_ERROR });
      }
      if (b.supplierName !== undefined) patch.supplierName = b.supplierName?.trim() || null;
      if (b.manualPoNumber !== undefined) patch.manualPoNumber = b.manualPoNumber?.trim() || null;
      // Mandatory on a hand-entered row - it can be corrected, never cleared.
      if (b.prNumbers !== undefined) {
        const pr = b.prNumbers?.trim() || null;
        if (!pr) return res.status(400).json({ error: PR_NUMBER_REQUIRED_ERROR });
        patch.prNumbers = pr;
      }
      // Re-resolve the unit/dept + label server-side from what was picked. An
      // owner is required here too, so a legacy row still sitting in the general
      // pool has to be assigned before any other edit to it will save.
      if (b.issuedToUnitId !== undefined || b.issuedToDept !== undefined || b.issuedToCentral !== undefined) {
        const manualPo = b.manualPoNumber !== undefined ? (b.manualPoNumber || '').trim() : row.manualPoNumber;
        const assigned = await resolveDirectIssuedTo(patch, b, { allowCentral: !manualPo });
        if (!assigned.ok) return res.status(400).json({ error: assigned.error });
      }
    }
    // ── Stock fields - draft-only ──
    if (isDraft) {
      if (b.qtyReceived !== undefined) patch.qtyReceived = b.qtyReceived === '' || b.qtyReceived == null ? null : Number(b.qtyReceived);
      if (b.batchNo !== undefined) patch.batchNo = b.batchNo?.trim() || null;
      if (b.dateOfExpiry !== undefined) patch.dateOfExpiry = b.dateOfExpiry ? new Date(b.dateOfExpiry) : null;
      if (b.manufacturingDate !== undefined) patch.manufacturingDate = b.manufacturingDate ? new Date(b.manufacturingDate) : null;
    }

    // Append the change set (field, from → to, who, when) to the row's edit log.
    const changes = diffInwardChanges(row, patch);
    if (changes.length) {
      const hist = Array.isArray(row.editHistory) ? [...row.editHistory] : [];
      hist.push({ at: new Date().toISOString(), byId: req.user.id, byName: req.user.name, byRole: req.user.role, changes });
      patch.editHistory = hist;
    }

    const updated = await prisma.materialInwardRegister.update({ where: { id: row.id }, data: patch });
    res.json(updated);
  } catch (err) {
    console.error('material-inward patch error:', err);
    res.status(500).json({ error: 'Failed to update entry' });
  }
});

// ── POST /api/material-inward/:id/documents ───────────────────────────
// Stores uploads supporting documents (invoice / DC / test report / COA …) -
// the same papers that used to be attached at "goods arrived". PDF or image.
router.post('/:id/documents', authenticate, requireInwardWrite, qcDocsUpload.array('documents', 10), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files uploaded' });

    // Optional per-file label(s); falls back to a single shared label or filename.
    let labels = req.body?.labels;
    if (typeof labels === 'string') { try { labels = JSON.parse(labels); } catch { labels = null; } }
    const sharedLabel = (req.body?.label || '').trim();

    const existing = Array.isArray(row.documents) ? row.documents : [];
    const added = files.map((file, i) => ({
      label: (Array.isArray(labels) ? labels[i] : null) || sharedLabel || file.originalname || 'Document',
      name: file.originalname || file.filename,
      url: publicUrlFor('qc-docs', file.filename),
      uploadedAt: new Date().toISOString(),
      uploadedById: req.user.id,
    }));

    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: { documents: [...existing, ...added] },
    });
    res.json(updated);
  } catch (err) {
    console.error('material-inward documents error:', err);
    res.status(500).json({ error: 'Failed to upload documents' });
  }
});

// ── DELETE /api/material-inward/:id/documents/:index ──────────────────
router.delete('/:id/documents/:index', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    const docs = Array.isArray(row.documents) ? [...row.documents] : [];
    const idx = parseInt(req.params.index, 10);
    if (Number.isNaN(idx) || idx < 0 || idx >= docs.length) return res.status(400).json({ error: 'Invalid document index' });
    docs.splice(idx, 1);
    const updated = await prisma.materialInwardRegister.update({ where: { id: row.id }, data: { documents: docs } });
    res.json(updated);
  } catch (err) {
    console.error('material-inward document delete error:', err);
    res.status(500).json({ error: 'Failed to remove document' });
  }
});

// Documents Stores can ask QC to verify (also pre-check the QC report checklist).
const DOC_REQUIREMENTS = ['Test Report', 'COC', 'COA', '3rd Party / Customer Clearance'];

// ── GET /api/material-inward/:id/iir-auto ─────────────────────────────
// The auto / locked Inward-Inspection-Request fields (rows 1–11) for the form.
// Stores opens the request form → these come pre-filled and read-only. QC also
// reads them to auto-fill the inspection report's "Qty as per PR" / "Qty ordered".
router.get('/:id/iir-auto', authenticate, authorize(...VIEW_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    const iir = await buildIirAuto(row);
    res.json({ iir });
  } catch (err) {
    console.error('iir-auto error:', err);
    res.status(500).json({ error: 'Failed to load inspection-request details' });
  }
});

// ── POST /api/material-inward/:id/request-qc ──────────────────────────
// Stores hands the lot to QC. The ION No. is auto-generated and rows 1–11 are
// re-derived server-side (locked); Stores only supplies rows 12–16, the remark,
// and which documents QC must verify.
router.post('/:id/request-qc', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    // Tools & Fixtures may have been inwarded before QC (deferred). Such a lot is
    // already in stock (inwardedAt set) but still needs its QC - allow requesting it.
    const deferredQcPending = !!(row.inwardedAt && !row.qcResult);
    // QC_NOT_REQUIRED is included so a waiver can be undone: Stores sends the lot
    // back into the normal inspection flow and the waiver fields are cleared below.
    if (!['DRAFT', 'QC_REQUESTED', 'QC_NOT_REQUIRED'].includes(row.status) && !deferredQcPending) {
      return res.status(400).json({ error: 'QC has already been taken up for this entry' });
    }

    const rq = req.body?.qcRequest || {};
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    // Locked rows 1–11 are re-derived from the PR/PO chain - never trusted from
    // the client. The ION No. (row 0) is auto-generated below.
    const auto = await buildIirAuto(row);
    // Documents Stores selected for QC to verify (whitelist).
    const docsRequired = Array.isArray(req.body?.docsRequired)
      ? req.body.docsRequired.filter((d) => DOC_REQUIREMENTS.includes(d))
      : [];

    const qcRequest = {
      requestedAt: new Date().toISOString(),
      // Auto / locked (rows 0–11):
      ...auto,
      // Stores-editable (rows 12–16):
      dcNo: str(rq.dcNo),
      gatePassNo: str(rq.gatePassNo),
      gatePassType: str(rq.gatePassType),
      probableReturnDate: str(rq.probableReturnDate),
      materialReceiptDate: str(rq.materialReceiptDate) || fmtDMY(row.inwardDate),
      storesRemark: str(rq.storesRemark),
      // Documents QC must verify → pre-checks the report checklist.
      docsRequired,
    };
    // Qty-as-per-PR (row 03) & qty-ordered (row 08): locked auto values for a
    // system PO; Stores-entered for a manual / existing-PO entry (no system chain
    // to derive them from).
    if (!row.purchaseOrderId) {
      if (rq.qtyAsPerPR !== undefined) qcRequest.qtyAsPerPR = str(rq.qtyAsPerPR);
      if (rq.qtyOrdered !== undefined) qcRequest.qtyOrdered = str(rq.qtyOrdered);
    }

    // Generate the ION No. once (kept across re-requests). withDocRetry handles
    // the unique-constraint race on ionNo.
    const updated = await withDocRetry(async () => {
      const ionNo = row.ionNo || await generateSequentialNumber(prisma, 'IION');
      qcRequest.ionNoDate = `${ionNo}  ·  ${fmtDMY(row.qcRequestedAt || new Date())}`;
      return prisma.materialInwardRegister.update({
        where: { id: row.id },
        data: {
          status: 'QC_REQUESTED',
          ionNo,
          qcRequestedAt: new Date(),
          qcRequestedById: req.user.id,
          qcRequestNote: str(req.body?.qcRequestNote) || qcRequest.storesRemark,
          qcDocRequirement: docsRequired.join(', ') || null,
          qcRequest,
          // Any earlier "QC not required" call is undone by sending the lot to QC.
          qcWaived: false,
          qcWaivedAt: null,
          qcWaivedById: null,
          qcWaivedReason: null,
        },
      });
    });
    // QC is told to pick the lot up; the concerned manager(s) and Admin are told
    // the material is sitting at QC and reminded they can waive the inspection if
    // this item does not need one (the "QC Not Required" action on the register).
    const item = row.itemDescription || row.mirNo;
    const docSuffix = row.docNumber ? ` (${row.docNumber})` : '';
    const notes = [{
      type: 'INWARD_QC_REQUEST',
      title: `QC requested: ${item}`,
      message: `${req.user.name} requested QC for inward ${row.mirNo}${docSuffix}. Open the Inward register to take the review, or click “QC Not Required” if this material needs no inspection.`,
      targetRole: 'QC',
      sentById: req.user.id,
    }];
    const atQcMsg = `${item} (inward ${row.mirNo}${docSuffix}${row.qtyReceived != null ? `, qty ${row.qtyReceived}${row.uom ? ` ${row.uom}` : ''}` : ''}) is now at QC for inspection. If this material does not need any QC, open the Inward Material Register and click “QC Not Required” - it will move straight to the inward step.`;
    const managerIds = await concernedManagerIds(row);
    managerIds.forEach((id) => notes.push({
      type: 'INWARD_QC_REQUEST',
      title: `Material at QC: ${item}`,
      message: atQcMsg,
      targetUserId: id,
      sentById: req.user.id,
    }));
    notes.push({
      type: 'INWARD_QC_REQUEST',
      title: `Material at QC: ${item}`,
      message: atQcMsg,
      targetRole: 'ADMIN',
      sentById: req.user.id,
    });
    await prisma.notification.createMany({ data: notes });
    res.json(updated);
  } catch (err) {
    console.error('request-qc error:', err);
    res.status(500).json({ error: 'Failed to request QC' });
  }
});

// ── POST /api/material-inward/:id/take-review ─────────────────────────
// QC claims the lot for review.
router.post('/:id/take-review', authenticate, authorize(...QC_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.status !== 'QC_REQUESTED') return res.status(400).json({ error: 'This entry is not awaiting QC review' });
    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: { status: 'QC_IN_REVIEW', qcReviewerId: req.user.id, qcReviewStartedAt: new Date() },
    });
    res.json(updated);
  } catch (err) {
    console.error('take-review error:', err);
    res.status(500).json({ error: 'Failed to take review' });
  }
});

// ── POST /api/material-inward/:id/qc-not-required ─────────────────────
// Waive the inspection. Not every receipt needs QC - standard consumables,
// stationery, a re-order of a proven part. QC, the concerned unit manager, or an
// Admin marks the lot "QC not required" and it skips straight to the inward step
// (Stores can then inward it; the master-data gate still applies). A meaningful
// reason is mandatory - this is a documented bypass of an inspection, so the
// register has to say why. The round is archived to qcHistory for the audit trail.
router.post('/:id/qc-not-required', authenticate, authorize(...QC_WAIVE_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.inwardedAt) return res.status(400).json({ error: 'This entry has already been inwarded' });
    if (!QC_WAIVABLE_STATUSES.includes(row.status)) {
      return res.status(400).json({
        error: row.status === 'QC_NOT_REQUIRED'
          ? 'QC has already been marked not required for this entry'
          : 'QC has already been completed for this entry - it can no longer be waived',
      });
    }

    const check = validateReason(req.body?.reason, { minLength: 12, minWords: 2, fieldLabel: 'reason' });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const reason = check.cleaned;

    // Archive the waived round alongside real inspection rounds so the lot's QC
    // history reads end-to-end (round 1 waived, round 2 inspected after a resend …).
    const history = Array.isArray(row.qcHistory) ? [...row.qcHistory] : [];
    history.push({
      round: row.qcRound || 1,
      result: 'NOT_REQUIRED',
      reportNo: null,
      remark: reason,
      reviewerId: req.user.id,
      reviewerName: req.user.name,
      reviewerRole: req.user.role,
      finishedAt: new Date().toISOString(),
    });

    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: {
        status: 'QC_NOT_REQUIRED',
        qcWaived: true,
        qcWaivedAt: new Date(),
        qcWaivedById: req.user.id,
        qcWaivedReason: reason,
        // No inspection happened: leave the result/qty/report columns empty so a
        // waived lot is never mistaken for a passed one.
        qcResult: null,
        qcReviewerId: null,
        qcReviewStartedAt: null,
        qcHistory: history,
      },
    });

    // Stores is the actor on the next step, so it always gets told. QC is told when
    // someone else waived (so it stops expecting the lot), and the concerned
    // manager(s) + Admin are kept in the loop on who cleared it and why.
    const item = row.itemDescription || row.mirNo;
    const msg = `${req.user.name} marked QC NOT REQUIRED for inward ${row.mirNo}${row.docNumber ? ` (${row.docNumber})` : ''} - ${reason}. Stores can inward it directly.`;
    const notes = [{
      type: 'INWARD_QC_NOT_REQUIRED',
      title: `QC not required: ${item}`,
      message: msg,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    }];
    if (!QC_ROLES.includes(req.user.role)) {
      notes.push({
        type: 'INWARD_QC_NOT_REQUIRED', title: `QC not required: ${item}`, message: msg, targetRole: 'QC', sentById: req.user.id,
      });
    }
    if (req.user.role !== 'ADMIN') {
      notes.push({
        type: 'INWARD_QC_NOT_REQUIRED', title: `QC not required: ${item}`, message: msg, targetRole: 'ADMIN', sentById: req.user.id,
      });
    }
    const managerIds = await concernedManagerIds(row);
    managerIds.filter((id) => id !== req.user.id).forEach((id) => notes.push({
      type: 'INWARD_QC_NOT_REQUIRED', title: `QC not required: ${item}`, message: msg, targetUserId: id, sentById: req.user.id,
    }));
    await prisma.notification.createMany({ data: notes });

    res.json(updated);
  } catch (err) {
    console.error('qc-not-required error:', err);
    res.status(500).json({ error: 'Failed to mark QC not required' });
  }
});

// Everyone who has to hear that an inspection is FINAL: Stores (the lot is now
// theirs to inward, or not), plus the NCR escalation when it was rejected.
//
// Deliberately one function, called from two places - straight from
// /finish-review when QC or Admin did the review themselves, and from
// /approve-review once QC signs off a review carried out by an inspection-only
// operator. Nobody downstream can tell the two apart, and an unapproved result
// never reaches them.
//
// `inspector` is who actually inspected; `approver` is set only on the sign-off
// path so the message can name both.
async function notifyReviewOutcome(row, {
  qcResult, remark, holdReason, onHold, deferred, inspector, approver = null, sentById,
}) {
  const item = row.itemDescription || row.mirNo;
  const resultLabel = qcResult === 'ON_HOLD' ? 'on hold' : qcResult.toLowerCase();
  const approvedSuffix = approver ? ` Approved by ${approver.name} (QC).` : '';

  let message;
  if (onHold) {
    message = `${inspector.name} placed inward ${row.mirNo} on hold - ${holdReason}. Address it and resend to QC.`;
  } else if (deferred) {
    message = qcResult === 'FAILED'
      ? `${inspector.name} finished deferred QC for ${row.mirNo} - FAILED.${approvedSuffix} This Tools & Fixtures lot is already with ${row.issuedToLabel || 'the unit'}; it is flagged QC-failed (stock not auto-removed). Decide on disposition.`
      : `${inspector.name} finished deferred QC for ${row.mirNo} - ${qcResult}.${approvedSuffix} The lot is already in the unit's stock.`;
  } else {
    message = `${inspector.name} finished QC for inward ${row.mirNo} - ${qcResult}.${approvedSuffix} ${qcResult === 'FAILED' ? 'Material rejected.' : 'Ready to inward into stores.'}`;
  }

  const notes = [{
    type: onHold ? 'INWARD_QC_HOLD' : (deferred && qcResult === 'FAILED' ? 'INWARD_TF_QC_FAILED' : (qcResult === 'FAILED' ? 'INWARD_QC_FAILED' : 'INWARD_QC_DONE')),
    title: `QC ${resultLabel}: ${item}`,
    message,
    targetRole: 'STORE_MANAGER',
    sentById,
  }];

  // A normal (non-deferred) QC rejection is an NCR event: alert the owning unit's
  // manager(s), the admins, and the purchase team so a replacement is arranged.
  if (qcResult === 'FAILED' && !deferred && !onHold) {
    const ncrTitle = `QC FAILED / NCR: ${item}`;
    const ncrMsg = `${inspector.name} rejected inward ${row.mirNo} at QC - ${remark}.${approvedSuffix}${row.ncrNo || row.ncrDocUrl ? ` NCR ${row.ncrNo || 'raised'}.` : ''} Stores must record the replacement material against this MIR.`;
    ['ADMIN', 'PURCHASE_OFFICER'].forEach((roleT) => notes.push({
      type: 'INWARD_QC_FAILED', title: ncrTitle, message: ncrMsg, targetRole: roleT, sentById,
    }));
    if (row.issuedToUnitId) {
      const mgrs = await prisma.user.findMany({ where: { role: 'MANAGER', unitId: row.issuedToUnitId, isActive: true }, select: { id: true } });
      mgrs.forEach((m) => notes.push({ type: 'INWARD_QC_FAILED', title: ncrTitle, message: ncrMsg, targetUserId: m.id, sentById }));
    }
  }
  await prisma.notification.createMany({ data: notes });

  // Deferred-QC failure also flags the owning unit's manager directly (no reversal).
  if (deferred && qcResult === 'FAILED' && row.issuedToUnitId) {
    const mgr = await prisma.user.findFirst({ where: { role: 'MANAGER', unitId: row.issuedToUnitId, isActive: true }, select: { id: true } });
    if (mgr) {
      await prisma.notification.create({
        data: {
          type: 'INWARD_TF_QC_FAILED',
          title: `QC failed (post-inward): ${item}`,
          message: `Deferred QC failed for ${row.mirNo} - ${remark}.${approvedSuffix} The stock is already in your unit and is flagged QC-failed. Decide on disposition.`,
          targetUserId: mgr.id,
          sentById,
        },
      }).catch(() => {});
    }
  }
}

// How an inspection-only operator is named in the approval notifications.
const OPERATOR_LABEL = { INWARD_QC: 'Inward QC', IN_PROCESS_QC: 'In-Process QC' };

// ── POST /api/material-inward/:id/finish-review ───────────────────────
// QC files the inspection outcome + report remark.
router.post('/:id/finish-review', authenticate, authorize(...QC_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.status !== 'QC_IN_REVIEW') return res.status(400).json({ error: 'Take the review before finishing it' });

    const b = req.body || {};
    // Outcome of the round: pass / partial / fail (rejected) / on-hold (re-inspect).
    const qcResult = ['PASSED', 'PARTIAL', 'FAILED', 'ON_HOLD'].includes(b.qcResult) ? b.qcResult : null;
    if (!qcResult) return res.status(400).json({ error: 'Select a QC result (Passed / Partial / Failed / On Hold)' });
    if (!b.qcReportRemark?.trim()) return res.status(400).json({ error: 'A report remark is required to finish the review' });
    const onHold = qcResult === 'ON_HOLD';
    if (onHold && !b.holdReason?.trim()) return res.status(400).json({ error: 'A hold reason is required to place the lot on hold' });

    // The Inward Inspection No. is owned by QC - required, but auto-issued if QC
    // leaves it blank so every inspected lot always carries one.
    const reportNo = b.qcReportNo?.trim() || await withDocRetry(() => generateSequentialNumber(prisma, 'IR'));

    // The complete inward-inspection report (IIR). Whitelisted so the client
    // can't stuff arbitrary keys; everything is plain text / array.
    const rep = b.qcReport || {};
    const num = (v) => (v != null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);
    const qcReport = {
      reportDate: rep.reportDate || null,
      inspectionLocation: rep.inspectionLocation?.trim?.() || null,
      reportReferenceNo: rep.reportReferenceNo?.trim?.() || null,
      materialDescription: rep.materialDescription?.trim?.() || null,
      materialCategory: rep.materialCategory?.trim?.() || null,
      documentTypes: Array.isArray(rep.documentTypes) ? rep.documentTypes : [],
      dimInspectionSupplier: !!rep.dimInspectionSupplier,
      dimInspectionRaps: !!rep.dimInspectionRaps,
      packingCondition: rep.packingCondition?.trim?.() || null,
      packingDamageNotes: rep.packingDamageNotes?.trim?.() || null,
      dateOfManufacturing: rep.dateOfManufacturing || null,
      tappedHolesCondition: rep.tappedHolesCondition?.trim?.() || null,
      qtyAsPerPR: num(rep.qtyAsPerPR),
      qtyOrdered: num(rep.qtyOrdered),
      rejectionReason: rep.rejectionReason?.trim?.() || null,
    };

    // An inspection carried out by an inspection-only operator is not final on its
    // own - it parks at QC_PENDING_APPROVAL for QC to sign off, so Stores cannot
    // inward the lot and the NCR chain stays quiet until then. A hold is exempt: it
    // releases no material, it only sends the lot round for re-inspection.
    const needsApproval = QC_OPERATOR_ROLES.includes(req.user.role) && !onHold;

    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: {
        // On hold → ON_HOLD (re-inspectable). Otherwise the review is done, or
        // waiting on QC's signature when an operator filed it.
        status: onHold ? 'ON_HOLD' : (needsApproval ? 'QC_PENDING_APPROVAL' : 'QC_DONE'),
        // A fresh outcome clears any earlier sign-off on this row.
        qcApprovedById: null,
        qcApprovedAt: null,
        qcApprovalRemark: null,
        qcResult,
        qtyAccepted: onHold ? null : (b.qtyAccepted != null && b.qtyAccepted !== '' ? Number(b.qtyAccepted) : null),
        qtyRejected: b.qtyRejected != null && b.qtyRejected !== '' ? Number(b.qtyRejected) : null,
        qtyHeld: onHold ? (b.qtyHeld != null && b.qtyHeld !== '' ? Number(b.qtyHeld) : (row.qtyReceived ?? null)) : null,
        qcReportNo: reportNo,
        qcReportRemark: b.qcReportRemark.trim(),
        qcReport,
        holdReason: onHold ? b.holdReason.trim() : null,
        ...(onHold ? { holdCount: { increment: 1 } } : {}),
        qcFinishedAt: new Date(),
      },
    });
    // Deferred QC: a Tools & Fixtures lot inwarded to the unit before QC. The stock
    // is already in place, so the outcome is informational - a failure is flagged
    // (no auto-reversal), not a rejection that blocks inward.
    const deferred = !!row.inwardedAt;

    // Waiting on QC's signature: only QC is told. Stores and the NCR chain hear
    // nothing yet, so nobody acts on a result that is not signed off.
    if (needsApproval) {
      await prisma.notification.create({
        data: {
          type: 'INWARD_QC_REQUEST',
          title: `Approve inspection: ${row.itemDescription || row.mirNo}`,
          message: `${req.user.name} (${OPERATOR_LABEL[req.user.role] || req.user.role}) finished the inspection of inward ${row.mirNo} - ${qcResult}. Open the Inward register to approve it or send it back for re-inspection. Stores cannot inward this lot until you approve it.`,
          targetRole: 'QC',
          sentById: req.user.id,
        },
      });
      return res.json(updated);
    }

    await notifyReviewOutcome(row, {
      qcResult,
      remark: b.qcReportRemark.trim(),
      holdReason: onHold ? b.holdReason.trim() : null,
      onHold,
      deferred,
      inspector: req.user,
      sentById: req.user.id,
    });
    res.json(updated);
  } catch (err) {
    console.error('finish-review error:', err);
    res.status(500).json({ error: 'Failed to finish review' });
  }
});

// ── POST /api/material-inward/:id/approve-review ──────────────────────
// QC (or Admin) signs off an inspection carried out by an inspection-only
// operator. This is the moment the result becomes final: the lot moves to QC_DONE
// (so Stores can inward it, subject to the usual result / master-data gates) and
// the Stores + NCR notifications fire for the first time.
router.post('/:id/approve-review', authenticate, authorize(...QC_APPROVE_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.status !== 'QC_PENDING_APPROVAL') {
      return res.status(400).json({ error: 'This inspection is not waiting for approval' });
    }

    const remark = req.body?.remark?.trim() || null;
    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: {
        status: 'QC_DONE',
        qcApprovedById: req.user.id,
        qcApprovedAt: new Date(),
        qcApprovalRemark: remark,
      },
    });

    // The inspector, so the notifications name whoever actually did the review.
    const inspector = row.qcReviewerId
      ? await prisma.user.findUnique({ where: { id: row.qcReviewerId }, select: { id: true, name: true, role: true } })
      : null;

    await notifyReviewOutcome(row, {
      qcResult: row.qcResult,
      remark: row.qcReportRemark || '',
      holdReason: null,
      onHold: false,
      deferred: !!row.inwardedAt,
      inspector: inspector || { name: 'QC' },
      approver: req.user,
      sentById: req.user.id,
    });

    // Tell the operator their inspection cleared.
    if (inspector && inspector.id !== req.user.id) {
      await prisma.notification.create({
        data: {
          type: 'INWARD_QC_DONE',
          title: `Inspection approved: ${row.itemDescription || row.mirNo}`,
          message: `${req.user.name} approved your ${row.qcResult} inspection of inward ${row.mirNo}${remark ? ` - ${remark}` : ''}. It is now with Stores.`,
          targetUserId: inspector.id,
          sentById: req.user.id,
        },
      }).catch(() => {});
    }

    res.json(updated);
  } catch (err) {
    console.error('approve-review error:', err);
    res.status(500).json({ error: 'Failed to approve the inspection' });
  }
});

// ── POST /api/material-inward/:id/reject-review ───────────────────────
// QC disagrees with an operator's inspection and sends it back. The round is
// archived into qcHistory exactly like a re-inspection, then the row resets to
// QC_REQUESTED so the lot can be taken up and inspected afresh. A reason is
// mandatory - the operator has to know what to redo.
router.post('/:id/reject-review', authenticate, authorize(...QC_APPROVE_ROLES), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.status !== 'QC_PENDING_APPROVAL') {
      return res.status(400).json({ error: 'This inspection is not waiting for approval' });
    }
    const check = validateReason(req.body?.reason, { minLength: 12, minWords: 2, fieldLabel: 'reason' });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const reason = check.cleaned;

    // Archive the rejected round so nothing is lost across the re-inspection.
    const history = Array.isArray(row.qcHistory) ? [...row.qcHistory] : [];
    history.push({
      round: row.qcRound || 1,
      result: row.qcResult || null,
      reportNo: row.qcReportNo || null,
      remark: row.qcReportRemark || null,
      reviewerId: row.qcReviewerId || null,
      finishedAt: row.qcFinishedAt || null,
      qtyAccepted: row.qtyAccepted ?? null,
      qtyRejected: row.qtyRejected ?? null,
      sentBackById: req.user.id,
      sentBackAt: new Date(),
      sentBackReason: reason,
    });

    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: {
        status: 'QC_REQUESTED',
        qcHistory: history,
        qcRound: (row.qcRound || 1) + 1,
        // Clear the round that was rejected - the next inspection starts clean.
        qcReviewerId: null,
        qcReviewStartedAt: null,
        qcResult: null,
        qtyAccepted: null,
        qtyRejected: null,
        qtyHeld: null,
        qcReportRemark: null,
        qcReport: null,
        qcFinishedAt: null,
        qcApprovalRemark: reason,
        qcApprovedById: null,
        qcApprovedAt: null,
      },
    });

    const notes = [];
    if (row.qcReviewerId) {
      notes.push({
        type: 'INWARD_QC_REQUEST',
        title: `Inspection sent back: ${row.itemDescription || row.mirNo}`,
        message: `${req.user.name} sent your inspection of inward ${row.mirNo} back for re-inspection - ${reason}. Take the review again on the Inward register.`,
        targetUserId: row.qcReviewerId,
        sentById: req.user.id,
      });
    }
    notes.push({
      type: 'INWARD_QC_REQUEST',
      title: `Re-inspection needed: ${row.itemDescription || row.mirNo}`,
      message: `${req.user.name} rejected the filed inspection for inward ${row.mirNo} - ${reason}. The lot is back in the QC queue; it cannot be inwarded until a fresh review is approved.`,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });
    await prisma.notification.createMany({ data: notes });

    res.json(updated);
  } catch (err) {
    console.error('reject-review error:', err);
    res.status(500).json({ error: 'Failed to send the inspection back' });
  }
});

// ── POST /api/material-inward/:id/ncr ─────────────────────────────────
// QC attaches the Non-Conformance Report (NCR) for a lot it is rejecting. Called
// from the review screen right before filing a FAILED outcome. PDF or image.
router.post('/:id/ncr', authenticate, authorize(...QC_ROLES), qcDocsUpload.single('ncrDoc'), async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    const data = {};
    if (req.body?.ncrNo !== undefined) data.ncrNo = req.body.ncrNo?.trim() || null;
    if (req.file) {
      data.ncrDocUrl = publicUrlFor('qc-docs', req.file.filename);
      data.ncrDocName = req.file.originalname || req.file.filename;
      data.ncrUploadedAt = new Date();
    }
    if (data.ncrDocUrl === undefined && data.ncrNo === undefined) {
      return res.status(400).json({ error: 'Provide an NCR number or document' });
    }
    const updated = await prisma.materialInwardRegister.update({ where: { id: row.id }, data });
    res.json(updated);
  } catch (err) {
    console.error('inward ncr error:', err);
    res.status(500).json({ error: 'Failed to attach NCR' });
  }
});

// ── POST /api/material-inward/:id/resend-qc ───────────────────────────
// Re-inspection. A held lot (or a finished review that failed / was partial) can
// be sent back to QC once the issue is addressed. The completed round is archived
// into qcHistory, then the row resets to QC_REQUESTED for a fresh round.
router.post('/:id/resend-qc', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    const canResend = row.status === 'ON_HOLD'
      || (row.status === 'QC_DONE' && ['FAILED', 'PARTIAL'].includes(row.qcResult));
    if (!canResend) {
      return res.status(400).json({ error: 'Only held lots or failed/partial reviews can be resent to QC' });
    }

    // Archive the round that just finished so re-inspections keep full history.
    const history = Array.isArray(row.qcHistory) ? [...row.qcHistory] : [];
    history.push({
      round: row.qcRound || 1,
      result: row.qcResult || null,
      reportNo: row.qcReportNo || null,
      remark: row.qcReportRemark || null,
      holdReason: row.holdReason || null,
      qtyAccepted: row.qtyAccepted ?? null,
      qtyRejected: row.qtyRejected ?? null,
      qtyHeld: row.qtyHeld ?? null,
      reviewerId: row.qcReviewerId || null,
      finishedAt: row.qcFinishedAt ? row.qcFinishedAt.toISOString() : null,
      report: row.qcReport || null,
      resentAt: new Date().toISOString(),
      resentById: req.user.id,
    });

    const note = req.body?.note?.trim() || null;
    const updated = await prisma.materialInwardRegister.update({
      where: { id: row.id },
      data: {
        status: 'QC_REQUESTED',
        qcRound: (row.qcRound || 1) + 1,
        qcHistory: history,
        qcRequestedAt: new Date(),
        qcRequestedById: req.user.id,
        qcRequestNote: note || row.qcRequestNote,
        // Reset the current-round review fields so QC files a fresh outcome.
        qcReviewerId: null,
        qcReviewStartedAt: null,
        qcResult: null,
        qtyAccepted: null,
        qtyRejected: null,
        qtyHeld: null,
        qcReportNo: null,
        qcReportRemark: null,
        qcReport: null,
        qcFinishedAt: null,
        holdReason: null,
      },
    });
    await prisma.notification.create({
      data: {
        type: 'INWARD_QC_REQUEST',
        title: `Re-inspection: ${row.itemDescription || row.mirNo}`,
        message: `${req.user.name} resent inward ${row.mirNo} to QC for re-inspection${note ? ` - ${note}` : ''}.`,
        targetRole: 'QC',
        sentById: req.user.id,
      },
    });
    res.json(updated);
  } catch (err) {
    console.error('resend-qc error:', err);
    res.status(500).json({ error: 'Failed to resend to QC' });
  }
});

// ── POST /api/material-inward/:id/inward ──────────────────────────────
// Final step: Stores accepts the QC-cleared lot into stock. Creates the
// ProductBatch + StockMovement and bumps product / unit / dept stock.
router.post('/:id/inward', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.inwardedAt) return res.status(400).json({ error: 'This entry has already been inwarded' });

    // Linked product (if any) drives the Tools & Fixtures fast-path + master-data gate.
    let product = row.productId ? await prisma.product.findUnique({ where: { id: row.productId } }) : null;

    // The row's material was deleted from Master Data after the row was made.
    // Inwarding into it would put the stock on a material hidden from every
    // list. Move the row to the live twin, or revive the material as "needs
    // master data" so it reappears on Master Data and the hold below applies.
    if (product && !product.isActive && !product.isCustomerProperty) {
      const resolved = await resolveLineProduct(prisma, product.id, {
        name: row.itemDescription, unit: row.uom, category: normalizeMaterialType(row.materialType),
      });
      if (resolved.product && resolved.product.id !== row.productId) {
        await prisma.materialInwardRegister.update({ where: { id: row.id }, data: { productId: resolved.product.id } });
        row.productId = resolved.product.id;
      }
      product = resolved.product || product;
    }

    // Free-text inward with no linked product (a "New item" cash purchase, etc.):
    // create - or reuse - a product master entry now so the received qty actually
    // lands in inventory instead of being recorded and then lost. Mirrors the
    // gate-pass new-product path. masterDataComplete=true so it clears the inward
    // gate (Stores already has the goods in hand); it can be enriched later.
    if (!product && (row.itemDescription || '').trim()) {
      const name = row.itemDescription.trim();
      // Match ignoring case / spacing so "AV 138M" and "AV 138 M" don't fork.
      product = await findActiveTwin(prisma, name);
      if (!product) {
        const category = normalizeMaterialType(row.materialType);
        product = await withDocRetry(async () => {
          const sku = await generateProductSku(prisma, category);
          return prisma.product.create({
            data: {
              name, sku, category,
              unit: row.uom || 'pcs',
              currentStock: 0,
              isActive: true,
              masterDataComplete: true,
            },
          });
        });
      }
      await prisma.materialInwardRegister.update({ where: { id: row.id }, data: { productId: product.id } });
      row.productId = product.id;
    }

    const isTF = isToolsAndFixtures(product, row);
    const isHT = isHandTools(product, row);
    const isMach = isMachinery(product, row);

    if (!isTF && !isHT && !isMach) {
      // Normal flow: QC must be finished + passed, and the master data must have
      // been added, before any stock is created. A lot QC / the concerned manager
      // / an Admin marked "QC not required" clears the inspection gate the same
      // way a finished review does - the master-data gate below still applies.
      const qcCleared = row.status === 'QC_DONE' || (row.qcWaived && row.status === 'QC_NOT_REQUIRED');
      if (!qcCleared) return res.status(400).json({ error: 'Finish QC before inwarding' });
      if (row.qcResult === 'FAILED') return res.status(400).json({ error: 'QC failed - this material cannot be inwarded' });
      if (product && product.masterDataComplete === false) {
        await notifyMasterDataHold(row, req.user.id, {
          title: `Master data needed: ${row.itemDescription || row.mirNo}`,
          message: `${req.user.name} tried to inward ${row.mirNo} but "${product.name}" has no master data yet. Add its master data (specs / shelf life) on the Master Data screen so Stores can inward it.`,
        });
        return res.status(400).json({ error: "On hold: master data not added yet - a unit head or QC must add this material's master data before it can be inwarded." });
      }
    }
    // Tools & Fixtures: inward allowed from any pre-inward status; QC + master data
    // are deferred and handled later on the already-inwarded lot.
    // Hand Tools / Machinery: inward allowed from any pre-inward status; no QC is ever needed.

    // Inward the QC-accepted qty when QC set one, else the received qty.
    const qty = row.qtyAccepted != null ? row.qtyAccepted : (row.qtyReceived || 0);
    if (!row.productId) {
      // No product and no description to build one from - mark the register row
      // inwarded without touching stock (rare: an empty free-text row).
      const marked = await prisma.materialInwardRegister.update({
        where: { id: row.id }, data: { status: 'INWARDED', inwardedAt: new Date() },
      });
      return res.json({ row: marked, stocked: false });
    }
    if (!qty || qty <= 0) return res.status(400).json({ error: 'Accepted quantity must be greater than zero' });
    if (!product) return res.status(404).json({ error: 'Linked product not found' });

    // Auto-split the accepted qty across every unit that raised a PR for this
    // line (union POs); a single-unit row keeps it whole; a dept/unbound row
    // leaves it in the general pool.
    const unitSplit = splitQtyAcrossUnits(row, qty).filter((s) => s.qty > 0);

    const result = await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id: product.id }, data: { currentStock: { increment: qty } } });

      const baseNote = `Inward ${row.mirNo}${row.docNumber ? ` · ${row.docNumber}` : ''}`;
      const movements = [];
      if (unitSplit.length) {
        // One IN movement per receiving unit so each unit's ledger is exact.
        for (const s of unitSplit) {
          movements.push(await tx.stockMovement.create({
            data: {
              productId: product.id,
              type: 'IN',
              quantity: s.qty,
              batchNumber: row.batchNo || null,
              referenceType: 'MaterialInwardRegister',
              referenceId: row.id,
              notes: unitSplit.length > 1 ? `${baseNote} → ${s.unitName || 'unit'}` : baseNote,
              performedBy: req.user.id,
              unitId: s.unitId,
            },
          }));
          await tx.productUnitStock.upsert({
            where: { productId_unitId: { productId: product.id, unitId: s.unitId } },
            update: { quantity: { increment: s.qty } },
            create: { productId: product.id, unitId: s.unitId, quantity: s.qty },
          });
        }
      } else {
        // No bound unit - single movement into the general / dept pool.
        movements.push(await tx.stockMovement.create({
          data: {
            productId: product.id,
            type: 'IN',
            quantity: qty,
            batchNumber: row.batchNo || null,
            referenceType: 'MaterialInwardRegister',
            referenceId: row.id,
            notes: baseNote,
            performedBy: req.user.id,
            unitId: null,
          },
        }));
      }

      const batch = await tx.productBatch.create({
        data: {
          productId: product.id,
          batchNo: row.batchNo || null,
          quantity: qty,
          remaining: qty,
          referenceType: 'MaterialInwardRegister',
          referenceId: row.id,
          notes: row.purpose || null,
          createdById: req.user.id,
          supplierName: row.supplierName || null,
          assignedDept: row.issuedToDept || null,
          dateOfExpiry: row.dateOfExpiry || null,
        },
      });

      const reservedDept = OWNER_DEPTS.includes((row.issuedToDept || '').trim()) ? row.issuedToDept.trim() : null;
      if (reservedDept) {
        await tx.productDeptStock.upsert({
          where: { productId_dept: { productId: product.id, dept: reservedDept } },
          update: { quantity: { increment: qty } },
          create: { productId: product.id, dept: reservedDept, quantity: qty },
        });
      }

      // Stamp the PO + advance its item receivedQty (informational; PO status
      // is left to the existing PO flow).
      if (row.purchaseOrderId) {
        await tx.purchaseOrder.update({
          where: { id: row.purchaseOrderId },
          data: { goodsArrived: true, goodsArrivedAt: new Date(), inwardedAt: new Date(), mirNo: row.mirNo },
        }).catch(() => {});
        if (row.purchaseOrderItemId) {
          await tx.purchaseOrderItem.update({
            where: { id: row.purchaseOrderItemId },
            data: { receivedQty: { increment: qty } },
          }).catch(() => {});
        }
      }

      const updatedRow = await tx.materialInwardRegister.update({
        where: { id: row.id },
        data: { status: 'INWARDED', inwardedAt: new Date(), batchId: batch.id },
      });
      return { row: updatedRow, movements, batch };
    });

    // Tools & Fixtures inwarded straight to the unit before QC - flag QC to do the
    // (deferred) inspection on the lot that's already in stock.
    if (isTF) {
      await prisma.notification.create({
        data: {
          type: 'INWARD_TF_QC_PENDING',
          title: `T&F inwarded - QC pending: ${row.itemDescription || row.mirNo}`,
          message: `${req.user.name} inwarded Tools & Fixtures ${row.mirNo}${row.issuedToLabel ? ` to ${row.issuedToLabel}` : ''} directly to the unit. QC is still pending - review the lot when ready.`,
          targetRole: 'QC',
          sentById: req.user.id,
        },
      }).catch(() => {});
    }

    res.json({ ...result, stocked: true, qcDeferred: isTF });
  } catch (err) {
    console.error('material-inward inward error:', err);
    res.status(500).json({ error: 'Failed to record inward' });
  }
});

// ── POST /api/material-inward/:id/replacement ─────────────────────────
// After an NCR rejection, Stores receives replacement material and records it as a
// NEW inward MIR mapped back to the failed one. The PO / PR / supplier / item /
// issued-to snapshot is copied so the replacement reads identically and reuses the
// same reference documents; QC then re-runs the full inspection on it. The failed
// row is stamped with replacedByInwardId so the register shows the linkage.
router.post('/:id/replacement', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const orig = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!orig) return res.status(404).json({ error: 'Entry not found' });
    if (orig.qcResult !== 'FAILED') return res.status(400).json({ error: 'A replacement can only be raised for a QC-failed lot' });
    if (orig.replacedByInwardId) return res.status(400).json({ error: 'A replacement has already been raised for this lot' });

    const b = req.body || {};
    const inwardDate = b.inwardDate ? new Date(b.inwardDate) : new Date();
    // Carry the trusted snapshot from the failed lot (PO / PR / supplier / item /
    // issued-to). Stores supplies only the new receipt details below.
    const data = {
      inwardDate,
      vehicleDetails: b.vehicleDetails?.trim() || null,
      docType: orig.docType,
      docNumber: b.docNumber?.trim() || null,
      documentDate: b.documentDate ? new Date(b.documentDate) : null,
      manufacturingDate: b.manufacturingDate ? new Date(b.manufacturingDate) : null,
      purchaseOrderId: orig.purchaseOrderId,
      purchaseOrderItemId: orig.purchaseOrderItemId,
      manualPoNumber: orig.manualPoNumber,
      supplierName: orig.supplierName,
      prNumbers: orig.prNumbers,
      itemDescription: orig.itemDescription,
      uom: orig.uom,
      materialType: orig.materialType,
      qtyReceived: b.qtyReceived != null && b.qtyReceived !== '' ? Number(b.qtyReceived) : null,
      productId: orig.productId,
      issuedToUnitId: orig.issuedToUnitId,
      issuedToDept: orig.issuedToDept,
      issuedToLabel: orig.issuedToLabel,
      indenterId: orig.indenterId,
      indenterName: orig.indenterName,
      unitAllocations: orig.unitAllocations ?? undefined,
      purpose: orig.purpose,
      batchNo: b.batchNo?.trim() || null,
      dateOfExpiry: b.dateOfExpiry ? new Date(b.dateOfExpiry) : null,
      replacesInwardId: orig.id,
      createdById: req.user.id,
    };
    // Replacement is a fresh receipt → its own lot against the same PO.
    if (data.purchaseOrderId) {
      const lotCount = await prisma.materialInwardRegister.count({ where: { purchaseOrderId: data.purchaseOrderId } });
      data.lotNo = lotCount + 1;
    }

    const row = await withDocRetry(async () => {
      const mirNo = await generateMirForDate(prisma, data.inwardDate);
      return prisma.materialInwardRegister.create({ data: { ...data, mirNo } });
    });
    await prisma.materialInwardRegister.update({ where: { id: orig.id }, data: { replacedByInwardId: row.id } });

    await prisma.notification.create({
      data: {
        type: 'INWARD_QC_REQUEST',
        title: `Replacement inward ${row.mirNo} for failed ${orig.mirNo}`,
        message: `${req.user.name} recorded replacement ${row.mirNo} for NCR-rejected ${orig.mirNo} (${orig.itemDescription || ''}). Send it to QC for a fresh inspection.`,
        targetRole: 'STORE_MANAGER',
        sentById: req.user.id,
      },
    }).catch(() => {});

    res.status(201).json(row);
  } catch (err) {
    console.error('material-inward replacement error:', err);
    res.status(500).json({ error: 'Failed to create replacement inward' });
  }
});

// ── DELETE /api/material-inward/:id ───────────────────────────────────
router.delete('/:id', authenticate, requireInwardWrite, async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (row.status === 'INWARDED') return res.status(400).json({ error: 'Inwarded entries cannot be deleted' });
    await prisma.materialInwardRegister.delete({ where: { id: row.id } });
    res.json({ ok: true });
  } catch (err) {
    console.error('material-inward delete error:', err);
    res.status(500).json({ error: 'Failed to delete entry' });
  }
});

module.exports = router;
