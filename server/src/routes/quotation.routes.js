const express = require('express');
const { z } = require('zod');
const prisma = require('../config/db');
const { authenticate } = require('../middleware/auth');
const { authorize } = require('../middleware/rbac');
const { generateSequentialNumber, paginate, isUniqueViolation, withDocRetry, getFinancialYear } = require('../utils/helpers');
const { canApprove, getTier, getTierLabel, getApproversForTier } = require('../utils/approvalTiers');
const { quotationUpload, publicUrlFor } = require('../middleware/upload');
const { recomputePRItemQuotationStatus, syncPRStatusAfterChange, advancePRStage, POST_QUOTATION_STAGES } = require('../utils/prClosure');
const {
  QTY_TOLERANCE,
  resolveSupplierId,
  checkSuppliersCompliance,
  complianceErrorPayload,
} = require('../utils/quotationHelpers');
const { validateReason } = require('../utils/reasonValidation');

const router = express.Router();

// Departments allowed to see the PR → PO → QC → Inward chain.
// Maps to: Unit Managers, Quality, Designs, R&D, Purchase, Stores, Accounts, Planning (+ ADMIN).
const CHAIN_ROLES = ['ADMIN', 'MANAGER', 'QC', 'DESIGNS', 'RND', 'PURCHASE_OFFICER', 'STORE_MANAGER', 'ACCOUNTING', 'PLANNING'];

// Quotation read access - narrower than CHAIN_ROLES. Supplier prices are
// finance-sensitive: only Admin, Purchase Officer, and Stores need them.
// ACCOUNTING + FINANCE added as read-only observers - they see submitted
// quotations (same as a non-PURCHASE_OFFICER viewer) but get none of the
// create/select/hold endpoints below.
const QUOTATION_VIEW_ROLES = ['ADMIN', 'PURCHASE_OFFICER', 'STORE_MANAGER', 'ACCOUNTING', 'FINANCE'];

// Product names entered on quotations can drift from the canonical PR-item
// productName by whitespace / case. Always normalize before comparing - the
// cleanup logic depends on these matches, and a silent mismatch lets stale
// competing quotes survive after an approval.
const normalizeName = (s) => (s == null ? '' : String(s).trim().toLowerCase());

// Wrap multer single-file middleware to convert multer errors into proper 400s
// (rather than the global 500 handler). Field name: `quotationPdf`.
function acceptQuotationPdf(req, res, next) {
  quotationUpload.single('quotationPdf')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Quotation upload failed' });
    // When sent as multipart, body fields arrive as strings - parse `payload` JSON.
    if (req.body && typeof req.body.payload === 'string') {
      try { req.body = JSON.parse(req.body.payload); }
      catch { return res.status(400).json({ error: 'Invalid payload JSON' }); }
    }
    next();
  });
}

// Per-item variant: accepts one supplier-quote PDF per product. Files arrive as
// `quotationPdf_<index>` where <index> matches the position in payload.items.
// A bare `quotationPdf` field is still honoured as a quotation-level document
// for backward compatibility. Uses multer.any() so an arbitrary number of
// indexed fields can be sent without pre-declaring them.
function acceptQuotationItemPdfs(req, res, next) {
  quotationUpload.any()(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Quotation upload failed' });
    if (req.body && typeof req.body.payload === 'string') {
      try { req.body = JSON.parse(req.body.payload); }
      catch { return res.status(400).json({ error: 'Invalid payload JSON' }); }
    }
    next();
  });
}

// Build a lookup of per-item PDF URLs from multer's `req.files`. Returns
// { byIndex: { <n>: url }, quotationLevel: url|null } so callers can attach the
// right document to each item (and keep the optional whole-quote PDF).
function collectQuotationPdfs(reqFiles) {
  const byIndex = {};
  let quotationLevel = null;
  for (const f of reqFiles || []) {
    if (f.fieldname === 'quotationPdf') {
      quotationLevel = publicUrlFor('quotations', f.filename);
      continue;
    }
    const m = /^quotationPdf_(\d+)$/.exec(f.fieldname);
    if (m) byIndex[parseInt(m[1], 10)] = publicUrlFor('quotations', f.filename);
  }
  return { byIndex, quotationLevel };
}

const createSchema = z.object({
  purchaseRequestId: z.string().uuid(),
  notes: z.string().optional(),
  items: z.array(z.object({
    productId: z.string().uuid().optional().nullable(),
    productName: z.string().min(1),
    productUnit: z.string().min(1).default('pcs'),
    quantity: z.number().positive(),
    unitPrice: z.number().nonnegative(),
    supplierId: z.string().uuid().optional().nullable(),
    supplierName: z.string().min(1),
    supplierContact: z.string().optional(),
    supplierAddress: z.string().optional(),
  })).min(1),
});

const unionCreateSchema = z.object({
  purchaseRequestIds: z.array(z.string().uuid()).min(2),
  notes: z.string().optional(),
  items: z.array(z.object({
    productId: z.string().uuid().optional().nullable(),
    productName: z.string().min(1),
    productUnit: z.string().min(1).default('pcs'),
    quantity: z.number().positive(),
    unitPrice: z.number().nonnegative(),
    supplierId: z.string().uuid().optional().nullable(),
    supplierName: z.string().min(1),
    supplierContact: z.string().optional(),
    supplierAddress: z.string().optional(),
    sources: z.array(z.object({
      purchaseRequestItemId: z.string().uuid(),
      allocatedQty: z.number().positive(),
    })).min(2),
  })).min(1),
});

// Supplier resolution + compliance helpers moved to utils/quotationHelpers.js
// so the material-pool quote endpoint can share them.

