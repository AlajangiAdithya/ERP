const crypto = require('crypto');
const express = require('express');
const prisma = require('../config/db');
const { authenticate } = require('../middleware/auth');
const { authorize } = require('../middleware/rbac');
const { fimGpUpload, fimTestReportUpload, gatePassReceiptUpload, publicUrlFor } = require('../middleware/upload');
const {
  generateSequentialNumber, generateGatePassNumber, paginate, applyDateFilter, isUniqueViolation,
  withDocRetry, generateFimProductSku, normalizeMaterialType,
} = require('../utils/helpers');
const { validateReason } = require('../utils/reasonValidation');

const router = express.Router();

// Accept an optional customer-GP PDF upload alongside the inward gate-pass create.
// Field name from the client: `customerGpPdf`. multipart bodies arrive with
// `items` / `testReports` as JSON strings - the handler parses them.
function acceptFimGpPdf(req, res, next) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.startsWith('multipart/form-data')) return next();
  fimGpUpload.single('customerGpPdf')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Customer GP PDF upload failed' });
    for (const field of ['items', 'testReports']) {
      if (typeof req.body[field] === 'string') {
        try { req.body[field] = JSON.parse(req.body[field]); }
        catch { return res.status(400).json({ error: `Malformed ${field} payload` }); }
      }
    }
    next();
  });
}

// Normalises a test-report list from the create payload into DB rows. Files are
// uploaded up-front via POST /upload-test-report, which returns {url,name,mimeType};
// the create call just echoes those references back.
const testReportRows = (list, user) =>
  (Array.isArray(list) ? list : [])
    .filter((r) => r && r.url)
    .map((r) => ({
      url: String(r.url),
      name: (r.name && String(r.name)) || 'test-report',
      mimeType: r.mimeType ? String(r.mimeType) : null,
      uploadedById: user?.id || null,
      uploadedByName: user?.name || null,
    }));

const GP_DOC_TYPES = ['ORIGINAL', 'DUPLICATE'];

const USER_SELECT = { select: { id: true, name: true, role: true } };
const UNIT_SELECT = { select: { id: true, name: true, code: true } };
const VEHICLE_SELECT = {
  select: {
    id: true, regNumber: true, vehicleType: true, make: true, model: true,
    driverName: true, driverPhone: true, status: true,
  },
};
const GATEPASS_INCLUDE = {
  // createdBy carries the requester's unit so the UI can show the gate pass
  // number "with respective unit".
  createdBy: { select: { id: true, name: true, role: true, unit: UNIT_SELECT } },
  siteIncharge: USER_SELECT,
  storeIncharge: USER_SELECT,
  accountsApprover: USER_SELECT,
  finalApprover: USER_SELECT,
  destinationUnit: UNIT_SELECT,
  collectedBy: USER_SELECT,
  // Gate Pass v2 relations
  requestedBy: USER_SELECT,
  assignedVehicle: VEHICLE_SELECT,
  assignedDriver: { select: { id: true, name: true, phone: true, licenseNo: true, status: true } },
  trip: { select: { id: true, tripNumber: true, status: true } },
  logisticsBy: USER_SELECT,
  siteOfficeAckBy: USER_SELECT,
  localReturnedBy: USER_SELECT,
  // Every customer test report on this FIM entry - per-line ones included, so a
  // caller can show the whole set. Line-level rows also come back on items[].
  testReports: { orderBy: { createdAt: 'asc' } },
  items: {
    include: {
      testReports: { orderBy: { createdAt: 'asc' } },
      workOrder: {
        select: {
          id: true, workOrderNumber: true, customerName: true, nomenclature: true,
          assignedUnitName: true,
          assignedUnit: { select: { id: true, name: true, code: true } },
        },
      },
      sourceInwardGatePassItem: {
        include: { gatePass: { select: { id: true, passNumber: true, customerName: true, customerGatePassNo: true } } },
      },
      outwardLinkedItems: {
        include: { gatePass: { select: { id: true, passNumber: true, direction: true, date: true } } },
      },
      fimBatches: {
        include: {
          product: { select: { id: true, name: true, sku: true, unit: true } },
          assignedToUnit: UNIT_SELECT,
          assignedBy: USER_SELECT,
          unitAcceptedBy: USER_SELECT,
        },
      },
    },
  },
};

const PASS_TYPES = ['RETURNABLE', 'NON_RETURNABLE', 'DELIVERY_CHALLAN', 'INVOICE'];
const INWARD_PASS_TYPES = ['RETURNABLE', 'NON_RETURNABLE']; // DC / Invoice are outward-only
const DIRECTIONS = ['INWARD', 'OUTWARD'];
const INWARD_KINDS = ['STORES', 'DIRECT_TO_UNIT'];
const ALL_STATUSES = [
  'DRAFT', 'PENDING_STORE', 'PENDING_ACCOUNTS', 'PENDING_APPROVAL',
  'PENDING_STORE_REVIEW', 'PENDING_LOGISTICS', 'IN_TRANSIT', 'PENDING_RETURN',
  'PENDING_ACCEPTANCE', 'ACCEPTED',
  'APPROVED', 'RETURNED', 'CLOSED', 'REJECTED', 'OPEN',
];
const KINDS = ['LOCAL_JOB', 'OUTSIDE'];

const toDate = (v) => (v ? new Date(v) : null);

const notify = async (data) => {
  try {
    await prisma.notification.create({ data });
  } catch (e) {
    console.error('[notify] failed', {
      type: data?.type,
      targetUserId: data?.targetUserId,
      code: e?.code,
      message: e?.message,
    });
  }
};