// GET /api/quotations/pool-candidates - PR line items still open for quoting,
// across every open PR. Used by the "Pool by Material" view so the Purchase Officer
// can manually pick lines from different PRs and pool them into one union quotation.
//
// Items already covered by a quotation (SUBMITTED/HELD) are still included so the
// PO can add competing quotes from other suppliers - only QUOTATION_APPROVED
// (already on a PO) and CANCELLED items are excluded.
router.get('/pool-candidates', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const items = await prisma.purchaseRequestItem.findMany({
      where: {
        itemQuotationStatus: { in: ['AWAITING_QUOTATION', 'QUOTATION_SUBMITTED', 'QUOTATION_HELD'] },
        request: { status: { in: ['APPROVED', 'IN_PROGRESS', 'QUOTATION_SUBMITTED', 'QUOTATION_APPROVED'] } },
        // Items already in a material pool are quoted via the pool, not here.
        materialPoolMembership: null,
      },
      include: {
        request: {
          select: {
            id: true,
            requestNumber: true,
            status: true,
            createdAt: true,
            manager: { select: { id: true, name: true } },
            unit: { select: { id: true, name: true, code: true } },
          },
        },
      },
      orderBy: [
        { productName: 'asc' },
        { request: { createdAt: 'asc' } },
      ],
    });

    // Tally how many union quotations already cover each PR-item so the UI can
    // show a "N quotes already" hint per row.
    const itemIds = items.map(i => i.id);
    const existingQuoteCounts = new Map(itemIds.map(id => [id, 0]));
    if (itemIds.length > 0) {
      // Union quotations: walk sourceAllocations on QuotationItem
      const unionItems = await prisma.quotationItem.findMany({
        where: {
          quotation: { isUnion: true, isSelected: false, supersededAt: null },
        },
        select: { quotationId: true, sourceAllocations: true },
      });
      for (const qi of unionItems) {
        if (!Array.isArray(qi.sourceAllocations)) continue;
        for (const src of qi.sourceAllocations) {
          if (existingQuoteCounts.has(src.purchaseRequestItemId)) {
            existingQuoteCounts.set(src.purchaseRequestItemId, existingQuoteCounts.get(src.purchaseRequestItemId) + 1);
          }
        }
      }
      // Single-PR quotations: match by productName within the same PR
      const prIdsTouched = [...new Set(items.map(i => i.request.id))];
      const singleItems = await prisma.quotationItem.findMany({
        where: {
          quotation: { isUnion: false, isSelected: false, supersededAt: null, purchaseRequestId: { in: prIdsTouched } },
        },
        select: { quotation: { select: { purchaseRequestId: true } }, productName: true },
      });
      const singleByPr = new Map();
      for (const qi of singleItems) {
        const k = `${qi.quotation.purchaseRequestId}::${(qi.productName || '').toLowerCase().trim()}`;
        singleByPr.set(k, (singleByPr.get(k) || 0) + 1);
      }
      for (const it of items) {
        const k = `${it.request.id}::${(it.productName || '').toLowerCase().trim()}`;
        const n = singleByPr.get(k) || 0;
        existingQuoteCounts.set(it.id, (existingQuoteCounts.get(it.id) || 0) + n);
      }
    }

    res.json({
      items: items.map(i => ({ ...i, existingQuoteCount: existingQuoteCounts.get(i.id) || 0 })),
    });
  } catch (error) {
    console.error('Get pool candidates error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/quotations/merge-history?q=&limit= - every merged-PR (union)
// quotation, newest first, for the "Merge PRs" history list: which PRs were
// pooled, which materials, supplier, where it stands, and the PO(s) it became.
// `q` matches quotation no., PR no., material or supplier. Above `GET /:id`.
const MERGE_HISTORY_LIMIT = 100;
const mergeStageOf = (q) => {
  if (q.purchaseOrders?.length) return 'PO_CREATED';
  if (q.isSelected) return 'APPROVED';
  if (q.supersededAt) return 'SUPERSEDED';
  if (q.heldAt) return 'ON_HOLD';
  if (q.submittedToAdminAt) return 'WITH_ADMIN';
  if (q.revokedAt) return 'REVOKED_DRAFT';
  return 'DRAFT';
};
router.get('/merge-history', authenticate, authorize(...QUOTATION_VIEW_ROLES), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const where = { isUnion: true };
    if (q) {
      where.OR = [
        { quotationNumber: { contains: q, mode: 'insensitive' } },
        { supplierName: { contains: q, mode: 'insensitive' } },
        { items: { some: { productName: { contains: q, mode: 'insensitive' } } } },
        { items: { some: { supplierName: { contains: q, mode: 'insensitive' } } } },
        { sourceRequests: { some: { purchaseRequest: { requestNumber: { contains: q, mode: 'insensitive' } } } } },
        { purchaseOrders: { some: { orderNumber: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    const rows = await prisma.quotation.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: MERGE_HISTORY_LIMIT,
      select: {
        id: true, quotationNumber: true, supplierName: true, totalAmount: true, createdAt: true,
        isSelected: true, heldAt: true, holdNote: true, submittedToAdminAt: true, supersededAt: true, revokedAt: true,
        createdBy: { select: { name: true } },
        items: { select: { productName: true, productUnit: true, quantity: true, supplierName: true, sourceAllocations: true } },
        sourceRequests: { select: { purchaseRequest: { select: { id: true, requestNumber: true, unit: { select: { code: true, name: true } } } } } },
        purchaseOrders: { select: { id: true, orderNumber: true, status: true } },
      },
    });
    res.json({
      rows: rows.map((r) => ({
        ...r,
        stage: mergeStageOf(r),
        prs: r.sourceRequests.map((x) => x.purchaseRequest).filter(Boolean),
        sourceRequests: undefined,
      })),
    });
  } catch (error) {
    console.error('Merge history error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/quotations?purchaseRequestId=X - list quotations for a PR (includes unions touching that PR)
router.get('/', authenticate, authorize(...QUOTATION_VIEW_ROLES), async (req, res) => {
  try {
    const { purchaseRequestId, page, limit } = req.query;
    const { skip, take } = paginate(page, limit);

    const where = {};
    if (purchaseRequestId) {
      where.OR = [
        { purchaseRequestId },
        { sourceRequests: { some: { purchaseRequestId } } },
      ];
    }
    // PO sees their drafts + submitted; admin only sees what's been sent over.
    // Other roles (manager etc.) see only submitted, same as admin.
    if (req.user.role !== 'PURCHASE_OFFICER') {
      where.submittedToAdminAt = { not: null };
    }
    // Once a quotation is approved (isSelected=true), it has been converted to a
    // PO - the PO list owns it from here. Hide it from the quotation queue so
    // PO/admin aren't seeing already-actioned quotes alongside open ones.
    if (req.query.includeApproved !== '1') {
      where.isSelected = false;
    }
    // Hide soft-archived competing quotes (the ones a winning quote pushed out).
    // They remain in DB for the product's supplier-price history. Pass
    // includeSuperseded=1 to see them (e.g. audit views).
    if (req.query.includeSuperseded !== '1') {
      where.supersededAt = null;
    }

    const [quotations, total] = await Promise.all([
      prisma.quotation.findMany({
        where,
        include: {
          createdBy: { select: { id: true, name: true } },
          items: {
            include: {
              // Supplier compliance PDFs so admin can preview Vendor Evaluation
              // and current-FY Assessment before approving.
              supplier: {
                select: {
                  id: true, name: true,
                  vendorEvaluationPdfUrl: true,
                  vendorEvaluationDate: true,
                  supplierAssessmentPdfUrl: true,
                  supplierAssessmentDate: true,
                  assessmentFiscalYear: true,
                },
              },
            },
          },
          purchaseRequest: { select: { id: true, requestNumber: true, status: true } },
          sourceRequests: {
            include: {
              purchaseRequest: {
                select: {
                  id: true, requestNumber: true, status: true,
                  manager: { select: { id: true, name: true } },
                  unit: { select: { id: true, name: true, code: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take,
      }),
      prisma.quotation.count({ where }),
    ]);

    res.json({ quotations, total, page: Math.ceil(skip / take) + 1, totalPages: Math.ceil(total / take), currentFinancialYear: getFinancialYear() });
  } catch (error) {
    console.error('Get quotations error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/quotations/:id
router.get('/:id', authenticate, authorize(...QUOTATION_VIEW_ROLES), async (req, res) => {
  try {
    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        createdBy: { select: { id: true, name: true } },
        items: {
          include: {
            supplier: {
              select: {
                id: true, name: true,
                vendorEvaluationPdfUrl: true,
                vendorEvaluationDate: true,
                supplierAssessmentPdfUrl: true,
                supplierAssessmentDate: true,
                assessmentFiscalYear: true,
              },
            },
          },
        },
        purchaseRequest: {
          select: {
            id: true, requestNumber: true, status: true,
            manager: { select: { id: true, name: true } },
            unit: { select: { id: true, name: true, code: true } },
            items: true,
          },
        },
        sourceRequests: {
          include: {
            purchaseRequest: {
              select: {
                id: true, requestNumber: true, status: true,
                manager: { select: { id: true, name: true } },
                unit: { select: { id: true, name: true, code: true } },
                items: true,
              },
            },
          },
        },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    // Non-PO roles can only fetch quotations that have been submitted to admin.
    if (req.user.role !== 'PURCHASE_OFFICER' && !quotation.submittedToAdminAt) {
      return res.status(404).json({ error: 'Quotation not found' });
    }
    res.json(quotation);
  } catch (error) {
    console.error('Get quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations - PO creates a single-PR quotation
router.post('/', authenticate, authorize('PURCHASE_OFFICER'), acceptQuotationItemPdfs, async (req, res) => {
  try {
    const data = createSchema.parse(req.body);

    const pr = await prisma.purchaseRequest.findUnique({
      where: { id: data.purchaseRequestId },
    });

    if (!pr) return res.status(404).json({ error: 'Purchase request not found' });
    // A PR can collect new quotations while items are still awaiting coverage -
    // IN_PROGRESS and QUOTATION_APPROVED are valid because earlier batches may
    // already have moved into POs while later items are still waiting on a quote.
    if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
      return res.status(400).json({ error: 'Can only add quotations to approved purchase requests' });
    }

    const totalAmount = data.items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);

    // Resolve supplierId for each item (upsert by case-insensitive name).
    const itemsWithSupplier = [];
    for (const item of data.items) {
      const supplierId = await resolveSupplierId(item.supplierName, item.supplierContact, item.supplierAddress, item.supplierId);
      itemsWithSupplier.push({ ...item, supplierId });
    }

    // Block only if a referenced supplier has no Vendor Evaluation PDF on file.
    // An expired Supplier Assessment is returned as a soft warning so the UI
    // can show a banner - quotation submission still proceeds.
    const { hardIssues, softWarnings: createSoftWarnings } =
      await checkSuppliersCompliance(itemsWithSupplier.map(i => i.supplierId));
    if (hardIssues.length > 0) {
      return res.status(400).json(complianceErrorPayload(hardIssues));
    }

    // Use the most common supplierId for the top-level Quotation snapshot.
    const supplierCounts = new Map();
    for (const it of itemsWithSupplier) {
      if (it.supplierId) supplierCounts.set(it.supplierId, (supplierCounts.get(it.supplierId) || 0) + 1);
    }
    const topLevelSupplierId = [...supplierCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;

    // Per-product supplier-quote PDFs (one per item, keyed by payload index),
    // plus an optional quotation-level PDF for backward compatibility.
    const { byIndex: itemPdfByIndex, quotationLevel: quotationPdfUrl } = collectQuotationPdfs(req.files);

    let quotationNumber;
    const quotation = await withDocRetry(async () => {
      quotationNumber = await generateSequentialNumber(prisma, 'QT');
      return prisma.quotation.create({
        data: {
          quotationNumber,
          purchaseRequestId: data.purchaseRequestId,
          totalAmount,
          notes: data.notes || null,
          quotationPdfUrl,
          createdById: req.user.id,
          supplierId: topLevelSupplierId,
          items: {
            create: itemsWithSupplier.map((item, idx) => ({
              productId: item.productId || null,
              productName: item.productName,
              productUnit: item.productUnit || 'pcs',
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.quantity * item.unitPrice,
              supplierId: item.supplierId,
              supplierName: item.supplierName.trim(),
              supplierContact: item.supplierContact || null,
              supplierAddress: item.supplierAddress || null,
              quotationPdfUrl: itemPdfByIndex[idx] || null,
            })),
          },
        },
        include: { items: true, createdBy: { select: { id: true, name: true } } },
      });
    });

    // Flip every referenced PR item from AWAITING_QUOTATION → QUOTATION_SUBMITTED
    // (only items still in AWAITING are touched - items already approved on another
    // quotation are left alone). Then re-sync the parent PR's headline status.
    await prisma.$transaction(async (tx) => {
      const prItems = await tx.purchaseRequestItem.findMany({
        where: { requestId: data.purchaseRequestId },
        select: { id: true },
      });
      await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
      await syncPRStatusAfterChange(tx, data.purchaseRequestId);
    });

    const suppliers = [...new Set(data.items.map(i => i.supplierName.trim()))];
    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'CREATE',
        entity: 'Quotation',
        entityId: quotation.id,
        details: { quotationNumber, suppliers, totalAmount, purchaseRequestId: data.purchaseRequestId },
        ipAddress: req.ip,
      },
    });

    res.status(201).json({
      ...quotation,
      assessmentWarnings: createSoftWarnings,
      currentFinancialYear: getFinancialYear(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    console.error('Create quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/union - PO creates a union quotation aggregating items from multiple PRs.
// Each item carries `sources: [{ purchaseRequestItemId, allocatedQty }]` so the per-unit slice
// is preserved end-to-end (carried to PurchaseOrderItemAllocation on admin approval).
router.post('/union', authenticate, authorize('PURCHASE_OFFICER'), acceptQuotationPdf, async (req, res) => {
  try {
    const data = unionCreateSchema.parse(req.body);
    const uniquePrIds = [...new Set(data.purchaseRequestIds)];
    if (uniquePrIds.length < 2) {
      return res.status(400).json({ error: 'A union quotation must span at least 2 distinct purchase requests' });
    }

    const prs = await prisma.purchaseRequest.findMany({
      where: { id: { in: uniquePrIds } },
      include: { items: true, manager: { select: { id: true, name: true } }, unit: { select: { name: true, code: true } } },
    });
    if (prs.length !== uniquePrIds.length) {
      return res.status(404).json({ error: 'One or more purchase requests not found' });
    }
    for (const pr of prs) {
      if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
        return res.status(400).json({ error: `PR ${pr.requestNumber} is not in a valid state for new quotations (status: ${pr.status})` });
      }
    }

    // Build a fast lookup of valid PR-item ownership
    const prItemOwner = new Map();
    for (const pr of prs) {
      for (const it of pr.items) prItemOwner.set(it.id, pr.id);
    }

    // Reject any source referencing a PR item that is already in a material pool -
    // pooled items are quoted via POST /api/material-pools/:id/quotations.
    const allSourceIds = data.items.flatMap(it => it.sources.map(s => s.purchaseRequestItemId));
    if (allSourceIds.length > 0) {
      const pooled = await prisma.materialPoolItem.findMany({
        where: { purchaseRequestItemId: { in: allSourceIds } },
        select: { purchaseRequestItemId: true },
      });
      if (pooled.length > 0) {
        return res.status(400).json({
          error: 'One or more referenced PR items are already in a material pool. Quote them through the pool instead.',
          pooledItemIds: pooled.map(p => p.purchaseRequestItemId),
        });
      }
    }

    // Validate every item's source allocations
    for (const item of data.items) {
      const sumAllocations = item.sources.reduce((s, src) => s + src.allocatedQty, 0);
      if (Math.abs(sumAllocations - item.quantity) > QTY_TOLERANCE) {
        return res.status(400).json({
          error: `Item "${item.productName}" allocation sum (${sumAllocations}) does not equal total quantity (${item.quantity})`,
        });
      }
      const seenPrIds = new Set();
      for (const src of item.sources) {
        const ownerPrId = prItemOwner.get(src.purchaseRequestItemId);
        if (!ownerPrId) {
          return res.status(400).json({ error: `Allocation references unknown PR item ${src.purchaseRequestItemId}` });
        }
        if (!uniquePrIds.includes(ownerPrId)) {
          return res.status(400).json({ error: `PR item ${src.purchaseRequestItemId} does not belong to the selected purchase requests` });
        }
        seenPrIds.add(ownerPrId);
      }
      if (seenPrIds.size < 2) {
        return res.status(400).json({ error: `Item "${item.productName}" must aggregate from at least 2 distinct purchase requests` });
      }
    }

    const totalAmount = data.items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);

    const itemsWithSupplier = [];
    for (const item of data.items) {
      const supplierId = await resolveSupplierId(item.supplierName, item.supplierContact, item.supplierAddress, item.supplierId);
      itemsWithSupplier.push({ ...item, supplierId });
    }

    const { hardIssues, softWarnings: unionSoftWarnings } =
      await checkSuppliersCompliance(itemsWithSupplier.map(i => i.supplierId));
    if (hardIssues.length > 0) {
      return res.status(400).json(complianceErrorPayload(hardIssues));
    }

    const supplierCounts = new Map();
    for (const it of itemsWithSupplier) {
      if (it.supplierId) supplierCounts.set(it.supplierId, (supplierCounts.get(it.supplierId) || 0) + 1);
    }
    const topLevelSupplierId = [...supplierCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;

    const quotationPdfUrl = req.file ? publicUrlFor('quotations', req.file.filename) : null;

    let quotationNumber;
    const quotation = await withDocRetry(async () => {
      quotationNumber = await generateSequentialNumber(prisma, 'QT');
      return prisma.quotation.create({
        data: {
          quotationNumber,
          purchaseRequestId: null,
          isUnion: true,
          totalAmount,
          notes: data.notes || null,
          quotationPdfUrl,
          createdById: req.user.id,
          supplierId: topLevelSupplierId,
          items: {
            create: itemsWithSupplier.map(item => ({
              productId: item.productId || null,
              productName: item.productName,
              productUnit: item.productUnit || 'pcs',
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.quantity * item.unitPrice,
              supplierId: item.supplierId,
              supplierName: item.supplierName.trim(),
              supplierContact: item.supplierContact || null,
              supplierAddress: item.supplierAddress || null,
              sourceAllocations: item.sources,
            })),
          },
          sourceRequests: {
            create: uniquePrIds.map(prId => ({ purchaseRequestId: prId })),
          },
        },
        include: {
          items: true,
          createdBy: { select: { id: true, name: true } },
          sourceRequests: { include: { purchaseRequest: { select: { id: true, requestNumber: true, unit: { select: { name: true, code: true } } } } } },
        },
      });
    });

    // Flip referenced PR items across every source PR to QUOTATION_SUBMITTED
    // (only items still awaiting). Item ids come straight from the validated
    // sourceAllocations payload.
    const referencedItemIds = [...new Set(data.items.flatMap(it => it.sources.map(s => s.purchaseRequestItemId)))];
    await prisma.$transaction(async (tx) => {
      await recomputePRItemQuotationStatus(tx, referencedItemIds);
      for (const prId of uniquePrIds) {
        await syncPRStatusAfterChange(tx, prId);
      }
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'CREATE_UNION_QUOTATION',
        entity: 'Quotation',
        entityId: quotation.id,
        details: {
          quotationNumber,
          totalAmount: quotation.totalAmount,
          sourcePurchaseRequests: prs.map(p => ({ id: p.id, requestNumber: p.requestNumber, unit: p.unit?.code })),
          itemCount: data.items.length,
        },
        ipAddress: req.ip,
      },
    });

    res.status(201).json({
      ...quotation,
      assessmentWarnings: unionSoftWarnings,
      currentFinancialYear: getFinancialYear(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    console.error('Create union quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/quotations/:id - PO updates a quotation
router.put('/:id', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: { purchaseRequest: true, sourceRequests: { include: { purchaseRequest: true } } },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (quotation.isSelected) {
      return res.status(400).json({ error: 'Cannot edit a selected quotation' });
    }
    if (quotation.supersededAt) {
      return res.status(400).json({ error: 'This quotation was replaced by an approved one and can no longer be edited' });
    }
    if (quotation.isUnion) {
      return res.status(400).json({ error: 'Union quotations cannot be edited inline - delete and recreate to change' });
    }
    // IN_PROGRESS / QUOTATION_APPROVED too: a revoked approval lands back here
    // as a draft while sibling lines on the same PR may already be on POs.
    if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(quotation.purchaseRequest.status)) {
      return res.status(400).json({ error: 'Cannot edit quotations at this stage' });
    }

    const { notes, items } = req.body;

    if (items && Array.isArray(items)) {
      for (const item of items) {
        if (!item.supplierName || !String(item.supplierName).trim()) {
          return res.status(400).json({ error: 'Each item requires a supplier name' });
        }
      }
      await prisma.quotationItem.deleteMany({ where: { quotationId: req.params.id } });
      const totalAmount = items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);

      const itemsWithSupplier = [];
      for (const item of items) {
        const supplierId = await resolveSupplierId(item.supplierName, item.supplierContact, item.supplierAddress, item.supplierId);
        itemsWithSupplier.push({ ...item, supplierId });
      }

      const { hardIssues } = await checkSuppliersCompliance(itemsWithSupplier.map(i => i.supplierId));
      if (hardIssues.length > 0) {
        return res.status(400).json(complianceErrorPayload(hardIssues));
      }

      const updated = await prisma.quotation.update({
        where: { id: req.params.id },
        data: {
          notes: notes !== undefined ? notes : quotation.notes,
          totalAmount,
          items: {
            create: itemsWithSupplier.map(item => ({
              productId: item.productId || null,
              productName: item.productName,
              productUnit: item.productUnit || 'pcs',
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.quantity * item.unitPrice,
              supplierId: item.supplierId,
              supplierName: String(item.supplierName).trim(),
              supplierContact: item.supplierContact || null,
              supplierAddress: item.supplierAddress || null,
            })),
          },
        },
        include: { items: true, createdBy: { select: { id: true, name: true } } },
      });
      return res.json(updated);
    }

    const updated = await prisma.quotation.update({
      where: { id: req.params.id },
      data: {
        notes: notes !== undefined ? notes : quotation.notes,
      },
      include: { items: true, createdBy: { select: { id: true, name: true } } },
    });
    res.json(updated);
  } catch (error) {
    console.error('Update quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/quotations/:id - PO deletes (only before submission)
router.delete('/:id', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        purchaseRequest: true,
        sourceRequests: true,
        // Need item.sourceAllocations to find which PR items this union touched.
        items: { select: { productName: true, sourceAllocations: true } },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (quotation.isSelected) {
      return res.status(400).json({ error: 'Cannot delete a selected quotation' });
    }

    // Figure out which PRs (and which item ids for union quotations) are
    // touched, so we can re-derive item statuses AFTER the delete and avoid
    // leaving items stuck at QUOTATION_SUBMITTED with no quotation behind them.
    const linkedPRIds = quotation.isUnion
      ? quotation.sourceRequests.map(s => s.purchaseRequestId)
      : (quotation.purchaseRequest ? [quotation.purchaseRequest.id] : []);
    const unionTouchedItemIds = quotation.isUnion
      ? [...new Set(
          quotation.items.flatMap(qi =>
            Array.isArray(qi.sourceAllocations) ? qi.sourceAllocations.map(s => s.purchaseRequestItemId) : []
          )
        )]
      : [];

    await prisma.$transaction(async (tx) => {
      await tx.quotation.delete({ where: { id: req.params.id } });

      // For unions: just recompute the items the deleted quotation touched.
      // For single-PR: recompute every item on the parent PR (cheaper than
      // walking quotation items + matching by productName).
      if (quotation.isUnion) {
        await recomputePRItemQuotationStatus(tx, unionTouchedItemIds);
      } else {
        for (const prId of linkedPRIds) {
          const prItems = await tx.purchaseRequestItem.findMany({
            where: { requestId: prId },
            select: { id: true },
          });
          await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        }
      }
      for (const prId of linkedPRIds) {
        await syncPRStatusAfterChange(tx, prId);
      }
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'DELETE',
        entity: 'Quotation',
        entityId: req.params.id,
        details: { quotationNumber: quotation.quotationNumber, isUnion: quotation.isUnion },
        ipAddress: req.ip,
      },
    });

    res.json({ message: 'Quotation deleted' });
  } catch (error) {
    console.error('Delete quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/submit/:purchaseRequestId - PO submits single-PR quotations to ADMIN
router.post('/submit/:purchaseRequestId', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const { purchaseRequestId } = req.params;

    const pr = await prisma.purchaseRequest.findUnique({
      where: { id: purchaseRequestId },
      include: { manager: { select: { id: true, name: true } }, unit: { select: { name: true } } },
    });

    if (!pr) return res.status(404).json({ error: 'Purchase request not found' });
    if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
      return res.status(400).json({ error: 'Quotations can only be submitted for approved purchase requests' });
    }

    const quotations = await prisma.quotation.findMany({
      where: { purchaseRequestId, supersededAt: null },
      include: { items: true },
    });

    if (quotations.length === 0) {
      return res.status(400).json({ error: 'At least one quotation is required before submission' });
    }

    // Only submit quotes that haven't been sent before - re-clicking Submit
    // shouldn't bump the timestamp on already-submitted batches.
    const toSubmitIds = quotations.filter(q => !q.submittedToAdminAt).map(q => q.id);
    if (toSubmitIds.length === 0) {
      return res.status(400).json({ error: 'All quotations on this PR have already been sent to admin' });
    }

    const maxTotal = Math.max(...quotations.map(q => q.totalAmount));
    const minTotal = Math.min(...quotations.map(q => q.totalAmount));
    const maxTier = getTier(maxTotal);

    // Flip the gate + recompute. With partial coverage the PR can stay at
    // QUOTATION_APPROVED / IN_PROGRESS (some items already on POs) - we never
    // downgrade.
    await prisma.$transaction(async (tx) => {
      await tx.quotation.updateMany({
        where: { id: { in: toSubmitIds } },
        data: { submittedToAdminAt: new Date(), submittedToAdminById: req.user.id },
      });
      const prItems = await tx.purchaseRequestItem.findMany({
        where: { requestId: purchaseRequestId },
        select: { id: true },
      });
      await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
      await syncPRStatusAfterChange(tx, purchaseRequestId);
    });

    await prisma.notification.create({
      data: {
        type: 'QUOTATION_REVIEW',
        title: `Quotation Review Required: ${pr.requestNumber}`,
        message: `${quotations.length} quotation(s) submitted for ${pr.requestNumber} from ${pr.manager?.name} (${pr.unit?.name}). Range: ₹${minTotal.toLocaleString('en-IN')} - ₹${maxTotal.toLocaleString('en-IN')}. Approval tier: ${maxTier} - ${getTierLabel(maxTier)}.`,
        targetRole: 'ADMIN',
        sentById: req.user.id,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'SUBMIT_QUOTATIONS',
        entity: 'PurchaseRequest',
        entityId: purchaseRequestId,
        details: { requestNumber: pr.requestNumber, quotationCount: quotations.length, maxTotal },
        ipAddress: req.ip,
      },
    });

    res.json({ message: 'Quotations submitted for admin approval', quotationCount: quotations.length });
  } catch (error) {
    console.error('Submit quotations error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/union/submit - PO submits competing union quotations covering a PR set
// Body: { purchaseRequestIds: [uuid, ...] } - transitions every listed PR to QUOTATION_SUBMITTED
// and notifies admin once with the full set of unions touching those PRs.
const unionSubmitSchema = z.object({
  purchaseRequestIds: z.array(z.string().uuid()).min(2),
});

router.post('/union/submit', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const { purchaseRequestIds } = unionSubmitSchema.parse(req.body);
    const uniquePrIds = [...new Set(purchaseRequestIds)];

    const prs = await prisma.purchaseRequest.findMany({
      where: { id: { in: uniquePrIds } },
      include: { manager: { select: { id: true, name: true } }, unit: { select: { name: true, code: true } } },
    });
    if (prs.length !== uniquePrIds.length) {
      return res.status(404).json({ error: 'One or more purchase requests not found' });
    }
    for (const pr of prs) {
      if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
        return res.status(400).json({ error: `PR ${pr.requestNumber} is not in a valid state for submission (current: ${pr.status})` });
      }
    }

    // Pull every union quotation that touches any of these PRs and is not yet selected
    const unions = await prisma.quotation.findMany({
      where: {
        isUnion: true,
        isSelected: false,
        supersededAt: null,
        sourceRequests: { some: { purchaseRequestId: { in: uniquePrIds } } },
      },
      include: {
        sourceRequests: { select: { purchaseRequestId: true } },
      },
    });

    if (unions.length === 0) {
      return res.status(400).json({ error: 'At least one union quotation is required before submission' });
    }

    // Every union must be fully contained inside the submitted PR set, otherwise the
    // approval flow will fail (because admin select requires every source PR in QUOTATION_SUBMITTED).
    for (const u of unions) {
      const outside = u.sourceRequests.find(s => !uniquePrIds.includes(s.purchaseRequestId));
      if (outside) {
        return res.status(400).json({
          error: `Union quotation ${u.quotationNumber} also covers PRs outside this submission. Include all of its source PRs together.`,
        });
      }
    }

    const toSubmitIds = unions.filter(u => !u.submittedToAdminAt).map(u => u.id);
    if (toSubmitIds.length === 0) {
      return res.status(400).json({ error: 'All union quotations in this set have already been sent to admin' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.quotation.updateMany({
        where: { id: { in: toSubmitIds } },
        data: { submittedToAdminAt: new Date(), submittedToAdminById: req.user.id },
      });
      for (const prId of uniquePrIds) {
        const prItems = await tx.purchaseRequestItem.findMany({
          where: { requestId: prId },
          select: { id: true },
        });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, prId);
      }
    });

    const maxTotal = Math.max(...unions.map(q => q.totalAmount));
    const minTotal = Math.min(...unions.map(q => q.totalAmount));
    const maxTier = getTier(maxTotal);

    await prisma.notification.create({
      data: {
        type: 'QUOTATION_REVIEW',
        title: `Union Quotation Review Required (${unions.length} competing)`,
        message: `${unions.length} union quotation(s) submitted covering ${uniquePrIds.length} PRs (${prs.map(p => p.requestNumber).join(', ')}). Range: ₹${minTotal.toLocaleString('en-IN')} - ₹${maxTotal.toLocaleString('en-IN')}. Approval tier: ${maxTier} - ${getTierLabel(maxTier)}.`,
        targetRole: 'ADMIN',
        sentById: req.user.id,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'SUBMIT_UNION_QUOTATIONS',
        entity: 'Quotation',
        entityId: unions[0].id,
        details: {
          unionQuotationNumbers: unions.map(u => u.quotationNumber),
          purchaseRequests: prs.map(p => ({ id: p.id, requestNumber: p.requestNumber })),
          unionCount: unions.length,
          maxTotal,
        },
        ipAddress: req.ip,
      },
    });

    res.json({ message: 'Union quotations submitted for admin approval', unionCount: unions.length });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid input', details: error.errors });
    }
    console.error('Submit union quotations error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/:id/submit - PO submits ONE quotation to admin (send a
// quote per product). Single-quotation counterpart to the bulk
// POST /submit/:purchaseRequestId - lets the PO send each product's quote as
// soon as it's ready instead of waiting for every draft on the PR.
// NOTE: must stay registered AFTER POST /union/submit so "union" isn't captured
// as an :id by this route.
router.post('/:id/submit', authenticate, authorize('PURCHASE_OFFICER'), async (req, res) => {
  try {
    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        purchaseRequest: { select: { id: true, requestNumber: true, status: true } },
        sourceRequests: { include: { purchaseRequest: { select: { id: true, requestNumber: true, status: true } } } },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (quotation.supersededAt) {
      return res.status(400).json({ error: 'This quotation has been superseded and cannot be sent' });
    }
    if (quotation.isSelected) {
      return res.status(400).json({ error: 'This quotation has already been approved' });
    }
    if (quotation.heldAt) {
      return res.status(400).json({ error: 'This quotation is on hold - resubmit it instead.' });
    }
    if (quotation.submittedToAdminAt) {
      return res.status(400).json({ error: 'This quotation has already been sent to admin' });
    }

    // Resolve linked PR(s): union → every source PR; single → the parent PR.
    const linkedPRs = quotation.isUnion
      ? quotation.sourceRequests.map(s => s.purchaseRequest)
      : (quotation.purchaseRequest ? [quotation.purchaseRequest] : []);
    if (linkedPRs.length === 0 || linkedPRs.some(pr => !pr)) {
      return res.status(400).json({ error: 'Quotation has no resolvable source purchase request' });
    }
    for (const pr of linkedPRs) {
      if (!['APPROVED', 'QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
        return res.status(400).json({ error: `PR ${pr.requestNumber} is not in a valid state for submission (current: ${pr.status})` });
      }
    }

    const linkedPRIds = [...new Set(linkedPRs.map(pr => pr.id))];

    await prisma.$transaction(async (tx) => {
      await tx.quotation.update({
        where: { id: quotation.id },
        data: { submittedToAdminAt: new Date(), submittedToAdminById: req.user.id },
      });
      for (const prId of linkedPRIds) {
        const prItems = await tx.purchaseRequestItem.findMany({
          where: { requestId: prId },
          select: { id: true },
        });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, prId);
      }
    });

    const tier = getTier(quotation.totalAmount);
    await prisma.notification.create({
      data: {
        type: 'QUOTATION_REVIEW',
        title: `Quotation Review Required: ${quotation.quotationNumber}`,
        message: `Quotation ${quotation.quotationNumber} (₹${quotation.totalAmount.toLocaleString('en-IN')}) submitted for ${linkedPRs.map(p => p.requestNumber).join(', ')}. Approval tier: ${tier} - ${getTierLabel(tier)}.`,
        targetRole: 'ADMIN',
        sentById: req.user.id,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'SUBMIT_QUOTATIONS',
        entity: 'Quotation',
        entityId: quotation.id,
        details: {
          quotationNumber: quotation.quotationNumber,
          isUnion: quotation.isUnion,
          purchaseRequests: linkedPRs.map(p => ({ id: p.id, requestNumber: p.requestNumber })),
          totalAmount: quotation.totalAmount,
        },
        ipAddress: req.ip,
      },
    });

    res.json({ message: 'Quotation sent to admin for approval', quotationNumber: quotation.quotationNumber });
  } catch (error) {
    console.error('Submit single quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/:id/hold - ADMIN puts the quotation on hold and asks
// the Purchase Officer to fix something (typically: upload missing supplier
// compliance PDFs). The PR stays in QUOTATION_SUBMITTED so the PO can fix the
// issue (no resubmission of the quotation needed) and admin can re-approve.
const holdSchema = z.object({
  holdNote: z.string().min(1).transform(s => s.trim()),
});

router.post('/:id/hold', authenticate, authorize('ADMIN'), async (req, res) => {
  try {
    const { holdNote } = holdSchema.parse(req.body);

    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        createdBy: { select: { id: true, name: true } },
        items: { select: { productName: true, sourceAllocations: true } },
        purchaseRequest: { select: { id: true } },
        sourceRequests: { select: { purchaseRequestId: true } },
      },
    });
    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (quotation.isSelected) {
      return res.status(400).json({ error: 'Cannot hold a quotation that has already been approved' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const q = await tx.quotation.update({
        where: { id: req.params.id },
        data: { holdNote, heldAt: new Date() },
      });
      // Recompute every item across every linked PR - the held quotation now
      // demotes any item that was only covered by this quotation back to "HELD".
      const linkedPRIds = quotation.isUnion
        ? quotation.sourceRequests.map(s => s.purchaseRequestId)
        : (quotation.purchaseRequest ? [quotation.purchaseRequest.id] : []);
      for (const prId of linkedPRIds) {
        const prItems = await tx.purchaseRequestItem.findMany({
          where: { requestId: prId },
          select: { id: true },
        });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, prId);
      }
      return q;
    });

    await prisma.notification.create({
      data: {
        type: 'QUOTATION_HOLD',
        title: `Quotation ${quotation.quotationNumber} on hold - action required`,
        message: `Admin held quotation ${quotation.quotationNumber}. Reason: ${holdNote}. Please attach the required documents and re-notify admin.`,
        targetUserId: quotation.createdById,
        sentById: req.user.id,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'HOLD_QUOTATION',
        entity: 'Quotation',
        entityId: quotation.id,
        details: { quotationNumber: quotation.quotationNumber, holdNote },
        ipAddress: req.ip,
      },
    });

    res.json(updated);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Hold note is required' });
    }
    console.error('Hold quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/quotations/:id/resubmit - PO fixes a held quotation (optionally
// updates totals/notes/items and the attached PDF) and re-notifies admin.
// Clears the hold fields.
//
// Multipart body: `payload` (JSON) + optional `quotationPdf` file.
// payload: { notes?, items?, clearPdf?: boolean }
//   - `items` optional - PO may fix the issue purely on the supplier side
//     (e.g. uploaded missing compliance PDF) and resubmit unchanged.
//   - `clearPdf: true` removes the existing quotationPdfUrl.
//   - A new file uploaded via `quotationPdf` replaces the existing one.
router.put('/:id/resubmit', authenticate, authorize('PURCHASE_OFFICER'), acceptQuotationPdf, async (req, res) => {
  try {
    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        purchaseRequest: { select: { id: true, requestNumber: true } },
        sourceRequests: { include: { purchaseRequest: { select: { id: true, requestNumber: true } } } },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (!quotation.heldAt) {
      return res.status(400).json({ error: 'Only held quotations can be resubmitted' });
    }
    if (quotation.isSelected) {
      return res.status(400).json({ error: 'Cannot resubmit a quotation that has already been approved' });
    }

    const { notes, items, clearPdf } = req.body || {};
    const newPdfUrl = req.file ? publicUrlFor('quotations', req.file.filename) : null;
    // Decide what to do with the PDF: new upload replaces, clearPdf wipes,
    // otherwise keep the existing one.
    let nextPdfUrl = quotation.quotationPdfUrl;
    if (newPdfUrl) nextPdfUrl = newPdfUrl;
    else if (clearPdf === true || clearPdf === 'true') nextPdfUrl = null;

    const result = await prisma.$transaction(async (tx) => {
      // Optional item rewrite - mirrors PUT /:id behaviour for non-union quotations.
      // Union quotation items keep their sourceAllocations untouched (PO cannot
      // restructure allocations during a resubmit; that requires delete+recreate).
      if (Array.isArray(items) && items.length > 0 && !quotation.isUnion) {
        for (const item of items) {
          if (!item.supplierName || !String(item.supplierName).trim()) {
            throw new Error('Each item requires a supplier name');
          }
        }
        await tx.quotationItem.deleteMany({ where: { quotationId: req.params.id } });
        const totalAmount = items.reduce((sum, it) => sum + (it.quantity * it.unitPrice), 0);

        const itemsWithSupplier = [];
        for (const item of items) {
          const supplierId = await resolveSupplierId(item.supplierName, item.supplierContact, item.supplierAddress, item.supplierId);
          itemsWithSupplier.push({ ...item, supplierId });
        }

        const { hardIssues } = await checkSuppliersCompliance(itemsWithSupplier.map(i => i.supplierId));
        if (hardIssues.length > 0) {
          throw Object.assign(new Error('compliance'), { compliance: hardIssues });
        }

        await tx.quotation.update({
          where: { id: req.params.id },
          data: {
            notes: notes !== undefined ? notes : quotation.notes,
            totalAmount,
            holdNote: null,
            heldAt: null,
            quotationPdfUrl: nextPdfUrl,
            items: {
              create: itemsWithSupplier.map(it => ({
                productId: it.productId || null,
                productName: it.productName,
                productUnit: it.productUnit || 'pcs',
                quantity: it.quantity,
                unitPrice: it.unitPrice,
                totalPrice: it.quantity * it.unitPrice,
                supplierId: it.supplierId,
                supplierName: String(it.supplierName).trim(),
                supplierContact: it.supplierContact || null,
                supplierAddress: it.supplierAddress || null,
              })),
            },
          },
        });
      } else {
        // Notes / PDF-only resubmit: clear hold fields (+ update PDF if changed).
        await tx.quotation.update({
          where: { id: req.params.id },
          data: {
            notes: notes !== undefined ? notes : quotation.notes,
            holdNote: null,
            heldAt: null,
            quotationPdfUrl: nextPdfUrl,
          },
        });
      }

      // Linked PRs: re-flip items back to QUOTATION_SUBMITTED.
      const linkedPRIds = quotation.isUnion
        ? quotation.sourceRequests.map(s => s.purchaseRequestId)
        : (quotation.purchaseRequest ? [quotation.purchaseRequest.id] : []);
      for (const prId of linkedPRIds) {
        const prItems = await tx.purchaseRequestItem.findMany({
          where: { requestId: prId },
          select: { id: true },
        });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, prId);
      }

      return tx.quotation.findUnique({
        where: { id: req.params.id },
        include: { items: true, createdBy: { select: { id: true, name: true } } },
      });
    });

    // Notify every approver eligible to act on this quotation's tier - they
    // need to know the held quote is back in the queue.
    const tier = getTier(result.totalAmount);
    const approvers = await getApproversForTier(tier);
    for (const a of approvers) {
      await prisma.notification.create({
        data: {
          type: 'QUOTATION_RESUBMITTED',
          title: `Quotation ${quotation.quotationNumber} resubmitted - review`,
          message: `Held quotation ${quotation.quotationNumber} was updated and resubmitted by ${req.user.name}. Tier ${tier} (${getTierLabel(tier)}). Please re-review.`,
          targetUserId: a.id,
          sentById: req.user.id,
        },
      });
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'RESUBMIT_QUOTATION',
        entity: 'Quotation',
        entityId: req.params.id,
        details: {
          quotationNumber: quotation.quotationNumber,
          totalAmount: result.totalAmount,
          itemsRewritten: Array.isArray(items) && items.length > 0,
        },
        ipAddress: req.ip,
      },
    });

    res.json(result);
  } catch (error) {
    if (error?.compliance) {
      return res.status(400).json(complianceErrorPayload(error.compliance));
    }
    if (error?.message === 'Each item requires a supplier name') {
      return res.status(400).json({ error: error.message });
    }
    console.error('Resubmit quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/quotations/:id/select - ADMIN approves a quotation + creates PurchaseOrder(s)
router.put('/:id/select', authenticate, authorize('ADMIN'), async (req, res) => {
  try {
    const selectionNote = typeof req.body?.selectionNote === 'string' ? req.body.selectionNote.trim() : '';
    if (!selectionNote) {
      return res.status(400).json({ error: 'Selection note is required when approving a quotation' });
    }

    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        items: true,
        purchaseRequest: {
          include: {
            manager: { select: { id: true, name: true, role: true } },
            unit: { select: { name: true } },
            items: true,
          },
        },
        sourceRequests: {
          include: {
            purchaseRequest: {
              include: {
                manager: { select: { id: true, name: true, role: true } },
                unit: { select: { name: true, code: true } },
                items: true,
              },
            },
          },
        },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });

    // For union: derive PR list from sourceRequests; for single: from purchaseRequest
    const sourcePRs = quotation.isUnion
      ? quotation.sourceRequests.map(s => s.purchaseRequest)
      : [quotation.purchaseRequest];

    if (sourcePRs.length === 0 || sourcePRs.some(pr => !pr)) {
      return res.status(400).json({ error: 'Quotation has no resolvable source purchase requests' });
    }

    // Quotations can be approved while the PR is mid-flight (some items already
    // approved/ordered, others still awaiting). Reject only states where no work
    // belongs (pending admin, rejected, etc.).
    for (const pr of sourcePRs) {
      if (!['QUOTATION_SUBMITTED', 'IN_PROGRESS', 'QUOTATION_APPROVED'].includes(pr.status)) {
        return res.status(400).json({
          error: `PR ${pr.requestNumber} is not ready for quotation approval (current: ${pr.status})`,
        });
      }
    }

    // Submission gate: admin can't approve a quotation the PO hasn't explicitly
    // sent over. This is the matching half of the "Send to Admin" button -
    // until the PO clicks it, the quote is a draft and invisible/unactionable
    // to admin.
    if (!quotation.submittedToAdminAt) {
      return res.status(400).json({
        error: 'Quotation has not been sent to admin yet. The Purchase Officer must submit it first.',
      });
    }

    // A quotation another approval replaced is history only - the screens hide
    // it, and the server must refuse it too (it would order lines twice).
    if (quotation.supersededAt) {
      return res.status(400).json({
        error: 'This quotation was replaced by another approved quotation and can no longer be approved.',
      });
    }

    // Hold-fix gate: a held quotation must be resubmitted by the PO first
    // (which clears holdNote/heldAt) before admin can approve it.
    if (quotation.heldAt) {
      return res.status(400).json({
        error: 'Quotation is on hold. The Purchase Officer must resubmit it before approval.',
      });
    }

    const tier = getTier(quotation.totalAmount);
    if (!canApprove(req.user, quotation.totalAmount)) {
      return res.status(403).json({
        error: `This quotation totals ₹${quotation.totalAmount.toLocaleString('en-IN')} (${tier}). Approval required from: ${getTierLabel(tier)}.`,
        tier,
        requiredApprovers: getTierLabel(tier),
      });
    }

    // Re-check supplier compliance at approval time. Vendor Evaluation is still
    // a hard block (no PO without one), but an expired Supplier Assessment is
    // only a soft warning - admin can approve and let procurement chase the
    // updated assessment after the PO is in flight.
    const approvalSupplierIds = quotation.items.map(i => i.supplierId).filter(Boolean);
    const { hardIssues: approvalHard } = await checkSuppliersCompliance(approvalSupplierIds);
    if (approvalHard.length > 0) {
      return res.status(400).json(complianceErrorPayload(approvalHard));
    }

    // PO display name: derived from the source PR number(s). For unions list every
    // source PR; for single, use that PR's number directly.
    const orderName = quotation.isUnion
      ? `UNION: ${sourcePRs.map(p => p.requestNumber).join(' + ')}`
      : quotation.purchaseRequest.requestNumber;

    // For non-union: match by productName. Normalize to defeat whitespace/case
    // drift between quotation-entered names and PR-item names.
    const allPRItems = sourcePRs.flatMap(p => p.items);
    const matchPRItem = (productName) => {
      const target = normalizeName(productName);
      const hit = allPRItems.find((i) => normalizeName(i.productName) === target);
      return hit ? hit.id : null;
    };

    // Group items by supplierName (one PO per supplier, as today)
    const groups = new Map();
    for (const item of quotation.items) {
      const key = (item.supplierName || '').trim().toLowerCase();
      if (!key) continue;
      if (!groups.has(key)) {
        groups.set(key, {
          supplierId: item.supplierId || null,
          supplierName: item.supplierName.trim(),
          supplierContact: item.supplierContact || null,
          supplierAddress: item.supplierAddress || null,
          items: [],
        });
      }
      const g = groups.get(key);
      if (!g.supplierId && item.supplierId) g.supplierId = item.supplierId;
      g.items.push(item);
    }

    if (groups.size === 0) {
      return res.status(400).json({ error: 'Quotation has no items with suppliers' });
    }

    // Which PR items this quotation actually locks in. Computed up front because
    // BOTH the de-selection below and the supersede step further down have to
    // reason about item coverage, not merely about "same PR".
    const approvedPrItemIdSet = new Set();
    if (quotation.isUnion) {
      for (const qi of quotation.items) {
        if (Array.isArray(qi.sourceAllocations)) {
          for (const src of qi.sourceAllocations) approvedPrItemIdSet.add(src.purchaseRequestItemId);
        }
      }
    } else {
      const parentItems = quotation.purchaseRequest?.items || [];
      for (const qi of quotation.items) {
        const target = normalizeName(qi.productName);
        const match = parentItems.find(p => normalizeName(p.productName) === target);
        if (match) approvedPrItemIdSet.add(match.id);
      }
    }

    // Does another quotation quote for any of the SAME PR items this approval
    // locks in? Only then is it a competitor.
    const prItemsByPR = new Map(sourcePRs.map(p => [p.id, p.items || []]));
    const overlapsApproved = (q) => (q.items || []).some((qi) => {
      if (q.isUnion && Array.isArray(qi.sourceAllocations)) {
        return qi.sourceAllocations.some(s => approvedPrItemIdSet.has(s.purchaseRequestItemId));
      }
      // Non-union: resolve the product name against ITS OWN PR's lines only.
      // Searching every source PR's lines at once lets a union approval match a
      // same-named line on a different PR and de-select a quotation that does not
      // actually compete - the very regression this change exists to stop.
      const scoped = prItemsByPR.get(q.purchaseRequestId) || [];
      const target = normalizeName(qi.productName);
      const match = scoped.find(p => normalizeName(p.productName) === target);
      return !!match && approvedPrItemIdSet.has(match.id);
    });

    // No line may end up on two orders. If one of this quotation's lines is
    // already on a purchase order from a DIFFERENT quotation, the right move is
    // to revoke that approval first (POST /:id/revoke), not to order it again.
    // This quotation's own orders are excluded so a repeat approval still
    // reaches the idempotent branch below.
    if (approvedPrItemIdSet.size > 0) {
      const lineIds = [...approvedPrItemIdSet];
      const [direct, viaUnion] = await Promise.all([
        prisma.purchaseOrderItem.findFirst({
          where: { purchaseRequestItemId: { in: lineIds }, purchaseOrder: { quotationId: { not: quotation.id } } },
          select: { productName: true, purchaseOrder: { select: { orderNumber: true, supplierName: true } } },
        }),
        prisma.purchaseOrderItemAllocation.findFirst({
          where: { purchaseRequestItemId: { in: lineIds }, purchaseOrderItem: { purchaseOrder: { quotationId: { not: quotation.id } } } },
          select: { purchaseOrderItem: { select: { productName: true, purchaseOrder: { select: { orderNumber: true, supplierName: true } } } } },
        }),
      ]);
      const hit = direct || viaUnion?.purchaseOrderItem;
      if (hit) {
        const orderLabel = hit.purchaseOrder.orderNumber || `the ${hit.purchaseOrder.supplierName} draft order`;
        return res.status(400).json({
          error: `"${hit.productName}" is already on ${orderLabel} from another approved quotation. Revoke that approval first if this quotation should replace it.`,
        });
      }
    }

    // Set when the approval turns out to be a repeat - the orders already exist,
    // so there is nothing new to announce.
    let alreadyApproved = false;

    const createdOrders = await prisma.$transaction(async (tx) => {
      // Approving twice must not produce a second set of orders. Without this,
      // a re-approval - a double click, a retried request, or an admin pressing
      // Approve again because the PR still looked un-progressed - created a whole
      // duplicate PO set and double-counted purchasedQty on every PR item.
      const existingOrders = await tx.purchaseOrder.findMany({
        where: { quotationId: req.params.id },
        include: { items: { include: { allocations: true } }, sourceRequests: true },
      });
      if (existingOrders.length > 0) {
        // The orders exist, so this quotation IS the approved one - repair the
        // flag if it drifted, then hand back what is already there.
        await tx.quotation.update({
          where: { id: req.params.id },
          data: { isSelected: true, selectionNote },
        });
        // Repairing the flag alone is not enough. While it was false the item
        // rollup read it as "not approved" and pushed those PR lines back to
        // QUOTATION_SUBMITTED, taking the PR status with them. Re-derive both, or
        // the admin presses Approve, sees a success, and nothing changes.
        for (const pr of sourcePRs) {
          const prItems = await tx.purchaseRequestItem.findMany({
            where: { requestId: pr.id },
            select: { id: true },
          });
          await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
          await syncPRStatusAfterChange(tx, pr.id);
        }
        alreadyApproved = true;
        return existingOrders;
      }

      // Make selection exclusive - but only against quotations that quote for the
      // SAME PR items. A PR is routinely split across several quotations (one per
      // supplier / per material) and those are NOT competitors: de-selecting them
      // knocked their items back to "quotation submitted", which made the PR look
      // un-progressed and invited exactly the re-approval that bred duplicate POs.
      const sourcePrIds = sourcePRs.map(p => p.id);
      const otherSelected = await tx.quotation.findMany({
        where: {
          id: { not: req.params.id },
          isSelected: true,
          OR: [
            { purchaseRequestId: { in: sourcePrIds } },
            { sourceRequests: { some: { purchaseRequestId: { in: sourcePrIds } } } },
          ],
        },
        select: {
          id: true,
          isUnion: true,
          // Needed by overlapsApproved to scope a non-union competitor's product
          // names to its own PR.
          purchaseRequestId: true,
          items: { select: { productName: true, sourceAllocations: true } },
        },
      });
      const losingIds = otherSelected.filter(overlapsApproved).map(q => q.id);
      if (losingIds.length > 0) {
        await tx.quotation.updateMany({
          where: { id: { in: losingIds } },
          data: { isSelected: false },
        });
      }

      await tx.quotation.update({
        where: { id: req.params.id },
        data: { isSelected: true, selectionNote },
      });

      // Soft-archive the now-stale competing quotations. Any UNSELECTED quotation
      // (single or union) that covers an item this approval just locked in
      // can never be approved - its items will move to QUOTATION_APPROVED and
      // the PO it would produce would conflict. We DON'T delete them: the
      // product's Supplier History tab reads QuotationItem-where-not-selected
      // to surface "Quoted but not bought" prices. Setting supersededAt hides
      // them from the active queue while keeping the price/supplier audit trail.
      //
      // Coverage (approvedPrItemIdSet / overlapsApproved) is computed once above
      // the transaction - the de-selection step needs the same answer.
      const approvedItemIds = approvedPrItemIdSet;

      if (approvedItemIds.size > 0) {
        // Pull every unselected quotation linked to these PRs (single or union)
        // and check whether its coverage overlaps the just-approved item set.
        const competing = await tx.quotation.findMany({
          where: {
            id: { not: req.params.id },
            isSelected: false,
            OR: [
              { purchaseRequestId: { in: sourcePrIds } },
              { sourceRequests: { some: { purchaseRequestId: { in: sourcePrIds } } } },
            ],
          },
          select: {
            id: true,
            isUnion: true,
            purchaseRequestId: true,
            items: { select: { productName: true, sourceAllocations: true } },
          },
        });

        // For productName-based overlap (single-PR quotations), we need the PR
        // items list for each touched PR to translate productName → itemId.
        const prItemsByPR = new Map();
        for (const pr of sourcePRs) prItemsByPR.set(pr.id, pr.items);

        const toDelete = [];
        for (const q of competing) {
          let overlaps = false;
          if (q.isUnion) {
            overlaps = q.items.some(qi =>
              Array.isArray(qi.sourceAllocations) &&
              qi.sourceAllocations.some(s => approvedItemIds.has(s.purchaseRequestItemId))
            );
          } else if (q.purchaseRequestId) {
            const prItems = prItemsByPR.get(q.purchaseRequestId) || [];
            overlaps = q.items.some(qi => {
              const target = normalizeName(qi.productName);
              const match = prItems.find(p => normalizeName(p.productName) === target);
              return match && approvedItemIds.has(match.id);
            });
          }
          if (overlaps) toDelete.push(q.id);
        }
        if (toDelete.length > 0) {
          await tx.quotation.updateMany({
            where: { id: { in: toDelete } },
            data: { supersededAt: new Date(), supersededByQuotationId: req.params.id },
          });
        }
      }

      const orders = [];
      for (const g of groups.values()) {
        const groupTotal = g.items.reduce((sum, it) => sum + it.totalPrice, 0);

        // Build per-item create payload. For union items the quotation item carries `sourceAllocations`;
        // those become PurchaseOrderItemAllocation rows. Non-union falls back to the existing
        // purchaseRequestItemId field.
        const itemCreates = g.items.map((item) => {
          const base = {
            productId: item.productId || null,
            productName: item.productName,
            productUnit: item.productUnit,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
            itemStatus: 'WAITING',
            supplierId: item.supplierId || g.supplierId || null,
          };
          if (quotation.isUnion && Array.isArray(item.sourceAllocations) && item.sourceAllocations.length > 0) {
            return {
              ...base,
              purchaseRequestItemId: null,
              allocations: {
                create: item.sourceAllocations.map(src => ({
                  purchaseRequestItemId: src.purchaseRequestItemId,
                  allocatedQty: src.allocatedQty,
                  receivedQty: 0,
                })),
              },
            };
          }
          return {
            ...base,
            purchaseRequestItemId: matchPRItem(item.productName),
          };
        });

        const po = await tx.purchaseOrder.create({
          data: {
            // No number yet. Purchase type RAPS/PO/<FY>/<n> in on the PO page
            // before this draft can be placed - see PATCH
            // /api/purchase-orders/:id/assign-number.
            orderNumber: null,
            customName: orderName,
            // For union POs, leave purchaseRequestId null and rely on sourceRequests; for single, keep legacy link
            purchaseRequestId: quotation.isUnion ? null : sourcePRs[0].id,
            isUnion: quotation.isUnion,
            quotationId: quotation.id,
            supplierId: g.supplierId || null,
            supplierName: g.supplierName,
            totalAmount: groupTotal,
            status: 'PENDING_ACCOUNTING',
            createdById: req.user.id,
            items: { create: itemCreates },
            ...(quotation.isUnion ? {
              sourceRequests: { create: sourcePRs.map(pr => ({ purchaseRequestId: pr.id })) },
            } : {}),
          },
          include: { items: { include: { allocations: true } }, sourceRequests: true },
        });
        orders.push(po);
      }

      // Roll purchasedQty up onto each PurchaseRequestItem so reports and
      // overrun guards reflect what the PO actually committed to.
      const prItemDeltas = new Map();
      for (const po of orders) {
        for (const poItem of po.items) {
          if (po.isUnion) {
            for (const alloc of (poItem.allocations || [])) {
              prItemDeltas.set(
                alloc.purchaseRequestItemId,
                (prItemDeltas.get(alloc.purchaseRequestItemId) || 0) + alloc.allocatedQty,
              );
            }
          } else if (poItem.purchaseRequestItemId) {
            prItemDeltas.set(
              poItem.purchaseRequestItemId,
              (prItemDeltas.get(poItem.purchaseRequestItemId) || 0) + poItem.quantity,
            );
          }
        }
      }
      for (const [prItemId, delta] of prItemDeltas) {
        await tx.purchaseRequestItem.update({
          where: { id: prItemId },
          data: { purchasedQty: { increment: delta } },
        });
      }

      // Recompute per-item statuses (selected items → QUOTATION_APPROVED) and
      // sync the parent PR.status. If a PR still has AWAITING items the PR
      // stays at IN_PROGRESS instead of jumping straight to QUOTATION_APPROVED.
      for (const pr of sourcePRs) {
        const prItems = await tx.purchaseRequestItem.findMany({
          where: { requestId: pr.id },
          select: { id: true },
        });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, pr.id);
      }

      // If the approved quotation was tied to a MaterialPool (i.e. any of its
      // sourceAllocations point at items in a pool), flip that pool to
      // APPROVED so the PO knows the bundle is locked in. The PR-items
      // continue downstream via the union PO's allocation chain.
      if (quotation.isUnion) {
        const approvedPrItemIds = [];
        for (const qi of quotation.items) {
          if (Array.isArray(qi.sourceAllocations)) {
            for (const src of qi.sourceAllocations) approvedPrItemIds.push(src.purchaseRequestItemId);
          }
        }
        if (approvedPrItemIds.length > 0) {
          const poolMembers = await tx.materialPoolItem.findMany({
            where: { purchaseRequestItemId: { in: approvedPrItemIds } },
            select: { poolId: true },
          });
          const poolIds = [...new Set(poolMembers.map(m => m.poolId))];
          if (poolIds.length > 0) {
            await tx.materialPool.updateMany({
              where: { id: { in: poolIds } },
              data: { status: 'APPROVED' },
            });
          }
        }
      }

      return orders;
    });

    // A repeat approval creates nothing, so it announces nothing - re-firing the
    // "orders created" notifications would be a second lie about the same event.
    if (alreadyApproved) {
      return res.json({
        alreadyApproved: true,
        message: 'This quotation was already approved - its purchase order(s) already exist. No new orders were created.',
        orders: createdOrders,
      });
    }

    // The orders have no number yet - Purchase fill that in - so the summary is
    // keyed on the supplier and value instead.
    const supplierSummary = createdOrders
      .map(o => `${o.supplierName} (₹${o.totalAmount.toLocaleString('en-IN')})`)
      .join('; ');

    if (quotation.isUnion) {
      // Notify the PO once, plus each source PR's creator individually
      await prisma.notification.create({
        data: {
          type: 'QUOTATION_APPROVED',
          title: `Union Quotation Approved: ${quotation.quotationNumber}`,
          message: `Admin approved union quotation covering ${sourcePRs.length} PRs. ${createdOrders.length} union purchase order(s) created - ${supplierSummary}. Each order is numbered 000 until you update it with the number from your PO register - do that before placing it.`,
          targetRole: 'PURCHASE_OFFICER',
          sentById: req.user.id,
        },
      });
      for (const pr of sourcePRs) {
        if (!pr.managerId) continue;
        await prisma.notification.create({
          data: {
            type: 'PURCHASE_REQUEST_APPROVED',
            title: `Your PR ${pr.requestNumber} is now under a Union PO`,
            message: `Your purchase request ${pr.requestNumber} has been consolidated into ${createdOrders.length} union order(s) alongside ${sourcePRs.length - 1} other unit(s). Suppliers: ${[...new Set(createdOrders.map(o => o.supplierName))].join(', ')}. Purchase will issue the PO number(s) shortly.`,
            targetUserId: pr.managerId,
            sentById: req.user.id,
          },
        });
      }
    } else {
      await prisma.notification.create({
        data: {
          type: 'QUOTATION_APPROVED',
          title: `Quotation Approved: ${quotation.purchaseRequest.requestNumber}`,
          message: `Admin approved quotation for order "${orderName}". ${createdOrders.length} purchase order(s) created - ${supplierSummary}. Each order is numbered 000 until you update it with the number from your PO register - do that before placing it.`,
          targetRole: 'PURCHASE_OFFICER',
          sentById: req.user.id,
        },
      });
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: quotation.isUnion ? 'SELECT_UNION_QUOTATION' : 'SELECT_QUOTATION',
        entity: 'Quotation',
        entityId: quotation.id,
        details: {
          quotationNumber: quotation.quotationNumber,
          isUnion: quotation.isUnion,
          totalAmount: quotation.totalAmount,
          orderName,
          sourcePurchaseRequests: sourcePRs.map(p => ({ id: p.id, requestNumber: p.requestNumber })),
          purchaseOrders: createdOrders.map(o => ({
            id: o.id,
            orderNumber: o.orderNumber, // null - Purchase fill it in afterwards
            supplierName: o.supplierName,
            totalAmount: o.totalAmount,
          })),
        },
        ipAddress: req.ip,
      },
    });

    res.json({ message: 'Quotation approved and orders created', purchaseOrders: createdOrders });
  } catch (error) {
    console.error('Select quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quotations/:id/revoke - Purchase pulls back an APPROVED quotation.
// Real-world case: two suppliers were asked, only one replied in time, that
// quote got approved, then the late one came in cheaper. Approval already
// created draft PO(s), so revoking is only allowed while EVERY one of them is
// still untouched (not placed, no payment, no goods, no QC, no inward). Those
// drafts are deleted, the PR quantities they committed are released, any
// competing quotes this approval had superseded come back, and this quote
// returns to PO draft. Purchase then adds / edits the better quote and sends
// the set to admin again - a fresh approval is always required.
// Admin can revoke too (e.g. approved the wrong supplier by mistake).
// Quotation-stage PRs, plus PRs whose OTHER lines already moved on (order
// placed, goods in, ...) - advancePRStage below puts those back to a
// quotation-stage status so the reopened line can be quoted again.
const REVOKABLE_PR_STATUSES = ['APPROVED', 'IN_PROGRESS', 'QUOTATION_SUBMITTED', 'QUOTATION_APPROVED', ...POST_QUOTATION_STAGES];

// Thrown inside the revoke transaction when the state changed under us
// (order placed / quote revoked by someone else between the check and the write).
class RevokeConflict extends Error {}

router.post('/:id/revoke', authenticate, authorize('PURCHASE_OFFICER', 'ADMIN'), async (req, res) => {
  try {
    const check = validateReason(req.body?.reason, { fieldLabel: 'reason for revoking the approval' });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const reason = check.cleaned || String(req.body.reason).trim();

    const quotation = await prisma.quotation.findUnique({
      where: { id: req.params.id },
      include: {
        items: { select: { sourceAllocations: true } },
        purchaseRequest: { select: { id: true, requestNumber: true, status: true } },
        sourceRequests: { include: { purchaseRequest: { select: { id: true, requestNumber: true, status: true } } } },
        purchaseOrders: {
          include: {
            items: { include: { allocations: true } },
            _count: { select: { paymentRequests: true, qcInspections: true } },
          },
        },
      },
    });

    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    if (!quotation.isSelected) {
      return res.status(400).json({ error: 'Only an approved quotation can be revoked' });
    }

    const orders = quotation.purchaseOrders;
    const orderIds = orders.map(o => o.id);
    const inwardCount = orderIds.length === 0 ? 0 : await prisma.materialInwardRegister.count({
      where: { purchaseOrderId: { in: orderIds } },
    });

    // Once anything real has happened on a PO the approval can no longer be
    // quietly undone - the order has to be dealt with on the PO page instead.
    const blockers = [];
    for (const o of orders) {
      const label = o.orderNumber || `${o.supplierName} draft`;
      if (o.status !== 'PENDING_ACCOUNTING' || o.creditPlacedAt) blockers.push(`${label} has already been placed`);
      if (o._count.paymentRequests > 0) blockers.push(`${label} has a payment request`);
      if (o.goodsArrived || o.items.some(i => (i.receivedQty || 0) > 0)) blockers.push(`${label} has goods received`);
      if (o._count.qcInspections > 0) blockers.push(`${label} has a QC inspection`);
      if (o.closedAt) blockers.push(`${label} is closed`);
    }
    if (inwardCount > 0) blockers.push('stores have already inwarded material against these orders');
    if (blockers.length > 0) {
      return res.status(400).json({
        error: `Cannot revoke - ${blockers.join('; ')}. Only approvals whose purchase orders are still unplaced drafts can be revoked.`,
        blockers,
      });
    }

    const sourcePRs = quotation.isUnion
      ? quotation.sourceRequests.map(s => s.purchaseRequest).filter(Boolean)
      : (quotation.purchaseRequest ? [quotation.purchaseRequest] : []);

    // A closed, rejected or on-hold PR takes no new quotations.
    const pastQuoting = sourcePRs.filter(pr => !REVOKABLE_PR_STATUSES.includes(pr.status));
    if (pastQuoting.length > 0) {
      return res.status(400).json({
        error: `Cannot revoke - ${pastQuoting.map(pr => `${pr.requestNumber} is ${pr.status.replace(/_/g, ' ').toLowerCase()}`).join('; ')}. That PR can no longer take a new quotation.`,
      });
    }

    // Same rollup the approval did, run in reverse.
    const prItemDeltas = new Map();
    for (const po of orders) {
      for (const poItem of po.items) {
        if (po.isUnion) {
          for (const alloc of (poItem.allocations || [])) {
            prItemDeltas.set(alloc.purchaseRequestItemId, (prItemDeltas.get(alloc.purchaseRequestItemId) || 0) + alloc.allocatedQty);
          }
        } else if (poItem.purchaseRequestItemId) {
          prItemDeltas.set(poItem.purchaseRequestItemId, (prItemDeltas.get(poItem.purchaseRequestItemId) || 0) + poItem.quantity);
        }
      }
    }

    let restoredCount = 0;
    await prisma.$transaction(async (tx) => {
      // Claim the quotation first - a second revoke (double click, or Admin and
      // Purchase at once) finds isSelected already false and stops here.
      const claimed = await tx.quotation.updateMany({
        where: { id: quotation.id, isSelected: true },
        data: { isSelected: false },
      });
      if (claimed.count === 0) throw new RevokeConflict('This approval has already been revoked.');

      // Atomic decrement (approval used an atomic increment), then floor at 0
      // in case legacy data was already short.
      for (const [prItemId, delta] of prItemDeltas) {
        await tx.purchaseRequestItem.updateMany({ where: { id: prItemId }, data: { purchasedQty: { decrement: delta } } });
      }
      if (prItemDeltas.size > 0) {
        await tx.purchaseRequestItem.updateMany({
          where: { id: { in: [...prItemDeltas.keys()] }, purchasedQty: { lt: 0 } },
          data: { purchasedQty: 0 },
        });
      }

      // Items, allocations, source links and number history cascade. Re-check
      // the draft conditions in the same statement: if an order got placed
      // after the checks above, fewer rows match and the whole revoke rolls back.
      if (orderIds.length > 0) {
        const deleted = await tx.purchaseOrder.deleteMany({
          where: {
            id: { in: orderIds },
            status: 'PENDING_ACCOUNTING',
            creditPlacedAt: null,
            goodsArrived: false,
            closedAt: null,
            paymentRequests: { none: {} },
            qcInspections: { none: {} },
          },
        });
        if (deleted.count !== orderIds.length) {
          throw new RevokeConflict('One of the purchase orders was placed or updated just now. Refresh and check it before revoking.');
        }
      }

      // Competitors this approval pushed out come back exactly as they were
      // (sent to admin, draft or on hold), so admin can pick one of them again -
      // but only if none of their lines has since gone onto ANOTHER order.
      // Restoring such a quote would let admin approve it and create a second
      // PO for a line that is already being bought.
      const competitors = await tx.quotation.findMany({
        where: { supersededByQuotationId: quotation.id },
        select: {
          id: true,
          isUnion: true,
          purchaseRequestId: true,
          items: { select: { productName: true, sourceAllocations: true } },
        },
      });
      const restorableIds = [];
      for (const c of competitors) {
        let lineIds;
        if (c.isUnion) {
          lineIds = c.items.flatMap(qi => Array.isArray(qi.sourceAllocations) ? qi.sourceAllocations.map(a => a.purchaseRequestItemId) : []);
        } else {
          const names = new Set(c.items.map(qi => normalizeName(qi.productName)));
          const prLines = c.purchaseRequestId
            ? await tx.purchaseRequestItem.findMany({ where: { requestId: c.purchaseRequestId }, select: { id: true, productName: true } })
            : [];
          lineIds = prLines.filter(l => names.has(normalizeName(l.productName))).map(l => l.id);
        }
        const onOrder = lineIds.length === 0 ? 0 : (
          await tx.purchaseOrderItem.count({ where: { purchaseRequestItemId: { in: lineIds } } })
          + await tx.purchaseOrderItemAllocation.count({ where: { purchaseRequestItemId: { in: lineIds } } })
        );
        if (onOrder === 0) restorableIds.push(c.id);
      }
      if (restorableIds.length > 0) {
        await tx.quotation.updateMany({
          where: { id: { in: restorableIds } },
          data: { supersededAt: null, supersededByQuotationId: null },
        });
      }
      restoredCount = restorableIds.length;

      await tx.quotation.update({
        where: { id: quotation.id },
        data: {
          selectionNote: null,
          submittedToAdminAt: null,
          submittedToAdminById: null,
          revokedAt: new Date(),
          revokedById: req.user.id,
          revokeReason: reason,
          revokeCount: { increment: 1 },
        },
      });

      if (quotation.isUnion) {
        const prItemIds = quotation.items.flatMap(qi =>
          Array.isArray(qi.sourceAllocations) ? qi.sourceAllocations.map(s => s.purchaseRequestItemId) : []);
        if (prItemIds.length > 0) {
          const poolMembers = await tx.materialPoolItem.findMany({
            where: { purchaseRequestItemId: { in: prItemIds } },
            select: { poolId: true },
          });
          const poolIds = [...new Set(poolMembers.map(m => m.poolId))];
          if (poolIds.length > 0) {
            await tx.materialPool.updateMany({
              where: { id: { in: poolIds }, status: 'APPROVED' },
              data: { status: 'OPEN' },
            });
          }
        }
      }

      for (const pr of sourcePRs) {
        const prItems = await tx.purchaseRequestItem.findMany({ where: { requestId: pr.id }, select: { id: true } });
        await recomputePRItemQuotationStatus(tx, prItems.map(i => i.id));
        await syncPRStatusAfterChange(tx, pr.id);
      }
      // The revoked line now needs a quote again - pull a PR that other lines
      // had pushed to Order Placed (or later) back so it can take one.
      await advancePRStage(tx, sourcePRs.map(p => p.id), null);
    });

    const prLabel = sourcePRs.map(p => p.requestNumber).join(', ');
    const freedNumbers = orders.map(o => o.orderNumber).filter(Boolean);
    const byAdmin = req.user.role === 'ADMIN';
    const actor = req.user.name || (byAdmin ? 'Admin' : 'Purchase');
    const message = `${actor} (${byAdmin ? 'Admin' : 'Purchase'}) revoked the approval of quotation ${quotation.quotationNumber} (${prLabel}). ${orders.length} draft purchase order(s) were withdrawn${freedNumbers.length ? ` (${freedNumbers.join(', ')})` : ''}. ${byAdmin ? 'Purchase: add or edit the quotation and send it for approval again.' : 'A revised quotation will be sent for fresh approval.'} Reason: ${reason}`;
    // Tell everyone involved except the side that did it.
    const notifyRoles = byAdmin ? ['PURCHASE_OFFICER', 'ACCOUNTING'] : ['ADMIN', 'ACCOUNTING'];
    await prisma.notification.createMany({
      data: notifyRoles.map(role => ({
        type: 'QUOTATION_REVOKED',
        title: `Quotation Approval Revoked: ${quotation.quotationNumber}`,
        message,
        targetRole: role,
        sentById: req.user.id,
      })),
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'REVOKE_QUOTATION_APPROVAL',
        entity: 'Quotation',
        entityId: quotation.id,
        details: {
          quotationNumber: quotation.quotationNumber,
          reason,
          totalAmount: quotation.totalAmount,
          previousSelectionNote: quotation.selectionNote,
          sourcePurchaseRequests: sourcePRs,
          withdrawnPurchaseOrders: orders.map(o => ({ id: o.id, orderNumber: o.orderNumber, supplierName: o.supplierName, totalAmount: o.totalAmount })),
          restoredCompetingQuotations: restoredCount,
        },
        ipAddress: req.ip,
      },
    });

    res.json({
      message: `Approval revoked. ${orders.length} draft PO(s) withdrawn${restoredCount ? `, ${restoredCount} competing quotation(s) restored` : ''}. ${req.user.role === 'ADMIN' ? 'Purchase has been notified to send a revised quotation.' : 'Add or edit the quotation on the Quotations page, then send it to admin again.'}`,
      withdrawnOrders: orders.length,
      restoredCount,
    });
  } catch (error) {
    if (error instanceof RevokeConflict) return res.status(409).json({ error: error.message });
    console.error('Revoke quotation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