// GET /api/gatepasses - list
router.get('/', authenticate, async (req, res) => {
  try {
    const { passType, status, page, limit, fromDate, toDate: toDateQ, mine, direction } = req.query;
    const { skip, take } = paginate(page, limit);

    const where = {};
    applyDateFilter(where, { fromDate, toDate: toDateQ });
    if (passType && PASS_TYPES.includes(passType)) where.passType = passType;
    if (status && ALL_STATUSES.includes(status)) where.status = status;
    if (direction && DIRECTIONS.includes(direction)) where.direction = direction;
    if (mine === 'true') where.createdById = req.user.id;

    // Unit managers only see INWARD gatepasses addressed to their unit
    // (so the Direct-to-Unit FIM lands on their Gate Pass tab automatically).
    if (req.user.role === 'MANAGER' && req.user.unitId && (direction === 'INWARD' || !direction)) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { direction: { not: 'INWARD' } },
            { destinationUnitId: req.user.unitId },
          ],
        },
      ];
    }

    const [gatePasses, total] = await Promise.all([
      prisma.gatePass.findMany({
        where,
        include: GATEPASS_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
      }),
      prisma.gatePass.count({ where }),
    ]);

    res.json({
      gatePasses,
      total,
      page: Math.ceil(skip / take) + 1,
      totalPages: Math.ceil(total / take),
    });
  } catch (error) {
    console.error('Get gate passes error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ──── FIM return from "Create Gate Pass" ────
// Who may send which FIM back to the customer. The base rule is the register's:
// only RETURNABLE FIM that its unit has accepted, and that is not already on a
// live return pass (a REJECTED return pass frees the FIM again). On top of that:
//  • ADMIN          → every such FIM.
//  • STORE_MANAGER  → only FIM the unit has marked ready (Stores collects it).
//  • MANAGER        → FIM sitting with their own unit; raising the pass is the
//                     manager saying "ready", so it is marked ready on create.
//  • PLANNING / QC  → their own unit's FIM, once the manager marked it ready.
// Anyone else (or a unit role with no unit) sees nothing.
const FIM_SENDER_ROLES = ['MANAGER', 'STORE_MANAGER', 'ADMIN', 'PLANNING', 'QC'];

// An outward line pointing at a FIM only counts while its pass is alive - a
// REJECTED return pass frees the FIM to be sent again.
const LIVE_OUTWARD_LINK = { gatePass: { status: { not: 'REJECTED' } } };

const fimSendableWhere = (user) => {
  const where = {
    isFim: true,
    unitAcceptedAt: { not: null },
    sourceInwardGatePassId: { not: null },
    sourceInwardGatePassItem: {
      itemPassType: 'RETURNABLE',
      outwardLinkedItems: { none: LIVE_OUTWARD_LINK },
    },
  };
  if (user.role === 'ADMIN') return where;
  if (user.role === 'STORE_MANAGER') return { ...where, readyToSendOutAt: { not: null } };
  if (!user.unitId) return null;
  if (user.role === 'MANAGER') return { ...where, assignedToUnitId: user.unitId };
  if (['PLANNING', 'QC'].includes(user.role)) {
    return { ...where, assignedToUnitId: user.unitId, readyToSendOutAt: { not: null } };
  }
  return null;
};

const FIM_SENDABLE_INCLUDE = {
  product: { select: { id: true, name: true, sku: true, materialCode: true, unit: true } },
  assignedToUnit: { select: { id: true, name: true, code: true } },
  readyToSendOutBy: { select: { id: true, name: true } },
  sourceInwardGatePass: {
    select: {
      id: true, passNumber: true, fimNumber: true, customerName: true,
      customerGatePassNo: true, customerGatePassDate: true, date: true,
    },
  },
  sourceInwardGatePassItem: {
    select: { id: true, description: true, probableReturnDate: true, itemPassType: true },
  },
};

// FIM lines this user may send out right now, by batch id. Re-runs the
// fimSendableWhere relevance filter, so a stale or foreign id simply drops out.
// Returns { batches } or { error } - shared by Outside create (FIM rows) and
// /fim-send-out so both apply the same rules.
const loadSendableFim = async (user, rawIds) => {
  const ids = [...new Set((rawIds || []).filter((x) => typeof x === 'string' && x))];
  if (!ids.length) return { error: 'Pick at least one FIM line to send out' };
  const where = fimSendableWhere(user);
  if (!where) return { error: 'You have no FIM you can send out', status: 403 };
  const batches = await prisma.productBatch.findMany({
    where: { ...where, id: { in: ids } },
    include: FIM_RETURN_BATCH_INCLUDE,
  });
  if (batches.length !== ids.length) {
    return {
      error: 'Some picked FIM lines can no longer be sent out by you (already on a return pass, not accepted, or not marked ready). Reopen the form and pick again.',
    };
  }
  const customers = new Set(batches.map((b) => (b.sourceInwardGatePass.customerName || '').trim().toLowerCase()));
  if (customers.size > 1) {
    return { error: 'One gate pass can only return FIM to one customer - pick FIM from a single customer' };
  }
  return { batches };
};

const fimRefOf = (b) => b.sourceInwardGatePass.fimNumber || b.sourceInwardGatePass.passNumber;

// Raising a pass that carries a FIM is the unit declaring it ready (only
// Manager / Admin ever reach here with an unmarked batch - see fimSendableWhere).
const markFimReady = async (db, batches, userId, now = new Date()) => {
  const unmarked = batches.filter((b) => !b.readyToSendOutAt).map((b) => b.id);
  if (!unmarked.length) return;
  await db.productBatch.updateMany({
    where: { id: { in: unmarked }, readyToSendOutAt: null },
    data: {
      readyToSendOutAt: now,
      readyToSendOutById: userId,
      readyToSendOutNote: 'Marked ready by raising the FIM return gate pass',
    },
  });
};

// GET /api/gatepasses/fim-sendable - the FIM lines this user can put on a
// return gate pass right now (see fimSendableWhere). Must stay above GET /:id.
router.get('/fim-sendable', authenticate, async (req, res) => {
  try {
    const where = fimSendableWhere(req.user);
    if (!where) return res.json({ batches: [] });
    const batches = await prisma.productBatch.findMany({
      where,
      include: FIM_SENDABLE_INCLUDE,
      orderBy: [{ sourceInwardGatePassItem: { probableReturnDate: 'asc' } }, { receivedDate: 'asc' }],
    });
    res.json({ batches });
  } catch (error) {
    console.error('FIM sendable list error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/gatepasses/:id
router.get('/:id', authenticate, async (req, res) => {
  try {
    const gatePass = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: GATEPASS_INCLUDE,
    });
    if (!gatePass) return res.status(404).json({ error: 'Gate pass not found' });
    res.json(gatePass);
  } catch (error) {
    console.error('Get gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/gatepasses/upload-test-report - uploads one or more customer test
// reports / material certificates and returns { files: [{url,name,mimeType}] }.
// The FIM entry form calls this first, then echoes the references back on create
// (per item, or against the entry as a whole). Stores/Admin only - they are the
// ones who record FIM intake.
router.post(
  '/upload-test-report',
  authenticate,
  authorize('STORE_MANAGER', 'ADMIN'),
  (req, res) => {
    fimTestReportUpload.fields([{ name: 'files', maxCount: 10 }, { name: 'file', maxCount: 1 }])(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Test report upload failed' });
      const uploaded = [...(req.files?.files || []), ...(req.files?.file || [])];
      if (uploaded.length === 0) return res.status(400).json({ error: 'No file uploaded' });
      const files = uploaded.map((f) => ({
        url: publicUrlFor('fim-test-reports', f.filename),
        name: f.originalname,
        mimeType: f.mimetype || null,
      }));
      res.json({ files, url: files[0].url, name: files[0].name });
    });
  },
);

// POST /api/gatepasses - Create an OUTWARD or INWARD gate pass.
// OUTWARD: Manager / Planning / QC raises (RAMS/GPR/01) → Store → Accounts → Approved.
// INWARD: Stores / Manager records customer-supplied FIM. Status starts at
// PENDING_ACCEPTANCE; items get inwarded into Products via the From-Gatepass flow.
router.post('/', authenticate, authorize('MANAGER', 'STORE_MANAGER', 'ADMIN', 'PLANNING', 'QC'), acceptFimGpPdf, async (req, res) => {
  try {
    const {
      passNumber: rawPassNumber,
      siteName, remarks, items, direction: rawDirection,
      customerName, customerGatePassNo, customerGatePassDate,
      inwardKind: rawInwardKind, destinationUnitId,
      customerGpDocType: rawDocType,
      vehicleNo: rawVehicleNo, driverName: rawDriverName,
      gpRequisitionNo: rawGpRequisitionNo,
      // INWARD only - customer test reports covering the whole FIM entry.
      // Per-line reports ride along on each item as `item.testReports`.
      testReports: rawTestReports,
      // Gate Pass v2 (OUTWARD) - kind-aware fields
      kind: rawKind,
      jobWorkNo: rawJobWorkNo,
      jobWorkDate: rawJobWorkDate,
      requestedById: rawRequestedById,
    } = req.body;

    const customerGpDocType = GP_DOC_TYPES.includes(rawDocType) ? rawDocType : null;
    const customerGpPdfUrl = req.file ? publicUrlFor('fim-gp', req.file.filename) : null;

    const direction = DIRECTIONS.includes(rawDirection) ? rawDirection : 'OUTWARD';
    const isInward = direction === 'INWARD';

    // Gate Pass v2: OUTWARD now requires a `kind` (LOCAL_JOB | OUTSIDE).
    // Legacy OUTWARD callers (FIM return via /fim-batches/:id/send-out) skip this and
    // create rows with kind=null - those flow through the legacy approve path.
    const kind = !isInward && KINDS.includes(rawKind) ? rawKind : null;

    // INWARD FIM is recorded by Stores Manager (or Admin) only - unit managers can't.
    if (isInward && !['STORE_MANAGER', 'ADMIN'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Only Stores Manager can record inward FIM gate passes' });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    // Pass number is auto-generated per unit as RAPS/GP/<UNIT>/<FY>/<N> (see below).
    // A manually-typed number is still honoured if one is supplied (override).

    const inwardKind = isInward ? (INWARD_KINDS.includes(rawInwardKind) ? rawInwardKind : 'STORES') : null;

    if (isInward) {
      if (!customerName || !customerName.trim()) {
        return res.status(400).json({ error: 'Customer name is required for inward gate pass' });
      }
      if (!customerGatePassNo || !customerGatePassNo.trim()) {
        return res.status(400).json({ error: "Customer's gate pass number is required for inward gate pass" });
      }
      if (inwardKind === 'DIRECT_TO_UNIT') {
        if (!destinationUnitId) {
          return res.status(400).json({ error: 'Destination unit is required for direct-to-unit inward' });
        }
        const unit = await prisma.unit.findUnique({ where: { id: destinationUnitId } });
        if (!unit) return res.status(400).json({ error: 'Destination unit not found' });
      }
    }

    for (const it of items) {
      if (!it.description || !it.description.trim()) {
        return res.status(400).json({ error: 'Each item requires a name/description' });
      }
      if (it.quantity == null || isNaN(Number(it.quantity)) || Number(it.quantity) <= 0) {
        return res.status(400).json({ error: 'Each item requires a positive quantity' });
      }
      if (it.itemPassType) {
        if (!PASS_TYPES.includes(it.itemPassType)) {
          return res.status(400).json({ error: 'Invalid item gate pass type' });
        }
        if (isInward && !INWARD_PASS_TYPES.includes(it.itemPassType)) {
          return res.status(400).json({ error: 'Inward items must be RETURNABLE or NON_RETURNABLE' });
        }
      }
    }

    // Validate any per-line Work Order links - must be a live WO (any unit).
    const woIds = [...new Set(items.map((i) => i.workOrderId).filter(Boolean))];
    if (woIds.length) {
      const foundWos = await prisma.workOrder.findMany({
        where: { id: { in: woIds }, status: { notIn: ['CANCELLED', 'REJECTED'] } },
        select: { id: true },
      });
      if (foundWos.length !== woIds.length) {
        return res.status(400).json({ error: 'One or more selected work orders are invalid' });
      }
    }

    // FIM rows on an Outside pass. Each row's Source is RAPS (our material, typed
    // in) or FIM (customer property going back). A FIM row names the FIM batch
    // (`fimBatchId`); everything else about it is taken from that batch so it
    // can't be mistyped, and it passes the same checks as /fim-send-out. A raw
    // sourceInwardGatePassItemId from the client is never trusted.
    let fimBatches = [];
    let fimCustomer = null;
    if (!isInward) {
      const fimIds = items.map((i) => (typeof i.fimBatchId === 'string' && i.fimBatchId) || null);
      const picked = fimIds.filter(Boolean);
      if (picked.length) {
        if (kind !== 'OUTSIDE') {
          return res.status(400).json({ error: 'FIM can only go out on an Outside gate pass' });
        }
        if (new Set(picked).size !== picked.length) {
          return res.status(400).json({ error: 'The same FIM line is picked on two rows' });
        }
        const loaded = await loadSendableFim(req.user, picked);
        if (loaded.error) return res.status(loaded.status || 400).json({ error: loaded.error });
        fimBatches = loaded.batches;
        fimCustomer = (fimBatches[0].sourceInwardGatePass.customerName || '').trim() || null;
        const byId = new Map(fimBatches.map((b) => [b.id, b]));
        items.forEach((it, idx) => {
          const b = fimIds[idx] ? byId.get(fimIds[idx]) : null;
          if (!b) { it.sourceInwardGatePassItemId = null; return; }
          it.description = b.product.name;
          it.quantity = b.quantity;
          it.unit = b.product.unit || 'pcs';
          it.itemPassType = 'DELIVERY_CHALLAN';
          it.probableReturnDate = null;
          it.dispatchedTo = it.dispatchedTo?.trim() || fimCustomer;
          it.itemPurpose = it.itemPurpose?.trim() || `Return of FIM ${fimRefOf(b)}`;
          it.sourceInwardGatePassItemId = b.sourceInwardGatePassItem.id;
        });
      } else {
        items.forEach((it) => { it.sourceInwardGatePassItemId = null; });
      }
    }

    // On a pass mixing RAPS and FIM rows the RAPS rows decide the pass type (a
    // returnable RAPS row must still be tracked back); FIM rows are always a
    // Delivery Challan, so an all-FIM pass is one.
    const typeSource = fimBatches.length
      ? (items.filter((i) => !i.sourceInwardGatePassItemId).length
        ? items.filter((i) => !i.sourceInwardGatePassItemId)
        : [{ itemPassType: 'DELIVERY_CHALLAN' }])
      : items;
    const primaryType = typeSource.find((i) => i.itemPassType)?.itemPassType
      || (isInward ? 'RETURNABLE' : 'RETURNABLE');

    // Display "party" summary
    let derivedPartyName;
    if (isInward) {
      derivedPartyName = customerName.trim();
    } else {
      const dispatchTargets = [...new Set(items.map((i) => i.dispatchedTo?.trim()).filter(Boolean))];
      derivedPartyName = dispatchTargets.length
        ? dispatchTargets.join('; ')
        : (siteName?.trim() || 'In-house');
    }

    // Stores raising its own outward gate pass: the PENDING_STORE stage exists so
    // the Store Incharge can vet someone else's request - when Stores IS the
    // raiser there is nobody left to approve, so the pass is signed off at
    // creation and goes straight to the next desk. Only for v2 (kind-bearing)
    // outward passes; legacy kind=null rows still need the driver/vehicle capture
    // that happens at /store-approve.
    const storesDirect = !isInward && !!kind && req.user.role === 'STORE_MANAGER';

    // INWARD STORES is now final on creation - items go straight into Products,
    // so the gate pass is ACCEPTED immediately. DIRECT_TO_UNIT still awaits the
    // destination unit marking it Collected.
    const initialStatus = isInward
      ? (inwardKind === 'STORES' ? 'ACCEPTED' : 'PENDING_ACCEPTANCE')
      : storesDirect
        // Same fork /store-approve applies: OUTSIDE needs the invoice/DC from
        // Accounts first, LOCAL_JOB goes straight to Logistics for a vehicle.
        ? (kind === 'OUTSIDE' ? 'PENDING_ACCOUNTS' : 'PENDING_LOGISTICS')
        : 'PENDING_STORE';

    // Which unit's counter this GP belongs to: the destination unit for
    // direct-to-unit inward, otherwise the creator's own unit. Falls back to 'GEN'.
    const gpUnitId = (isInward && inwardKind === 'DIRECT_TO_UNIT') ? destinationUnitId : (req.user.unitId || null);
    let gpUnitCode = 'GEN';
    if (gpUnitId) {
      const u = await prisma.unit.findUnique({ where: { id: gpUnitId }, select: { code: true, name: true } });
      gpUnitCode = u?.code || u?.name || 'GEN';
    }

    // Pre-generate the line ids so the per-line customer test reports created
    // right after this can be tied to the exact line they were picked on.
    const itemIds = items.map(() => crypto.randomUUID());

    let fimNumber = null;
    const gatePass = await withDocRetry(async () => {
      // Auto per-unit pass number RAPS/GP/<UNIT>/<FY>/<N>; a supplied number overrides.
      const passNumber = (rawPassNumber || '').trim() || await generateGatePassNumber(prisma, gpUnitCode);
      // FIM/Customer Property Register number - only for INWARD STORES intake.
      if (isInward && inwardKind === 'STORES') {
        fimNumber = await generateSequentialNumber(prisma, 'FIM');
      }
      return prisma.gatePass.create({
        data: {
          passNumber,
          fimNumber: isInward && inwardKind === 'STORES' ? fimNumber : null,
          gpRequisitionNo: isInward ? (rawGpRequisitionNo?.trim() || null) : null,
          passType: primaryType,
          direction,
          // OUTWARD v2 kind + headers
          kind,
          jobWorkNo: !isInward && kind === 'LOCAL_JOB' ? (rawJobWorkNo?.trim() || null) : null,
          jobWorkDate: !isInward && kind === 'LOCAL_JOB' ? (toDate(rawJobWorkDate) || null) : null,
          requestedById: !isInward && rawRequestedById ? rawRequestedById : null,
          siteName: siteName?.trim() || null,
          partyName: derivedPartyName,
          // An Outside pass carrying FIM rows names the customer it goes back to.
          customerName: isInward ? customerName.trim() : fimCustomer,
          customerGatePassNo: isInward ? customerGatePassNo.trim() : null,
          customerGatePassDate: isInward ? toDate(customerGatePassDate) : null,
          // customerContact is no longer collected - leave NULL on new rows.
          customerContact: null,
          customerGpDocType: isInward ? customerGpDocType : null,
          customerGpPdfUrl: isInward ? customerGpPdfUrl : null,
          // Vehicle / driver - register column "VEHICLE NO / DRIVER SIGN".
          vehicleNo: isInward ? (rawVehicleNo?.trim() || null) : null,
          driverName: isInward ? (rawDriverName?.trim() || null) : null,
          inwardKind: isInward ? inwardKind : null,
          destinationUnitId: isInward && inwardKind === 'DIRECT_TO_UNIT' ? destinationUnitId : null,
          remarks: remarks?.trim() || null,
          status: initialStatus,
          createdById: req.user.id,
          // Site Incharge sign no longer auto-set for v2 OUTWARD; the creator's
          // signature is captured separately via /store-approve / review steps.
          siteInchargeById: (isInward || kind) ? null : req.user.id,
          siteInchargeAt: (isInward || kind) ? null : new Date(),
          // Stores signed the pass by raising it - record it against the stores
          // stage so the approval trail shows a signature there instead of a gap.
          storeInchargeById: storesDirect ? req.user.id : null,
          storeInchargeAt: storesDirect ? new Date() : null,
          items: {
            create: items.map((it, idx) => ({
              id: itemIds[idx],
              description: it.description.trim(),
              quantity: Number(it.quantity),
              unit: it.unit || 'pcs',
              dispatchedTo: it.dispatchedTo?.trim() || null,
              itemPurpose: it.itemPurpose?.trim() || null,
              probableReturnDate: toDate(it.probableReturnDate),
              itemPassType: it.itemPassType || null,
              workOrderId: it.workOrderId || null,
              gatePassDetails: it.gatePassDetails?.trim() || null,
              transportation: it.transportation?.trim() || null,
              contactPersonDetails: it.contactPersonDetails?.trim() || null,
              remarks: it.remarks?.trim() || null,
              sourceInwardGatePassItemId: !isInward && it.sourceInwardGatePassItemId
                ? it.sourceInwardGatePassItemId : null,
            })),
          },
        },
        include: GATEPASS_INCLUDE,
      });
    });

    if (fimBatches.length) await markFimReady(prisma, fimBatches, req.user.id);

    // Customer test reports / material certificates (INWARD FIM only). Entry-level
    // rows carry no line id; per-line rows point at the line they were picked on.
    // Stored right after the gate pass so they exist even if the auto-inward below
    // fails - the documents are the customer's proof and must not be lost.
    let testReportCount = 0;
    if (isInward) {
      const reportRows = [
        ...testReportRows(rawTestReports, req.user).map((r) => ({ ...r, gatePassItemId: null })),
        ...items.flatMap((it, idx) =>
          testReportRows(it.testReports, req.user).map((r) => ({ ...r, gatePassItemId: itemIds[idx] }))),
      ].map((r) => ({ ...r, gatePassId: gatePass.id }));
      if (reportRows.length) {
        try {
          await prisma.fimTestReport.createMany({ data: reportRows });
          testReportCount = reportRows.length;
        } catch (err) {
          console.error('FIM test report save failed:', err);
        }
      }
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'CREATE',
        entity: 'GatePass',
        entityId: gatePass.id,
        details: {
          passNumber: gatePass.passNumber, partyName: gatePass.partyName, direction,
          status: gatePass.status,
          // Flags the passes that skipped the stores approval stage, so the audit
          // log explains why there is no separate STORE_INCHARGE_APPROVAL entry.
          ...(storesDirect ? { storesDirectRelease: true } : {}),
          ...(testReportCount ? { testReports: testReportCount } : {}),
          ...(fimBatches.length ? { fimNumbers: [...new Set(fimBatches.map(fimRefOf))], fimBatchIds: fimBatches.map((b) => b.id) } : {}),
        },
        ipAddress: req.ip,
      },
    });

    // INWARD STORES auto-inward: every item gets its own auto-created Product
    // (using the item description as the product name) and a FIM ProductBatch.
    // No follow-up acceptance step needed - the inward is final at this point.
    if (isInward && inwardKind === 'STORES') {
      const owningUnitId = req.user.unitId || null;
      try {
        await prisma.$transaction(async (tx) => {
          for (const src of gatePass.items) {
            const qty = src.quantity || 0;
            if (qty <= 0) continue;

            // Customer property, not a catalogue material: it carries a FIM-
            // series identifier and is flagged so it never surfaces as Master
            // Data. See Product.isCustomerProperty.
            let productId;
            for (let attempt = 0; attempt < 5; attempt++) {
              try {
                const sku = await generateFimProductSku(tx);
                const product = await tx.product.create({
                  data: {
                    name: src.description.trim(),
                    sku,
                    category: normalizeMaterialType('Others'),
                    unit: src.unit || 'pcs',
                    currentStock: 0,
                    isActive: true,
                    isCustomerProperty: true,
                  },
                });
                productId = product.id;
                break;
              } catch (err) {
                if (!isUniqueViolation(err) || attempt === 4) throw err;
              }
            }

            await tx.product.update({
              where: { id: productId },
              data: { currentStock: { increment: qty } },
            });

            const movement = await tx.stockMovement.create({
              data: {
                productId,
                type: 'IN',
                quantity: qty,
                referenceType: 'InwardGatePass',
                referenceId: gatePass.id,
                notes: `FIM from ${gatePass.customerName || 'customer'} (Customer GP ${gatePass.customerGatePassNo || '-'})`,
                performedBy: req.user.id,
                unitId: owningUnitId,
              },
            });

            await tx.productBatch.create({
              data: {
                productId,
                quantity: qty,
                remaining: qty,
                referenceType: 'InwardGatePass',
                referenceId: movement.id,
                notes: `FIM ${gatePass.passNumber} · ${src.description}`,
                createdById: req.user.id,
                isFim: true,
                sourceInwardGatePassId: gatePass.id,
                sourceInwardGatePassItemId: src.id,
              },
            });

            if (owningUnitId) {
              await tx.productUnitStock.upsert({
                where: { productId_unitId: { productId, unitId: owningUnitId } },
                update: { quantity: { increment: qty } },
                create: { productId, unitId: owningUnitId, quantity: qty },
              });
            }

            await tx.gatePassItem.update({
              where: { id: src.id },
              data: { inwardedQty: qty },
            });
          }
        });
      } catch (err) {
        console.error('Auto-inward on creation failed:', err);
      }
    }

    if (isInward) {
      if (inwardKind === 'DIRECT_TO_UNIT') {
        // Notify any manager of the destination unit so they see it on their Gate Pass tab.
        const unitManagers = await prisma.user.findMany({
          where: { role: 'MANAGER', unitId: destinationUnitId, isActive: true },
          select: { id: true },
        });
        for (const u of unitManagers) {
          await notify({
            type: 'GATE_PASS_INWARD',
            title: `FIM headed to your unit: ${gatePass.passNumber}`,
            message: `${req.user.name} sent inward FIM ${gatePass.passNumber} from ${gatePass.customerName} (Customer GP ${gatePass.customerGatePassNo}) directly to your unit. Mark it Collected when received.`,
            targetUserId: u.id,
            sentById: req.user.id,
          });
        }
      } else {
        await notify({
          type: 'GATE_PASS_INWARD',
          title: `Inward Gate Pass: ${gatePass.passNumber}`,
          message: `${req.user.name} recorded inward FIM gate pass ${gatePass.passNumber} from ${gatePass.customerName} (Customer GP ${gatePass.customerGatePassNo}). Items added to stock.`,
          targetRole: 'STORE_MANAGER',
          sentById: req.user.id,
        });
      }
    } else if (storesDirect) {
      // No stores review to wait on - tell the desk that actually has to act next.
      const nextRole = initialStatus === 'PENDING_ACCOUNTS' ? 'ACCOUNTING' : 'LOGISTICS';
      const nextStep = initialStatus === 'PENDING_ACCOUNTS'
        ? 'Awaiting Accounts to add invoice / DC details.'
        : 'Awaiting Logistics for vehicle assignment and dispatch.';
      await notify({
        type: 'GATE_PASS_REQUEST',
        title: `Gate Pass Raised by Stores: ${gatePass.passNumber}`,
        message: `${req.user.name} (Stores) raised and released gate pass ${gatePass.passNumber} (${items.length} item${items.length === 1 ? '' : 's'}). ${nextStep}`,
        targetRole: nextRole,
        sentById: req.user.id,
      });
    } else {
      await notify({
        type: 'GATE_PASS_REQUEST',
        title: `Gate Pass Request: ${gatePass.passNumber}`,
        message: `${req.user.name} submitted gate pass request ${gatePass.passNumber} (${items.length} item${items.length === 1 ? '' : 's'}). Awaiting Store Incharge review.`,
        targetRole: 'STORE_MANAGER',
        sentById: req.user.id,
      });
    }

    // Test reports were written after the create call, so re-read to return them.
    const created = testReportCount
      ? await prisma.gatePass.findUnique({ where: { id: gatePass.id }, include: GATEPASS_INCLUDE })
      : gatePass;

    res.status(201).json(created || gatePass);
  } catch (error) {
    console.error('Create gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/edit
// Creator (MANAGER / PLANNING / QC / ADMIN) can edit a gate pass while it is still
// PENDING_STORE (before Stores has approved it). Replaces all items.
router.put('/:id/edit', authenticate, authorize('MANAGER', 'ADMIN', 'PLANNING', 'QC'), async (req, res) => {
  try {
    const {
      passNumber: rawPassNumber,
      siteName,
      remarks,
      items,
      jobWorkNo: rawJobWorkNo,
      jobWorkDate: rawJobWorkDate,
    } = req.body;

    const existing = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: { select: { id: true, sourceInwardGatePassItemId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.status !== 'PENDING_STORE') {
      return res.status(400).json({ error: 'Gate pass can only be edited while pending stores approval' });
    }
    if (existing.direction !== 'OUTWARD') {
      return res.status(400).json({ error: 'Only outward gate passes can be edited this way' });
    }
    if (existing.items.some((it) => it.sourceInwardGatePassItemId)) {
      return res.status(400).json({ error: 'FIM return gate passes cannot be edited - reject it and raise a new one from the FIM lines' });
    }

    // Number is fixed once created - keep the existing one (honour an explicit
    // override if the client still sends the same value).
    const passNumber = (rawPassNumber || '').trim() || existing.passNumber;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    for (const it of items) {
      if (!it.description || !it.description.trim()) {
        return res.status(400).json({ error: 'Each item requires a name/description' });
      }
      if (it.quantity == null || isNaN(Number(it.quantity)) || Number(it.quantity) <= 0) {
        return res.status(400).json({ error: 'Each item requires a positive quantity' });
      }
      if (it.itemPassType && !PASS_TYPES.includes(it.itemPassType)) {
        return res.status(400).json({ error: 'Invalid item pass type' });
      }
      if (it.itemPassType === 'RETURNABLE' && !it.probableReturnDate) {
        return res.status(400).json({ error: 'Returnable items need a probable date of return' });
      }
    }

    // Validate any per-line Work Order links - must be a live WO (any unit).
    const woIds = [...new Set(items.map((i) => i.workOrderId).filter(Boolean))];
    if (woIds.length) {
      const foundWos = await prisma.workOrder.findMany({
        where: { id: { in: woIds }, status: { notIn: ['CANCELLED', 'REJECTED'] } },
        select: { id: true },
      });
      if (foundWos.length !== woIds.length) {
        return res.status(400).json({ error: 'One or more selected work orders are invalid' });
      }
    }

    const dispatchTargets = [...new Set(items.map((i) => i.dispatchedTo?.trim()).filter(Boolean))];
    const derivedPartyName = dispatchTargets.length
      ? dispatchTargets.join('; ')
      : (siteName?.trim() || 'In-house');
    const primaryType = items.find((i) => i.itemPassType)?.itemPassType || 'RETURNABLE';

    const updated = await prisma.$transaction(async (tx) => {
      await tx.gatePassItem.deleteMany({ where: { gatePassId: existing.id } });
      return tx.gatePass.update({
        where: { id: existing.id },
        data: {
          passNumber,
          siteName: siteName?.trim() || null,
          partyName: derivedPartyName,
          passType: primaryType,
          jobWorkNo: existing.kind === 'LOCAL_JOB' ? (rawJobWorkNo?.trim() || null) : existing.jobWorkNo,
          jobWorkDate: existing.kind === 'LOCAL_JOB' ? (toDate(rawJobWorkDate) || null) : existing.jobWorkDate,
          remarks: remarks?.trim() || null,
          items: {
            create: items.map((it) => ({
              description: it.description.trim(),
              quantity: Number(it.quantity),
              unit: it.unit || 'pcs',
              dispatchedTo: it.dispatchedTo?.trim() || null,
              itemPurpose: it.itemPurpose?.trim() || null,
              probableReturnDate: toDate(it.probableReturnDate),
              itemPassType: it.itemPassType || null,
              workOrderId: it.workOrderId || null,
              contactPersonDetails: it.contactPersonDetails?.trim() || null,
            })),
          },
        },
        include: GATEPASS_INCLUDE,
      });
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'EDIT',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, itemCount: items.length },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('Edit gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// OUTWARD v2 - Local Job / Outside dual flow
//
// LOCAL_JOB: PENDING_STORE → (store-approve) → PENDING_LOGISTICS
//            → (logistics-assign+dispatch) → IN_TRANSIT
//            → (stores-ack-arrival) → CLOSED  [returnable acks on RETURN; non-returnable acks on REACH]
//
// OUTSIDE:   PENDING_STORE → (store-approve) → PENDING_ACCOUNTS → (accounts-invoice)
//            → PENDING_STORE_REVIEW → (store-review) → PENDING_LOGISTICS
//            → (logistics-assign+dispatch w/ signed PDF) → IN_TRANSIT
//            → (logistics arrival-ack) → CLOSED  [or PENDING_RETURN if returnable]
//            → (stores-ack) → CLOSED  [returnable only]
//
// Legacy OUTWARD rows (kind=null, e.g. FIM /send-out) use the original
// PENDING_STORE → PENDING_ACCOUNTS → APPROVED path retained below.
// ──────────────────────────────────────────────────────────────────────────────

// PUT /api/gatepasses/:id/store-approve
// Stores reviews items + approves. For OUTSIDE, routes to PENDING_ACCOUNTS for invoice entry.
// For LOCAL_JOB, routes directly to PENDING_LOGISTICS (skipping accounts + store review).
// Legacy (kind=null) keeps the old behaviour: vehicleNo/driverName required, routes to PENDING_ACCOUNTS.
router.put('/:id/store-approve', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { driverName, vehicleNo, remarks, storeDelayRemark, items: itemUpdates } = req.body || {};

    const existing = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: { select: { id: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.status !== 'PENDING_STORE') {
      return res.status(400).json({ error: 'Gate pass is not awaiting Store Incharge approval' });
    }

    const isLegacy = !existing.kind;
    if (isLegacy) {
      if (!driverName?.trim()) return res.status(400).json({ error: 'Driver name is required' });
      if (!vehicleNo?.trim()) return res.status(400).json({ error: 'Vehicle number is required' });
    }

    const nextStatus = isLegacy
      ? 'PENDING_ACCOUNTS'
      : (existing.kind === 'OUTSIDE' ? 'PENDING_ACCOUNTS' : 'PENDING_LOGISTICS');

    const now = new Date();

    // 48-hour Stores SLA - measured from when the gate pass was raised (createdAt).
    // Past 48h the Store Incharge MUST record why the approval was delayed.
    const SLA_48H = 48 * 60 * 60 * 1000;
    const storeLate = existing.createdAt && (now - new Date(existing.createdAt).getTime()) > SLA_48H;
    if (storeLate && !storeDelayRemark?.trim()) {
      return res.status(400).json({ error: 'This gate pass is past the 48-hour Stores SLA. Please provide a delay remark explaining why.' });
    }
    if (storeDelayRemark?.trim()) {
      const check = validateReason(storeDelayRemark, { fieldLabel: 'delay remark' });
      if (!check.ok) return res.status(400).json({ error: check.error });
    }

    // Update per-item gatePassDetails and transportation if provided.
    //
    // OUTSIDE passes are the exception: their per-item "Gate Pass Details" are
    // owned by Accounts and entered at the /accounts-invoice step that follows,
    // so Stores only fills Transportation here. Anything the client sends for
    // gatePassDetails on an OUTSIDE pass is ignored rather than trusted.
    const detailsOwnedByAccounts = existing.kind === 'OUTSIDE';
    if (Array.isArray(itemUpdates) && itemUpdates.length > 0) {
      const ownItemIds = new Set(existing.items.map((it) => it.id));
      await Promise.all(
        itemUpdates
          .filter((iu) => iu && ownItemIds.has(iu.id))
          .map((iu) =>
            prisma.gatePassItem.update({
              where: { id: iu.id },
              data: {
                ...(detailsOwnedByAccounts ? {} : { gatePassDetails: iu.gatePassDetails?.trim() || null }),
                transportation: iu.transportation?.trim() || null,
              },
            })
          )
      );
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: nextStatus,
        driverName: isLegacy ? driverName.trim() : existing.driverName,
        vehicleNo: isLegacy ? vehicleNo.trim() : existing.vehicleNo,
        storeInchargeById: req.user.id,
        storeInchargeAt: now,
        remarks: remarks?.trim() || existing.remarks,
        storeDelayRemark: storeDelayRemark?.trim() || existing.storeDelayRemark,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'STORE_INCHARGE_APPROVAL',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, from: 'PENDING_STORE', to: nextStatus, kind: updated.kind },
        ipAddress: req.ip,
      },
    });

    const notifyMessage = {
      PENDING_ACCOUNTS: `${req.user.name} approved stores stage. Awaiting Accounts to add invoice details.`,
      PENDING_LOGISTICS: `${req.user.name} approved stores stage. Awaiting Logistics for vehicle assignment and dispatch.`,
    }[nextStatus] || `${req.user.name} approved stores stage.`;
    const notifyRole = {
      PENDING_ACCOUNTS: 'ACCOUNTING',
      PENDING_LOGISTICS: 'LOGISTICS',
    }[nextStatus] || 'STORE_MANAGER';
    await notify({
      type: 'GATE_PASS_STAGE',
      title: `Gate Pass ${updated.passNumber}: stores approved`,
      message: notifyMessage,
      targetRole: notifyRole,
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Store Incharge approval error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/accounts-invoice
// OUTSIDE only: Accounts attaches invoice / DC numbers, fills the per-item Gate
// Pass Details, and forwards to Stores for final review. The per-item details sit
// with Accounts (not Stores) on outward OUTSIDE passes - Stores only supplies the
// Transportation column at its own step.
// (Replaces the old /accounts-approve for v2; legacy rows still use /accounts-approve below.)
// Multipart (field `receipt` = the gate pass receipt, PDF or image - required)
// or JSON. `passType` lets Accounts correct the pass type (Returnable /
// Non-Returnable / Delivery Challan / Invoice); it is applied to the pass and to
// every RAPS line - FIM lines always stay Delivery Challan.
const acceptReceipt = (req, res, next) => gatePassReceiptUpload.single('receipt')(req, res, (err) => {
  if (err) return res.status(400).json({ error: err.message || 'Receipt upload failed' });
  next();
});
// Multipart sends every field as text; the item list arrives as JSON.
const parseJsonField = (v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return undefined; }
};

router.put('/:id/accounts-invoice', authenticate, authorize('ACCOUNTING', 'FINANCE', 'ADMIN'), acceptReceipt, async (req, res) => {
  try {
    const { invoiceNo, dcNo, remarks, accountsDelayRemark, passType: rawPassType } = req.body || {};
    const itemUpdates = parseJsonField(req.body?.items);

    const existing = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: { select: { id: true, sourceInwardGatePassItemId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.kind !== 'OUTSIDE') {
      return res.status(400).json({ error: 'Invoice step applies to OUTSIDE gate passes only' });
    }
    const passType = rawPassType ? String(rawPassType) : null;
    if (passType && !PASS_TYPES.includes(passType)) {
      return res.status(400).json({ error: 'Invalid gate pass type' });
    }
    const receiptUrl = req.file ? publicUrlFor('gatepass-receipts', req.file.filename) : null;
    if (!receiptUrl && !existing.accountsReceiptUrl) {
      return res.status(400).json({ error: 'Attach the gate pass receipt (PDF or photo) before forwarding.' });
    }
    if (existing.status !== 'PENDING_ACCOUNTS') {
      return res.status(400).json({ error: 'Gate pass is not awaiting Accounts' });
    }
    if (!invoiceNo?.trim() && !dcNo?.trim()) {
      return res.status(400).json({ error: 'Invoice No or DC No is required' });
    }

    const now = new Date();

    // 48-hour Accounts SLA - measured from when the pass reached Accounts
    // (storeInchargeAt). Past 48h, Accounts MUST record why it was delayed.
    const SLA_48H = 48 * 60 * 60 * 1000;
    const accountsSince = existing.storeInchargeAt || existing.createdAt;
    const accountsLate = accountsSince && (now - new Date(accountsSince).getTime()) > SLA_48H;
    if (accountsLate && !accountsDelayRemark?.trim()) {
      return res.status(400).json({ error: 'This gate pass is past the 48-hour Accounts SLA. Please provide a delay remark explaining why.' });
    }
    if (accountsDelayRemark?.trim()) {
      const check = validateReason(accountsDelayRemark, { fieldLabel: 'delay remark' });
      if (!check.ok) return res.status(400).json({ error: check.error });
    }

    // Per-item Gate Pass Details - Accounts owns this column on OUTWARD OUTSIDE
    // passes. Transportation is left alone: that stays with Stores.
    if (Array.isArray(itemUpdates) && itemUpdates.length > 0) {
      const ownItemIds = new Set(existing.items.map((it) => it.id));
      await Promise.all(
        itemUpdates
          .filter((iu) => iu && ownItemIds.has(iu.id))
          .map((iu) =>
            prisma.gatePassItem.update({
              where: { id: iu.id },
              data: { gatePassDetails: iu.gatePassDetails?.trim() || null },
            })
          )
      );
    }

    // Pass type corrected by Accounts: the pass and its RAPS lines follow; FIM
    // lines (customer property going back) stay Delivery Challan.
    if (passType && passType !== existing.passType) {
      const rapsItemIds = existing.items.filter((it) => !it.sourceInwardGatePassItemId).map((it) => it.id);
      if (rapsItemIds.length) {
        await prisma.gatePassItem.updateMany({
          where: { id: { in: rapsItemIds } },
          data: {
            itemPassType: passType,
            ...(passType === 'RETURNABLE' ? {} : { probableReturnDate: null }),
          },
        });
      }
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'PENDING_STORE_REVIEW',
        ...(passType ? { passType } : {}),
        ...(receiptUrl ? {
          accountsReceiptUrl: receiptUrl,
          accountsReceiptName: req.file.originalname || null,
          accountsReceiptAt: now,
        } : {}),
        invoiceNo: invoiceNo?.trim() || existing.invoiceNo,
        dcNo: dcNo?.trim() || existing.dcNo,
        remarks: remarks?.trim() || existing.remarks,
        accountsDelayRemark: accountsDelayRemark?.trim() || existing.accountsDelayRemark,
        accountsById: req.user.id,
        accountsAt: now,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'ACCOUNTS_INVOICE',
        entity: 'GatePass',
        entityId: updated.id,
        details: {
          passNumber: updated.passNumber, invoiceNo: updated.invoiceNo, dcNo: updated.dcNo,
          ...(passType && passType !== existing.passType ? { passTypeFrom: existing.passType, passTypeTo: passType } : {}),
          ...(receiptUrl ? { receipt: receiptUrl } : {}),
        },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_STAGE',
      title: `Gate Pass ${updated.passNumber}: invoice added`,
      message: `${req.user.name} (Accounts) added invoice details. Awaiting Stores final review.`,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Accounts invoice error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/accounts-receipt - Accounts replaces (or adds, on an
// older pass) the gate pass receipt after the invoice step. Multipart field
// `receipt` (PDF / PNG / JPG). Not allowed on a rejected pass.
router.put('/:id/accounts-receipt', authenticate, authorize('ACCOUNTING', 'FINANCE', 'ADMIN'), acceptReceipt, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose the receipt file (PDF or photo).' });
    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id }, select: { id: true, passNumber: true, status: true, kind: true, direction: true, accountsReceiptUrl: true } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.direction !== 'OUTWARD' || existing.status === 'REJECTED') {
      return res.status(400).json({ error: 'A receipt can only be attached to a live outward gate pass.' });
    }
    const url = publicUrlFor('gatepass-receipts', req.file.filename);
    const updated = await prisma.gatePass.update({
      where: { id: existing.id },
      data: { accountsReceiptUrl: url, accountsReceiptName: req.file.originalname || null, accountsReceiptAt: new Date() },
      include: GATEPASS_INCLUDE,
    });
    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'GATE_PASS_RECEIPT',
        entity: 'GatePass',
        entityId: existing.id,
        details: { passNumber: existing.passNumber, from: existing.accountsReceiptUrl, to: url },
        ipAddress: req.ip,
      },
    });
    res.json(updated);
  } catch (error) {
    console.error('Gate pass receipt error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/store-review
// Stores final review (both LOCAL_JOB and OUTSIDE). Forwards to Logistics for vehicle assignment.
router.put('/:id/store-review', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { remarks } = req.body || {};
    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (!existing.kind) return res.status(400).json({ error: 'Only v2 (LOCAL_JOB/OUTSIDE) gate passes use store-review' });
    if (existing.status !== 'PENDING_STORE_REVIEW') {
      return res.status(400).json({ error: 'Gate pass is not awaiting Stores review' });
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'PENDING_LOGISTICS',
        remarks: remarks?.trim() || existing.remarks,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'STORE_REVIEW',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, kind: updated.kind },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_STAGE',
      title: `Gate Pass ${updated.passNumber}: ready for logistics`,
      message: `${req.user.name} completed stores review. Logistics, please assign a vehicle.`,
      targetRole: 'LOGISTICS',
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Store review error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/logistics-assign
// Logistics assigns a vehicle (and optionally a driver) from the registers.
// For multi-gatepass dispatches, callers should hit POST /api/vehicle-trips
// instead - that creates a single Trip and attaches multiple gatepasses to it.
router.put('/:id/logistics-assign', authenticate, authorize('LOGISTICS', 'ADMIN'), async (req, res) => {
  try {
    const { vehicleId, driverId, privateVehicle } = req.body || {};
    if (!vehicleId && !privateVehicle) {
      return res.status(400).json({ error: 'vehicleId or privateVehicle details are required' });
    }

    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (!existing.kind) return res.status(400).json({ error: 'Only v2 (LOCAL_JOB/OUTSIDE) gate passes use logistics assignment' });
    if (existing.status !== 'PENDING_LOGISTICS') {
      return res.status(400).json({ error: 'Gate pass is not awaiting Logistics' });
    }

    // ── Private / hired vehicle: not in the register. Store details inline. ──
    if (privateVehicle && !vehicleId) {
      const regNumber = (privateVehicle.regNumber || '').trim();
      const pvDriverName = (privateVehicle.driverName || '').trim();
      const pvDriverPhone = (privateVehicle.driverPhone || '').trim() || null;
      if (!regNumber) return res.status(400).json({ error: 'Private vehicle number is required' });
      if (!pvDriverName) return res.status(400).json({ error: 'Driver name is required for a private vehicle' });

      const updatedPrivate = await prisma.gatePass.update({
        where: { id: req.params.id },
        data: {
          assignedVehicleId: null,
          assignedDriverId: null,
          privateVehicle: true,
          vehicleNo: regNumber.toUpperCase(),
          driverName: pvDriverName,
          driverPhone: pvDriverPhone,
          logisticsById: req.user.id,
          logisticsAt: new Date(),
        },
        include: GATEPASS_INCLUDE,
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user.id,
          action: 'LOGISTICS_ASSIGN_VEHICLE',
          entity: 'GatePass',
          entityId: updatedPrivate.id,
          details: {
            passNumber: updatedPrivate.passNumber,
            privateVehicle: true,
            vehicleNo: updatedPrivate.vehicleNo,
            driverName: updatedPrivate.driverName,
          },
          ipAddress: req.ip,
        },
      });

      return res.json(updatedPrivate);
    }

    const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
    if (!vehicle) return res.status(400).json({ error: 'Vehicle not found' });
    if (vehicle.status !== 'ACTIVE') return res.status(400).json({ error: 'Vehicle is not ACTIVE' });

    let driver = null;
    if (driverId) {
      driver = await prisma.driver.findUnique({ where: { id: driverId } });
      if (!driver) return res.status(400).json({ error: 'Driver not found' });
      if (driver.status !== 'ACTIVE') return res.status(400).json({ error: 'Driver is not ACTIVE' });
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        assignedVehicleId: vehicle.id,
        assignedDriverId: driver?.id || null,
        privateVehicle: false,
        logisticsById: req.user.id,
        logisticsAt: new Date(),
        vehicleNo: vehicle.regNumber,
        driverName: driver?.name || vehicle.driverName,
        driverPhone: driver?.phone || vehicle.driverPhone || null,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'LOGISTICS_ASSIGN_VEHICLE',
        entity: 'GatePass',
        entityId: updated.id,
        details: {
          passNumber: updated.passNumber,
          vehicleId: vehicle.id, regNumber: vehicle.regNumber,
          driverId: driver?.id || null, driverName: driver?.name || null,
        },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('Logistics assign error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/gatepasses/:id/logistics-dispatch
// Logistics confirms dispatch. For OUTSIDE, requires the driver-signed PDF upload.
// Multipart: field `signedPdf` (PDF). Body fields: remarks.
router.post('/:id/logistics-dispatch', authenticate, authorize('LOGISTICS', 'ADMIN'),
  (req, res, next) => {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.startsWith('multipart/form-data')) return next();
    fimGpUpload.single('signedPdf')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Signed PDF upload failed' });
      next();
    });
  },
  async (req, res) => {
    try {
      const { remarks } = req.body || {};
      const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
      if (!existing.kind) return res.status(400).json({ error: 'Only v2 gate passes use logistics-dispatch' });
      if (existing.status !== 'PENDING_LOGISTICS') {
        return res.status(400).json({ error: 'Gate pass is not awaiting Logistics dispatch' });
      }
      if (!existing.assignedVehicleId && !existing.privateVehicle) {
        return res.status(400).json({ error: 'Assign a vehicle before dispatching' });
      }
      if (existing.kind === 'OUTSIDE' && !req.file) {
        return res.status(400).json({ error: 'Driver-signed delivery PDF is required for OUTSIDE dispatch' });
      }

      const signedPdfUrl = req.file ? publicUrlFor('fim-gp', req.file.filename) : null;

      const updated = await prisma.gatePass.update({
        where: { id: req.params.id },
        data: {
          status: 'IN_TRANSIT',
          dispatchedAt: new Date(),
          signedDeliveryPdfUrl: signedPdfUrl || existing.signedDeliveryPdfUrl,
          remarks: remarks?.trim() || existing.remarks,
        },
        include: GATEPASS_INCLUDE,
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user.id,
          action: 'LOGISTICS_DISPATCH',
          entity: 'GatePass',
          entityId: updated.id,
          details: { passNumber: updated.passNumber, kind: updated.kind, hasSignedPdf: !!signedPdfUrl },
          ipAddress: req.ip,
        },
      });

      // Notify the right party for arrival ack.
      if (updated.kind === 'OUTSIDE') {
        await notify({
          type: 'GATE_PASS_STAGE',
          title: `Gate Pass ${updated.passNumber}: in transit`,
          message: `${req.user.name} dispatched vehicle ${updated.vehicleNo || ''}. Logistics, please acknowledge arrival once the consignment reaches the office.`,
          targetRole: 'LOGISTICS',
          sentById: req.user.id,
        });
      } else {
        await notify({
          type: 'GATE_PASS_STAGE',
          title: `Gate Pass ${updated.passNumber}: in transit`,
          message: `${req.user.name} dispatched vehicle ${updated.vehicleNo || ''}. Stores, please acknowledge ${updated.passType === 'RETURNABLE' ? 'return' : 'arrival'} when applicable.`,
          targetRole: 'STORE_MANAGER',
          sentById: req.user.id,
        });
      }

      res.json(updated);
    } catch (error) {
      console.error('Logistics dispatch error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  }
);

// PUT /api/gatepasses/:id/arrival-ack
// OUTSIDE only: Logistics confirms the consignment reached the destination office.
//  * Non-returnable → status CLOSED (final).
//  * Returnable     → status PENDING_RETURN (waiting for Stores to ack the return).
router.put('/:id/arrival-ack', authenticate, authorize('LOGISTICS', 'ADMIN'), async (req, res) => {
  try {
    const { reachedDate, remarks } = req.body || {};
    if (!reachedDate) return res.status(400).json({ error: 'reachedDate is required' });

    const existing = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: { select: { sourceInwardGatePassItemId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.kind !== 'OUTSIDE') return res.status(400).json({ error: 'Arrival ack applies to OUTSIDE only' });
    // A FIM return reaching the customer IS the FIM going back - stamp it as
    // the actual return date so the FIM Status register shows it returned.
    const isFimReturnPass = existing.items.some((it) => it.sourceInwardGatePassItemId);
    if (existing.status !== 'IN_TRANSIT') return res.status(400).json({ error: 'Gate pass is not in transit' });

    const now = new Date();
    const isReturnable = existing.passType === 'RETURNABLE';
    const nextStatus = isReturnable ? 'PENDING_RETURN' : 'CLOSED';
    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: nextStatus,
        reachedDate: new Date(reachedDate),
        ...(isFimReturnPass ? { actualReturnDate: new Date(reachedDate), returnedBy: req.user.name } : {}),
        siteOfficeAckById: req.user.id,
        siteOfficeAckAt: now,
        remarks: remarks?.trim() || existing.remarks,
        // Only stamp final approval when the pass actually closes.
        approvedById: isReturnable ? existing.approvedById : req.user.id,
        approvedAt: isReturnable ? existing.approvedAt : now,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'LOGISTICS_ARRIVAL_ACK',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, reachedDate: updated.reachedDate, nextStatus },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_APPROVED',
      title: isReturnable
        ? `Gate Pass ${updated.passNumber}: arrived - awaiting return`
        : `Gate Pass ${updated.passNumber}: arrived`,
      message: isReturnable
        ? `${req.user.name} confirmed arrival on ${new Date(reachedDate).toLocaleDateString()}. Stores will close once material is returned.`
        : `${req.user.name} confirmed arrival on ${new Date(reachedDate).toLocaleDateString()}. Gate pass closed.`,
      targetUserId: updated.createdById,
      sentById: req.user.id,
    });

    // For returnable, also nudge stores so they can close on receipt.
    if (isReturnable) {
      await notify({
        type: 'GATE_PASS_STAGE',
        title: `Gate Pass ${updated.passNumber}: awaiting return`,
        message: `Material reached the destination office. Acknowledge return when items are back at stores.`,
        targetRole: 'STORE_MANAGER',
        sentById: req.user.id,
      });
    }

    res.json(updated);
  } catch (error) {
    console.error('Arrival ack error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/stores-ack
// Stores closes the gate pass.
//  * LOCAL_JOB (RETURNABLE or NON_RETURNABLE) from IN_TRANSIT.
//  * OUTSIDE RETURNABLE from PENDING_RETURN (Logistics already confirmed arrival).
router.put('/:id/stores-ack', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { remarks } = req.body || {};

    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });

    const isReturnable = existing.passType === 'RETURNABLE';
    const isLocal = existing.kind === 'LOCAL_JOB';
    const isOutside = existing.kind === 'OUTSIDE';

    const validLocal = isLocal && existing.status === 'IN_TRANSIT';
    const validOutsideReturn = isOutside && isReturnable && existing.status === 'PENDING_RETURN';
    if (!validLocal && !validOutsideReturn) {
      return res.status(400).json({ error: 'Stores ack is not applicable for this gate pass right now' });
    }

    const now = new Date();
    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'CLOSED',
        localReturnedAt: isReturnable ? now : existing.localReturnedAt,
        localReturnedById: req.user.id,
        // A pass that also carried FIM already holds the date the FIM reached the
        // customer (stamped at arrival) - the FIM register reads it, so keep it.
        actualReturnDate: isReturnable && !existing.actualReturnDate ? now : existing.actualReturnDate,
        remarks: remarks?.trim() || existing.remarks,
        approvedById: req.user.id,
        approvedAt: now,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: isReturnable ? 'STORES_RETURN_ACK' : 'STORES_ARRIVAL_ACK',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, kind: updated.kind, passType: updated.passType },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_APPROVED',
      title: `Gate Pass ${updated.passNumber}: closed`,
      message: `${req.user.name} acknowledged ${isReturnable ? 'return' : 'arrival'}. Gate pass closed.`,
      targetUserId: updated.createdById,
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Stores ack error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/accounts-approve - LEGACY (kind=null OUTWARD rows, e.g. FIM /send-out)
router.put('/:id/accounts-approve', authenticate, authorize('ACCOUNTING', 'FINANCE', 'ADMIN'), async (req, res) => {
  try {
    const { accountsDelayRemark } = req.body || {};
    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.kind) {
      return res.status(400).json({ error: 'Use /accounts-invoice for v2 OUTSIDE gate passes' });
    }
    if (existing.status !== 'PENDING_ACCOUNTS') {
      return res.status(400).json({ error: 'Gate pass is not awaiting Accounts approval' });
    }

    const now = new Date();

    // 48-hour Accounts SLA - measured from when the pass reached Accounts
    // (storeInchargeAt). Past 48h, Accounts MUST record why it was delayed.
    const SLA_48H = 48 * 60 * 60 * 1000;
    const accountsSince = existing.storeInchargeAt || existing.createdAt;
    const accountsLate = accountsSince && (now - new Date(accountsSince).getTime()) > SLA_48H;
    if (accountsLate && !accountsDelayRemark?.trim()) {
      return res.status(400).json({ error: 'This gate pass is past the 48-hour Accounts SLA. Please provide a delay remark explaining why.' });
    }
    if (accountsDelayRemark?.trim()) {
      const check = validateReason(accountsDelayRemark, { fieldLabel: 'delay remark' });
      if (!check.ok) return res.status(400).json({ error: check.error });
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'APPROVED',
        accountsDelayRemark: accountsDelayRemark?.trim() || existing.accountsDelayRemark,
        accountsById: req.user.id,
        accountsAt: now,
        approvedById: req.user.id,
        approvedAt: now,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'ACCOUNTS_FINAL_APPROVAL',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, from: 'PENDING_ACCOUNTS', to: 'APPROVED' },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_APPROVED',
      title: `Gate Pass Approved: ${updated.passNumber}`,
      message: `${req.user.name} (Accounts) approved the gate pass. It is now active.`,
      targetUserId: updated.createdById,
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Accounts approval error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/reject - any approver can reject at their stage
router.put('/:id/reject', authenticate, async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !reason.trim()) return res.status(400).json({ error: 'Rejection reason is required' });
    const reasonCheck = validateReason(reason, { fieldLabel: 'rejection reason' });
    if (!reasonCheck.ok) return res.status(400).json({ error: reasonCheck.error });

    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });

    const stageRole = {
      PENDING_STORE: ['STORE_MANAGER', 'ADMIN'],
      PENDING_ACCOUNTS: ['ACCOUNTING', 'FINANCE', 'ADMIN'],
      PENDING_STORE_REVIEW: ['STORE_MANAGER', 'ADMIN'],
      PENDING_LOGISTICS: ['LOGISTICS', 'ADMIN'],
    }[existing.status];

    if (!stageRole) return res.status(400).json({ error: 'Gate pass cannot be rejected at this stage' });
    if (!stageRole.includes(req.user.role)) return res.status(403).json({ error: 'Not authorised to reject at this stage' });

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: { status: 'REJECTED', rejectedReason: reason.trim() },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'REJECT',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, reason: reason.trim(), at: existing.status },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_REJECTED',
      title: `Gate Pass Rejected: ${updated.passNumber}`,
      message: `${req.user.name} rejected the request. Reason: ${reason.trim()}`,
      targetUserId: updated.createdById,
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Reject gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/return - mark returnable items as returned
router.put('/:id/return', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { returnedBy, actualReturnDate, remarks } = req.body;

    const existing = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: true },
    });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (!['APPROVED', 'OPEN'].includes(existing.status)) {
      return res.status(400).json({ error: 'Only approved gate passes can be marked as returned' });
    }

    const hasReturnable =
      existing.passType === 'RETURNABLE' ||
      existing.items.some((it) => it.itemPassType === 'RETURNABLE');
    if (!hasReturnable) {
      return res.status(400).json({ error: 'No returnable items on this gate pass' });
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'RETURNED',
        returnedBy: returnedBy || req.user.name,
        actualReturnDate: actualReturnDate ? new Date(actualReturnDate) : new Date(),
        remarks: remarks != null ? remarks : existing.remarks,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'RETURN',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('Return gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/accept-inward - Stores accepts inward gate pass items into Products.
// Body: { items: [{ itemId, productId?, newProduct?: {name, materialType, unit}, quantity, batchNumber? }] }
// Each item entry inwards the customer's material as FIM into either an existing Product
// or a freshly created one, and links the ProductBatch back to the source inward item.
router.put('/:id/accept-inward', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item to accept is required' });
    }

    const gatePass = await prisma.gatePass.findUnique({
      where: { id: req.params.id },
      include: { items: true },
    });
    if (!gatePass) return res.status(404).json({ error: 'Gate pass not found' });
    if (gatePass.direction !== 'INWARD') {
      return res.status(400).json({ error: 'Only INWARD gate passes can be accepted into stores' });
    }
    if (gatePass.inwardKind === 'DIRECT_TO_UNIT') {
      return res.status(400).json({ error: 'Direct-to-unit FIM does not go through stores acceptance - the destination unit marks it Collected.' });
    }
    if (!['PENDING_ACCEPTANCE', 'ACCEPTED'].includes(gatePass.status)) {
      return res.status(400).json({ error: `Gate pass is in status ${gatePass.status}; cannot accept items` });
    }

    const itemMap = new Map(gatePass.items.map(i => [i.id, i]));
    for (const row of items) {
      const src = itemMap.get(row.itemId);
      if (!src) return res.status(400).json({ error: `Item ${row.itemId} not on this gate pass` });
      const qty = parseFloat(row.quantity);
      if (!qty || qty <= 0) return res.status(400).json({ error: `Item ${src.description}: positive quantity required` });
      const remainingToInward = (src.quantity || 0) - (src.inwardedQty || 0);
      if (qty > remainingToInward + 1e-9) {
        return res.status(400).json({ error: `Item ${src.description}: cannot inward ${qty} (only ${remainingToInward} remaining)` });
      }
      if (!row.productId && !row.newProduct) {
        return res.status(400).json({ error: `Item ${src.description}: choose an existing product or provide newProduct details` });
      }
      if (row.newProduct && (!row.newProduct.name || !row.newProduct.name.trim())) {
        return res.status(400).json({ error: `Item ${src.description}: new product requires a name` });
      }
    }

    const owningUnitId = req.user.unitId || null;

    const out = await prisma.$transaction(async (tx) => {
      const created = [];
      for (const row of items) {
        const src = itemMap.get(row.itemId);
        const qty = parseFloat(row.quantity);

        let productId = row.productId;
        let product;
        if (!productId) {
          // Create new product (FIM product), retry SKU collisions. The chosen
          // material type is kept for description only - the identifier comes
          // from the FIM series, never from that category's code block, because
          // customer property must not spend Master Data register numbers.
          const matType = normalizeMaterialType(row.newProduct.materialType || 'Others');
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              const sku = await generateFimProductSku(tx);
              product = await tx.product.create({
                data: {
                  name: row.newProduct.name.trim(),
                  sku,
                  category: matType,
                  unit: row.newProduct.unit || src.unit || 'pcs',
                  currentStock: 0, // we'll increment below
                  isActive: true,
                  isCustomerProperty: true,
                },
              });
              productId = product.id;
              break;
            } catch (err) {
              if (!isUniqueViolation(err) || attempt === 4) throw err;
            }
          }
        } else {
          product = await tx.product.findUnique({ where: { id: productId } });
          if (!product) throw new Error(`Product ${productId} not found`);
        }

        const updatedProduct = await tx.product.update({
          where: { id: productId },
          data: { currentStock: { increment: qty } },
        });

        const movement = await tx.stockMovement.create({
          data: {
            productId,
            type: 'IN',
            quantity: qty,
            batchNumber: row.batchNumber || null,
            referenceType: 'InwardGatePass',
            referenceId: gatePass.id,
            notes: `FIM from ${gatePass.customerName || 'customer'} (Customer GP ${gatePass.customerGatePassNo || '-'})`,
            performedBy: req.user.id,
            unitId: owningUnitId,
          },
        });

        const batch = await tx.productBatch.create({
          data: {
            productId,
            batchNo: row.batchNumber || null,
            quantity: qty,
            remaining: qty,
            referenceType: 'InwardGatePass',
            referenceId: movement.id,
            notes: `FIM ${gatePass.passNumber} · ${src.description}`,
            createdById: req.user.id,
            isFim: true,
            sourceInwardGatePassId: gatePass.id,
            sourceInwardGatePassItemId: src.id,
          },
        });

        if (owningUnitId) {
          await tx.productUnitStock.upsert({
            where: { productId_unitId: { productId, unitId: owningUnitId } },
            update: { quantity: { increment: qty } },
            create: { productId, unitId: owningUnitId, quantity: qty },
          });
        }

        await tx.gatePassItem.update({
          where: { id: src.id },
          data: { inwardedQty: { increment: qty } },
        });

        created.push({ product: updatedProduct, movement, batch, sourceItemId: src.id });
      }

      // After all items processed, decide gate pass status.
      const refreshed = await tx.gatePass.findUnique({
        where: { id: gatePass.id },
        include: { items: true },
      });
      const allFullyInwarded = refreshed.items.every(i => (i.inwardedQty || 0) + 1e-9 >= (i.quantity || 0));
      const newStatus = allFullyInwarded ? 'ACCEPTED' : 'PENDING_ACCEPTANCE';
      if (newStatus !== refreshed.status) {
        await tx.gatePass.update({ where: { id: gatePass.id }, data: { status: newStatus } });
      }

      return { created, status: newStatus };
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'INWARD_ACCEPT',
        entity: 'GatePass',
        entityId: gatePass.id,
        details: {
          passNumber: gatePass.passNumber,
          itemsAccepted: out.created.length,
          newStatus: out.status,
        },
        ipAddress: req.ip,
      },
    });

    const updated = await prisma.gatePass.findUnique({
      where: { id: gatePass.id },
      include: GATEPASS_INCLUDE,
    });
    res.json(updated);
  } catch (error) {
    console.error('Accept inward gate pass error:', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/collect - Unit Manager marks a DIRECT_TO_UNIT inward FIM as collected.
// Collection status stays on the gatepass itself (no product-list entry, no stock movement).
router.put('/:id/collect', authenticate, authorize('MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const gatePass = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!gatePass) return res.status(404).json({ error: 'Gate pass not found' });
    if (gatePass.direction !== 'INWARD' || gatePass.inwardKind !== 'DIRECT_TO_UNIT') {
      return res.status(400).json({ error: 'Only direct-to-unit inward FIM can be marked Collected' });
    }
    if (gatePass.collectedAt) {
      return res.status(400).json({ error: 'Gate pass is already marked Collected' });
    }
    // Only a manager of the destination unit (or Admin) can mark it collected.
    if (req.user.role !== 'ADMIN' && req.user.unitId !== gatePass.destinationUnitId) {
      return res.status(403).json({ error: 'Only a manager of the destination unit can mark this Collected' });
    }

    const now = new Date();
    const updated = await prisma.gatePass.update({
      where: { id: gatePass.id },
      data: {
        status: 'ACCEPTED',
        collectedAt: now,
        collectedById: req.user.id,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'INWARD_COLLECTED',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber, destinationUnitId: updated.destinationUnitId },
        ipAddress: req.ip,
      },
    });

    await notify({
      type: 'GATE_PASS_COLLECTED',
      title: `FIM collected: ${updated.passNumber}`,
      message: `${req.user.name} marked direct-to-unit FIM ${updated.passNumber} as collected by ${updated.destinationUnit?.name || 'their unit'}.`,
      targetUserId: updated.createdById,
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('Collect gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/:id/close - close the gate pass
router.put('/:id/close', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { remarks } = req.body;

    const existing = await prisma.gatePass.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Gate pass not found' });
    if (existing.status === 'CLOSED') {
      return res.status(400).json({ error: 'Gate pass is already closed' });
    }

    const updated = await prisma.gatePass.update({
      where: { id: req.params.id },
      data: {
        status: 'CLOSED',
        remarks: remarks != null ? remarks : existing.remarks,
      },
      include: GATEPASS_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'CLOSE',
        entity: 'GatePass',
        entityId: updated.id,
        details: { passNumber: updated.passNumber },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('Close gate pass error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ──── FIM Batch Assignment + One-shot Unit Acceptance ────
// These live on the FIM batch (ProductBatch with isFim=true) created by accept-inward.
// Workflow: Stores assigns a FIM batch to a unit → the unit's manager clicks Accept
// with a remark. Acceptance is final; no MIV required.

const BATCH_FIM_INCLUDE = {
  product: { select: { id: true, name: true, sku: true, unit: true } },
  assignedToUnit: UNIT_SELECT,
  assignedBy: USER_SELECT,
  unitAcceptedBy: USER_SELECT,
  readyToSendOutBy: USER_SELECT,
  sourceInwardGatePass: {
    select: {
      id: true, passNumber: true, customerName: true, customerGatePassNo: true,
      customerGatePassDate: true, customerGpDocType: true, customerGpPdfUrl: true,
      // Entry-level customer test reports (per-line ones come with the item).
      testReports: { where: { gatePassItemId: null }, orderBy: { createdAt: 'asc' } },
    },
  },
  sourceInwardGatePassItem: {
    select: {
      id: true, description: true, probableReturnDate: true, itemPassType: true,
      testReports: { orderBy: { createdAt: 'asc' } },
    },
  },
};

// The FIM lifecycle, in order. Each stage is defined by which columns are set,
// so a batch's stage is always derivable from the row rather than stored twice.
const FIM_STAGES = ['IN_STORES', 'ASSIGNED', 'ACCEPTED', 'READY_TO_SEND'];

const fimStageOf = (batch) => {
  if (batch.readyToSendOutAt) return 'READY_TO_SEND';
  if (batch.unitAcceptedAt) return 'ACCEPTED';
  if (batch.assignedToUnitId) return 'ASSIGNED';
  return 'IN_STORES';
};

// PUT /api/gatepasses/fim-batches/:id/status - ADMIN status override.
//
// The normal transitions are deliberately one-way: assignment locks on
// acceptance, acceptance is final, ready can only follow acceptance. That is
// right for day-to-day use but leaves no way to correct a mistake - a FIM
// accepted by the wrong unit was stuck there permanently. This lets an admin
// set the batch to any stage and writes EVERY dependent column to match, so the
// row can never end up half-way between two stages (accepted with no unit,
// ready without acceptance, and so on).
//
// Body: { status, unitId?, remark?, note?, reason }
router.put('/fim-batches/:id/status', authenticate, authorize('ADMIN'), async (req, res) => {
  try {
    const { status, unitId, remark, note, reason } = req.body || {};
    if (!FIM_STAGES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${FIM_STAGES.join(', ')}` });
    }

    // An override rewrites someone else's recorded action, so it has to say why.
    const check = validateReason(reason, { fieldLabel: 'reason for the status change' });
    if (!check.ok) return res.status(400).json({ error: check.error });

    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: {
        product: { select: { id: true, name: true } },
        assignedToUnit: { select: { id: true, name: true, code: true } },
        sourceInwardGatePassItem: { include: { outwardLinkedItems: { where: LIVE_OUTWARD_LINK, select: { id: true } } } },
      },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches have a FIM status' });

    // Once Stores has raised the return gate pass the material is on its way
    // back to the customer. Rewinding the batch would leave that outward pass
    // pointing at a batch that claims it was never sent, so this is refused
    // rather than silently allowed.
    if ((batch.sourceInwardGatePassItem?.outwardLinkedItems || []).length > 0) {
      return res.status(400).json({
        error: 'Return gate pass already created for this FIM - cancel that gate pass before changing the status.',
      });
    }

    const from = fimStageOf(batch);
    const targetUnitId = unitId || batch.assignedToUnitId;
    const unitChanged = !!(unitId && unitId !== batch.assignedToUnitId);

    if (status !== 'IN_STORES') {
      if (!targetUnitId) return res.status(400).json({ error: 'A unit is required for this status' });
      const unit = await prisma.unit.findUnique({ where: { id: targetUnitId } });
      if (!unit) return res.status(400).json({ error: 'Unit not found' });
    }

    // Acceptance carries a remark; keep the original when one already exists so
    // an override doesn't wipe what the unit actually wrote.
    const acceptRemark = (remark && String(remark).trim()) || batch.unitAcceptedRemarks;
    if ((status === 'ACCEPTED' || status === 'READY_TO_SEND') && !acceptRemark) {
      return res.status(400).json({ error: 'An acceptance remark is required for this status' });
    }

    const now = new Date();
    const wantAssigned = status !== 'IN_STORES';
    const wantAccepted = status === 'ACCEPTED' || status === 'READY_TO_SEND';
    const wantReady = status === 'READY_TO_SEND';

    // Preserve who did what when a stage was already reached and stays reached -
    // an override should correct the record, not rewrite genuine history. A
    // change of unit makes the assignment new, so that one is re-attributed.
    const keepAssignment = batch.assignedToUnitId && !unitChanged;
    const keepAcceptance = batch.unitAcceptedAt && wantAccepted && !unitChanged;
    const keepReady = batch.readyToSendOutAt && wantReady;

    const data = {
      assignedToUnitId: wantAssigned ? targetUnitId : null,
      assignedAt: wantAssigned ? (keepAssignment ? batch.assignedAt : now) : null,
      assignedById: wantAssigned ? (keepAssignment ? batch.assignedById : req.user.id) : null,

      unitAcceptedAt: wantAccepted ? (keepAcceptance ? batch.unitAcceptedAt : now) : null,
      unitAcceptedById: wantAccepted ? (keepAcceptance ? batch.unitAcceptedById : req.user.id) : null,
      unitAcceptedRemarks: wantAccepted ? acceptRemark : null,

      readyToSendOutAt: wantReady ? (keepReady ? batch.readyToSendOutAt : now) : null,
      readyToSendOutById: wantReady ? (keepReady ? batch.readyToSendOutById : req.user.id) : null,
      readyToSendOutNote: wantReady
        ? ((note && String(note).trim()) || batch.readyToSendOutNote || null)
        : null,
    };

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data,
      include: BATCH_FIM_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_STATUS_OVERRIDE',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: {
          productId: updated.productId,
          from,
          to: status,
          fromUnitId: batch.assignedToUnitId || null,
          toUnitId: updated.assignedToUnitId || null,
          reason: check.cleaned,
        },
        ipAddress: req.ip,
      },
    });

    // Tell everyone whose view of this FIM just changed: the unit it left, the
    // unit it landed on, and Stores (who own the return leg).
    const affectedUnitIds = [...new Set([batch.assignedToUnitId, updated.assignedToUnitId].filter(Boolean))];
    const managers = affectedUnitIds.length
      ? await prisma.user.findMany({
          where: { role: 'MANAGER', unitId: { in: affectedUnitIds }, isActive: true },
          select: { id: true },
        })
      : [];
    const stageLabel = { IN_STORES: 'back to Stores', ASSIGNED: 'Assigned', ACCEPTED: 'Accepted', READY_TO_SEND: 'Ready to send out' };
    const unitLabel = updated.assignedToUnit?.name || updated.assignedToUnit?.code || 'Stores';
    const message = `${req.user.name} changed FIM ${updated.product.name} (qty ${updated.quantity}) from ${stageLabel[from]} to ${stageLabel[status]}${wantAssigned ? ` (${unitLabel})` : ''}. Reason: ${check.cleaned}`;

    for (const m of managers) {
      await notify({
        type: 'GATE_PASS_INWARD',
        title: `FIM status changed: ${updated.product.name}`,
        message,
        targetUserId: m.id,
        sentById: req.user.id,
      });
    }
    await notify({
      type: 'GATE_PASS_INWARD',
      title: `FIM status changed: ${updated.product.name}`,
      message,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM status override error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/probable-return - change the customer's
// expected return date for a FIM line.
//
// The date lives on the source INWARD GatePassItem, not the batch, so it is
// reached through sourceInwardGatePassItemId. It drives the overdue countdown
// on the FIM register - pushing it out makes an overdue item look healthy -
// so the change carries a reason and is audit-logged with the old and new date.
//
// Body: { probableReturnDate (ISO date, or null to clear), reason }
router.put('/fim-batches/:id/probable-return', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { probableReturnDate, reason } = req.body || {};

    const check = validateReason(reason, { fieldLabel: 'reason for the date change' });
    if (!check.ok) return res.status(400).json({ error: check.error });

    let nextDate = null;
    if (probableReturnDate) {
      nextDate = new Date(probableReturnDate);
      if (Number.isNaN(nextDate.getTime())) return res.status(400).json({ error: 'Invalid date' });
    }

    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: {
        product: { select: { id: true, name: true } },
        assignedToUnit: { select: { id: true, name: true, code: true } },
        sourceInwardGatePassItem: { select: { id: true, description: true, probableReturnDate: true } },
      },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches have a probable return date' });

    const item = batch.sourceInwardGatePassItem;
    if (!item) {
      return res.status(400).json({
        error: 'This FIM batch is not linked to an inward gate pass line, so it has no return date to change.',
      });
    }

    const previous = item.probableReturnDate;
    await prisma.gatePassItem.update({
      where: { id: item.id },
      data: { probableReturnDate: nextDate },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_PROBABLE_RETURN_CHANGE',
        entity: 'GatePassItem',
        entityId: item.id,
        details: {
          batchId: batch.id,
          productId: batch.productId,
          from: previous ? previous.toISOString() : null,
          to: nextDate ? nextDate.toISOString() : null,
          reason: check.cleaned,
        },
        ipAddress: req.ip,
      },
    });

    // The assigned unit is holding the material against this date, and Stores
    // plan the return leg from it - both need to know it moved.
    const fmt = (d) => (d ? new Date(d).toLocaleDateString('en-GB') : 'not set');
    const message = `${req.user.name} changed the probable return date for FIM ${batch.product.name} from ${fmt(previous)} to ${fmt(nextDate)}. Reason: ${check.cleaned}`;

    if (batch.assignedToUnitId) {
      const managers = await prisma.user.findMany({
        where: { role: 'MANAGER', unitId: batch.assignedToUnitId, isActive: true },
        select: { id: true },
      });
      for (const m of managers) {
        await notify({
          type: 'GATE_PASS_INWARD',
          title: `FIM return date changed: ${batch.product.name}`,
          message,
          targetUserId: m.id,
          sentById: req.user.id,
        });
      }
    }
    await notify({
      type: 'GATE_PASS_INWARD',
      title: `FIM return date changed: ${batch.product.name}`,
      message,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });

    // Return the refreshed batch so the register can re-render in place.
    const updated = await prisma.productBatch.findUnique({
      where: { id: batch.id },
      include: BATCH_FIM_INCLUDE,
    });
    res.json(updated);
  } catch (error) {
    console.error('FIM probable-return change error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/assign - Stores assigns a FIM batch to a unit.
// Cannot be changed once the unit has accepted.
router.put('/fim-batches/:id/assign', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { unitId } = req.body || {};
    if (!unitId) return res.status(400).json({ error: 'unitId is required' });

    const batch = await prisma.productBatch.findUnique({ where: { id: req.params.id } });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches can be assigned to a unit this way' });
    if (batch.unitAcceptedAt) return res.status(400).json({ error: 'Batch already accepted by the unit - cannot reassign' });

    const unit = await prisma.unit.findUnique({ where: { id: unitId } });
    if (!unit) return res.status(400).json({ error: 'Unit not found' });

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data: {
        assignedToUnitId: unitId,
        assignedAt: new Date(),
        assignedById: req.user.id,
      },
      include: BATCH_FIM_INCLUDE,
    });

    // Notify unit managers so they see the pending FIM acceptance on their dashboard.
    const unitManagers = await prisma.user.findMany({
      where: { role: 'MANAGER', unitId, isActive: true },
      select: { id: true },
    });
    for (const u of unitManagers) {
      await notify({
        type: 'GATE_PASS_INWARD',
        title: `FIM assigned to your unit`,
        message: `${req.user.name} assigned FIM ${updated.product.name} (qty ${updated.quantity}) to your unit. Accept it with a remark.`,
        targetUserId: u.id,
        sentById: req.user.id,
      });
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_ASSIGN',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: { productId: updated.productId, unitId, quantity: updated.quantity },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM assign error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/unit-accept - Unit Manager finalises acceptance with a remark.
// One-shot: once set, cannot be undone or re-accepted.
router.put('/fim-batches/:id/unit-accept', authenticate, authorize('MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { remark } = req.body || {};
    if (!remark || !String(remark).trim()) {
      return res.status(400).json({ error: 'A remark is required to accept FIM' });
    }

    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: { product: { select: { id: true, name: true } } },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches use unit acceptance' });
    if (!batch.assignedToUnitId) return res.status(400).json({ error: 'Batch has not been assigned to any unit yet' });
    if (batch.unitAcceptedAt) return res.status(400).json({ error: 'Batch is already accepted - acceptance is final' });

    // Only a manager of the assigned unit (or Admin) can accept.
    if (req.user.role !== 'ADMIN' && req.user.unitId !== batch.assignedToUnitId) {
      return res.status(403).json({ error: 'Only a manager of the assigned unit can accept this FIM' });
    }

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data: {
        unitAcceptedAt: new Date(),
        unitAcceptedById: req.user.id,
        unitAcceptedRemarks: String(remark).trim(),
      },
      include: BATCH_FIM_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_UNIT_ACCEPT',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: { productId: updated.productId, unitId: batch.assignedToUnitId },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM unit-accept error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/remarks
// Unit manager (of the assigned unit) or Admin can edit unit remarks any time -
// even after acceptance. Acceptance itself stays final; only the remark text changes.
router.put('/fim-batches/:id/remarks', authenticate, authorize('MANAGER', 'STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { remark } = req.body || {};
    const text = (remark == null ? '' : String(remark)).trim();

    const batch = await prisma.productBatch.findUnique({ where: { id: req.params.id } });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches have unit remarks' });

    // Only the assigned-unit manager (or Stores/Admin) can edit.
    if (req.user.role === 'MANAGER' && req.user.unitId !== batch.assignedToUnitId) {
      return res.status(403).json({ error: 'Only a manager of the assigned unit can edit this remark' });
    }

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data: { unitAcceptedRemarks: text || null },
      include: BATCH_FIM_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_REMARK_EDIT',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: { productId: updated.productId, length: text.length },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM remark edit error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/mark-ready
// Assigned unit manager (or Admin) marks a RETURNABLE FIM batch ready to send back.
// Stores can only create the outward gate pass once this flag is set.
router.put('/fim-batches/:id/mark-ready', authenticate, authorize('MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { note } = req.body || {};

    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: { sourceInwardGatePassItem: true, product: { select: { id: true, name: true } } },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches can be marked ready' });
    if (!batch.assignedToUnitId) return res.status(400).json({ error: 'Batch must be assigned to a unit first' });
    if (!batch.unitAcceptedAt) return res.status(400).json({ error: 'Batch must be accepted by the unit before marking ready' });
    if (batch.sourceInwardGatePassItem?.itemPassType !== 'RETURNABLE') {
      return res.status(400).json({ error: 'Only RETURNABLE FIM can be sent back to customer' });
    }
    if (req.user.role !== 'ADMIN' && req.user.unitId !== batch.assignedToUnitId) {
      return res.status(403).json({ error: 'Only the assigned unit manager can mark this ready' });
    }
    if (batch.readyToSendOutAt) {
      return res.status(400).json({ error: 'Batch is already marked ready to send out' });
    }

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data: {
        readyToSendOutAt: new Date(),
        readyToSendOutById: req.user.id,
        readyToSendOutNote: note ? String(note).trim() : null,
      },
      include: BATCH_FIM_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_MARK_READY_SEND_OUT',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: { productId: updated.productId, unitId: batch.assignedToUnitId },
        ipAddress: req.ip,
      },
    });

    // Notify Stores that this FIM is ready to be collected from the unit.
    const unitLabel = updated.assignedToUnit?.name || updated.assignedToUnit?.code || 'the unit';
    await notify({
      type: 'GATE_PASS_REQUEST',
      title: `FIM ready to collect: ${updated.product.name}`,
      message: `${req.user.name} marked FIM ${updated.product.name} (qty ${updated.quantity}) ready to collect from ${unitLabel}. Stores can now create the return gate pass.`,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM mark-ready error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/gatepasses/fim-batches/:id/unmark-ready
// Assigned unit manager (or Admin) can withdraw the ready flag before Stores ships it.
router.put('/fim-batches/:id/unmark-ready', authenticate, authorize('MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: { sourceInwardGatePassItem: { include: { outwardLinkedItems: { where: LIVE_OUTWARD_LINK, select: { id: true } } } } },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches use this flag' });
    if (req.user.role !== 'ADMIN' && req.user.unitId !== batch.assignedToUnitId) {
      return res.status(403).json({ error: 'Only the assigned unit manager can withdraw the ready flag' });
    }
    if (!batch.readyToSendOutAt) {
      return res.status(400).json({ error: 'Batch is not marked ready' });
    }
    if ((batch.sourceInwardGatePassItem?.outwardLinkedItems || []).length > 0) {
      return res.status(400).json({ error: 'Cannot withdraw - Stores has already created the return gate pass' });
    }

    const updated = await prisma.productBatch.update({
      where: { id: batch.id },
      data: {
        readyToSendOutAt: null,
        readyToSendOutById: null,
        readyToSendOutNote: null,
      },
      include: BATCH_FIM_INCLUDE,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'FIM_UNMARK_READY_SEND_OUT',
        entity: 'ProductBatch',
        entityId: updated.id,
        details: { productId: updated.productId },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('FIM unmark-ready error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Builds the FIM return gate pass. Every way of sending FIM back (the Send Out
// button on the FIM Status register and the "FIM Return" type on Create Gate
// Pass) lands here so both produce the identical pass.
//
// A FIM return is an OUTSIDE-kind outward Delivery Challan to the customer, so
// it rides the normal v2 rails: Store Incharge → Accounts (DC / invoice no.) →
// Stores final review → Logistics dispatch → Logistics arrival ack → CLOSED.
// passType is DELIVERY_CHALLAN (not RETURNABLE) - the customer keeps it, nothing
// comes back to us. Each line keeps sourceInwardGatePassItemId so the FIM
// register follows the pass and shows it delivered once Logistics confirms.
//
// `batches` must already be validated (fimSendableWhere) and loaded with
// FIM_RETURN_BATCH_INCLUDE; all must share one customer.
const FIM_RETURN_BATCH_INCLUDE = {
  product: { select: { id: true, name: true, unit: true } },
  sourceInwardGatePass: {
    select: {
      id: true, passNumber: true, fimNumber: true, customerName: true,
      customerGatePassNo: true, customerGatePassDate: true,
    },
  },
  sourceInwardGatePassItem: { select: { id: true } },
};

const raiseFimReturn = async ({ req, batches, siteName, remarks, via }) => {
  const customerName = (batches[0].sourceInwardGatePass.customerName || '').trim() || null;
  const firstInward = batches[0].sourceInwardGatePass;
  const sameInward = batches.every((b) => b.sourceInwardGatePass.id === firstInward.id);
  const refOf = (b) => b.sourceInwardGatePass.fimNumber || b.sourceInwardGatePass.passNumber;
  const fimRefs = [...new Set(batches.map(refOf))];

  // Stores raising it signs its own stage, exactly like any v2 outward pass.
  const storesDirect = req.user.role === 'STORE_MANAGER';
  const status = storesDirect ? 'PENDING_ACCOUNTS' : 'PENDING_STORE';

  // Per-unit number like every other outward pass: the raiser's unit, else the
  // unit holding the FIM, else GEN.
  const unitId = req.user.unitId || batches[0].assignedToUnitId || null;
  let gpUnitCode = 'GEN';
  if (unitId) {
    const u = await prisma.unit.findUnique({ where: { id: unitId }, select: { code: true, name: true } });
    gpUnitCode = u?.code || u?.name || 'GEN';
  }

  const now = new Date();
  const gatePass = await withDocRetry(async () => {
    const passNumber = await generateGatePassNumber(prisma, gpUnitCode);
    return prisma.$transaction(async (tx) => {
      await markFimReady(tx, batches, req.user.id, now);
      return tx.gatePass.create({
        data: {
          passNumber,
          kind: 'OUTSIDE',
          passType: 'DELIVERY_CHALLAN',
          direction: 'OUTWARD',
          partyName: customerName,
          customerName,
          // The customer's own GP ref only makes sense when every line came in on it.
          customerGatePassNo: sameInward ? firstInward.customerGatePassNo : null,
          customerGatePassDate: sameInward ? firstInward.customerGatePassDate : null,
          siteName: siteName?.trim() || null,
          remarks: remarks?.trim() || `Return of FIM ${fimRefs.join(', ')} to ${customerName || 'customer'}`,
          status,
          createdById: req.user.id,
          storeInchargeById: storesDirect ? req.user.id : null,
          storeInchargeAt: storesDirect ? now : null,
          items: {
            create: batches.map((b) => ({
              description: b.product.name,
              quantity: b.quantity,
              unit: b.product.unit || 'pcs',
              dispatchedTo: customerName,
              itemPurpose: `Return of FIM ${refOf(b)}`,
              itemPassType: 'DELIVERY_CHALLAN',
              sourceInwardGatePassItemId: b.sourceInwardGatePassItem.id,
            })),
          },
        },
        include: GATEPASS_INCLUDE,
      });
    });
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user.id,
      action: 'FIM_SEND_OUT',
      entity: 'GatePass',
      entityId: gatePass.id,
      details: {
        outwardPassNumber: gatePass.passNumber,
        fimNumbers: fimRefs,
        batchIds: batches.map((b) => b.id),
        via,
      },
      ipAddress: req.ip,
    },
  });

  const lineWord = `${batches.length} line${batches.length === 1 ? '' : 's'}`;
  await notify(storesDirect
    ? {
      type: 'GATE_PASS_STAGE',
      title: `FIM return ${gatePass.passNumber}: DC needed`,
      message: `${req.user.name} (Stores) raised a return of FIM ${fimRefs.join(', ')} (${lineWord}) to ${customerName || 'the customer'}. Awaiting Accounts for the DC / invoice.`,
      targetRole: 'ACCOUNTING',
      sentById: req.user.id,
    }
    : {
      type: 'GATE_PASS_REQUEST',
      title: `FIM return: ${gatePass.passNumber}`,
      message: `${req.user.name} raised a return of FIM ${fimRefs.join(', ')} (${lineWord}) to ${customerName || 'the customer'}. Awaiting Store Incharge.`,
      targetRole: 'STORE_MANAGER',
      sentById: req.user.id,
    });

  return gatePass;
};

// POST /api/gatepasses/fim-batches/:id/send-out - the Send Out button on the
// FIM Status register (one batch). Stores / Admin, and only once the unit has
// marked the FIM ready. Body: { siteName?, remarks? }.
router.post('/fim-batches/:id/send-out', authenticate, authorize('STORE_MANAGER', 'ADMIN'), async (req, res) => {
  try {
    const { siteName, remarks } = req.body || {};

    const batch = await prisma.productBatch.findUnique({
      where: { id: req.params.id },
      include: { ...FIM_RETURN_BATCH_INCLUDE, sourceInwardGatePassItem: { select: { id: true, itemPassType: true } } },
    });
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.isFim) return res.status(400).json({ error: 'Only FIM batches can be sent back to customer' });
    if (!batch.sourceInwardGatePass || !batch.sourceInwardGatePassItem) {
      return res.status(400).json({ error: 'FIM batch is missing its source gate pass link' });
    }
    if (batch.sourceInwardGatePassItem.itemPassType !== 'RETURNABLE') {
      return res.status(400).json({ error: 'Only RETURNABLE FIM can be sent back to customer' });
    }
    if (!batch.readyToSendOutAt) {
      return res.status(400).json({ error: 'Unit manager must mark this FIM ready before Stores can send it out' });
    }
    // Same relevance rule as Create Gate Pass → FIM Return (also catches a
    // FIM already on a live return pass).
    const allowed = await prisma.productBatch.count({ where: { ...fimSendableWhere(req.user), id: batch.id } });
    if (!allowed) {
      return res.status(400).json({ error: 'This FIM is already on a return gate pass' });
    }

    const gatePass = await raiseFimReturn({ req, batches: [batch], siteName, remarks, via: 'fim-status-register' });
    res.status(201).json(gatePass);
  } catch (error) {
    console.error('FIM send-out error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/gatepasses/fim-send-out - the "FIM Return" type on Create Gate
// Pass. One or more FIM lines, all for the same customer, on one pass.
// Body: { batchIds: string[], siteName?, remarks? }.
router.post('/fim-send-out', authenticate, authorize(...FIM_SENDER_ROLES), async (req, res) => {
  try {
    const { batchIds: rawIds, siteName, remarks } = req.body || {};
    const loaded = await loadSendableFim(req.user, Array.isArray(rawIds) ? rawIds : []);
    if (loaded.error) return res.status(loaded.status || 400).json({ error: loaded.error });
    const { batches } = loaded;

    const gatePass = await raiseFimReturn({ req, batches, siteName, remarks, via: 'create-gate-pass' });
    res.status(201).json(gatePass);
  } catch (error) {
    console.error('FIM send-out (create gate pass) error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
