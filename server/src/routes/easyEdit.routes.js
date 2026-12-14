// "Easy edit" screens for the hidden DATA_EDITOR login (and SUPERADMIN).
//
// The raw table editor (/api/data-editor) shows every column of every model,
// which non-technical staff can't find their way around. These endpoints back
// page-shaped editors - Stock Details, Purchase Requests, Purchase Orders,
// Material Inward and MIVs - that list records the way the real pages do and
// expose only the MAIN fields everyone sees.
//
// The important part is the chain: many values are copied into other records
// (a product's name onto PR/PO lines, a PO number into batch numbers, a batch
// number onto MIV lines …). Every save here runs in one transaction and carries
// the new value into those copies, so the rest of the system keeps agreeing.
//
// DATA_EDITOR is covert (see utils/hiddenRoles.js): nothing here writes a
// user-visible edit history or notification naming the editor. The generic
// auditLog middleware already skips hidden roles.
const express = require('express');
const { z } = require('zod');
const prisma = require('../config/db');
const { authenticate } = require('../middleware/auth');
const { dataEditorOnly } = require('../middleware/dataEditorOnly');
const { paginate, OWNER_DEPTS } = require('../utils/helpers');
const { renameMaterial, relinkPrLine, productByCode, codeOf } = require('../utils/materialChain');

const router = express.Router();
router.use(authenticate, dataEditorOnly);

const EPS = 0.0001;
const round = (n) => Math.round(n * 10000) / 10000;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Replace whole occurrences of `from` inside free text. The boundary stops
// "RAPS/PO/26-27/10" from matching inside "RAPS/PO/26-27/101".
const replaceWhole = (text, from, to) => {
  if (!text || !from) return text;
  const re = new RegExp(`(?<![0-9A-Za-z])${escapeRe(from)}(?![0-9A-Za-z])`, 'g');
  return String(text).replace(re, to);
};

// Swap one entry inside a comma-joined list ("B1, B2") - whole entries only.
const swapListEntry = (list, from, to) => (list || '')
  .split(',').map((t) => t.trim()).filter(Boolean).map((t) => (t === from ? to : t)).join(', ');

const optText = z.string().trim().max(2000).optional().nullable();
const optDate = z.union([z.string(), z.null()]).optional()
  .refine((v) => v == null || v === '' || !Number.isNaN(new Date(v).getTime()), 'Invalid date');
const toDate = (v) => (v ? new Date(v) : null);
const blankToNull = (v) => (v === undefined ? undefined : (v === '' ? null : v));

function sendError(res, error, label) {
  if (error instanceof z.ZodError) {
    const first = error.errors[0];
    return res.status(400).json({ error: `${first?.path?.join('.') || 'Input'}: ${first?.message || 'invalid'}` });
  }
  if (error.status) return res.status(error.status).json({ error: error.message });
  if (error.code === 'P2002') return res.status(409).json({ error: 'That number is already used by another record' });
  if (error.code === 'P2025') return res.status(404).json({ error: 'Record not found' });
  console.error(`[easy-edit] ${label} error:`, error);
  return res.status(500).json({ error: 'Something went wrong while saving' });
}

// Notification text that quotes an old number keeps misleading people after a
// rename, so it is rewritten too (best-effort, after the main transaction).
async function rewriteNotifications(from, to) {
  if (!from || !to || from === to) return;
  try {
    const stale = await prisma.notification.findMany({
      where: { OR: [{ title: { contains: from } }, { message: { contains: from } }] },
      select: { id: true, title: true, message: true },
    });
    for (const n of stale) {
      const title = replaceWhole(n.title, from, to);
      const message = replaceWhole(n.message, from, to);
      if (title !== n.title || message !== n.message) {
        await prisma.notification.update({ where: { id: n.id }, data: { title, message } });
      }
    }
  } catch (err) {
    console.error('[easy-edit] notification rewrite failed', err?.message);
  }
}

// A batch number is the lot's identity across the batch, the stock ledger, MIV
// lines, the inward register and the QC inspection. Rename it in all of them.
async function cascadeBatchNo(tx, { productId, batchId, from, to }) {
  if (!from || !to || from === to) return;
  if (batchId) await tx.productBatch.update({ where: { id: batchId }, data: { batchNo: to } });
  const movements = await tx.stockMovement.findMany({
    where: { productId, OR: [{ batchNumber: { contains: from } }, { notes: { contains: from } }] },
    select: { id: true, batchNumber: true, notes: true },
  });
  for (const mv of movements) {
    const batchNumber = mv.batchNumber ? swapListEntry(mv.batchNumber, from, to) : mv.batchNumber;
    const notes = replaceWhole(mv.notes, from, to);
    if (batchNumber !== mv.batchNumber || notes !== mv.notes) {
      await tx.stockMovement.update({ where: { id: mv.id }, data: { batchNumber, notes } });
    }
  }
  await tx.requestItem.updateMany({ where: { productId, materialBatchNo: from }, data: { materialBatchNo: to } });
  await tx.materialInwardRegister.updateMany({ where: { productId, batchNo: from }, data: { batchNo: to } });
}

// ════════════════════════════════ STOCK DETAILS ════════════════════════════════

router.get('/stock', async (req, res) => {
  try {
    const { skip, take } = paginate(req.query.page, req.query.limit);
    const q = (req.query.q || '').trim();
    const where = { isActive: true, isCustomerProperty: false };
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { materialCode: { contains: q, mode: 'insensitive' } },
        { category: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: { name: 'asc' },
        skip,
        take,
        select: {
          id: true, materialCode: true, name: true, category: true, unit: true,
          currentStock: true, minStockLevel: true, shelfLife: true, storageTemp: true,
          unitStocks: { where: { quantity: { gt: 0 } }, select: { quantity: true, unit: { select: { name: true, code: true } } } },
          deptStocks: { where: { quantity: { gt: 0 } }, select: { quantity: true, dept: true } },
        },
      }),
      prisma.product.count({ where }),
    ]);
    res.json({ rows, total, totalPages: Math.max(1, Math.ceil(total / take)) });
  } catch (error) { sendError(res, error, 'stock list'); }
});

router.get('/stock/:id', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, materialCode: true, name: true, category: true, unit: true, description: true,
        currentStock: true, minStockLevel: true, shelfLife: true, storageTemp: true,
        batches: { orderBy: { receivedDate: 'asc' } },
        unitStocks: { select: { unitId: true, quantity: true, unit: { select: { name: true, code: true } } } },
        deptStocks: { select: { dept: true, quantity: true } },
      },
    });
    if (!product) return res.status(404).json({ error: 'Material not found' });
    // All units, not just active ones - an old reservation may sit on a retired unit.
    const units = await prisma.unit.findMany({ select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } });
    const batchTotal = product.batches.reduce((a, b) => a + (b.remaining || 0), 0);
    res.json({
      ...product,
      batches: product.batches.map((b) => ({
        id: b.id, batchNo: b.batchNo, receivedDate: b.receivedDate, quantity: b.quantity,
        remaining: b.remaining, isFim: b.isFim, dateOfExpiry: b.dateOfExpiry,
      })),
      unbatched: round(product.currentStock - batchTotal),
      units,
      depts: OWNER_DEPTS,
    });
  } catch (error) { sendError(res, error, 'stock read'); }
});

const stockSchema = z.object({
  details: z.object({
    materialCode: z.string().trim().min(1, 'Material code is required'),
    name: z.string().trim().min(1, 'Name is required'),
    category: optText,
    unit: z.string().trim().min(1, 'UOM is required'),
    description: optText,
    minStockLevel: z.number().min(0).optional(),
    shelfLife: optText,
    storageTemp: optText,
  }),
  batches: z.array(z.object({
    id: z.string().uuid(),
    batchNo: optText,
    quantity: z.number().min(0),
    remaining: z.number().min(0),
    dateOfExpiry: optDate,
  })).default([]),
  unbatched: z.number().min(0).optional(),
  unitStocks: z.array(z.object({ unitId: z.string().uuid(), quantity: z.number().min(0) })).default([]),
  deptStocks: z.array(z.object({ dept: z.string().trim().min(1), quantity: z.number().min(0) })).default([]),
});

// One Save for the whole material: details + batches + reservations + total.
// Stock lives in three layers that must agree - FIFO batch balances, the
// unit/department reservations, and Product.currentStock (pool = total minus
// reservations). The total is rebuilt as Σ batch.remaining + stock without a
// batch, and reservations may never exceed it, so MIVs keep issuing correctly.
router.put('/stock/:id', async (req, res) => {
  try {
    const body = stockSchema.parse(req.body);
    const d = body.details;

    const result = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findUnique({
        where: { id: req.params.id },
        include: { batches: true, unitStocks: true, deptStocks: true },
      });
      if (!product) throw httpError(404, 'Material not found');

      // ── details + copies on PR / quotation / PO / pool / inward lines ──
      const detailData = {
        materialCode: d.materialCode, sku: d.materialCode, description: blankToNull(d.description),
        shelfLife: blankToNull(d.shelfLife), storageTemp: blankToNull(d.storageTemp),
      };
      if (d.minStockLevel !== undefined) detailData.minStockLevel = d.minStockLevel;
      await tx.product.update({ where: { id: product.id }, data: detailData });
      // Name / UOM / type are copied onto every document - see utils/materialChain.
      await renameMaterial(tx, product, { name: d.name, unit: d.unit, category: blankToNull(d.category) });

      // ── batches ──
      const byId = new Map(product.batches.map((b) => [b.id, b]));
      const remaining = new Map(product.batches.map((b) => [b.id, b.remaining]));
      for (const e of body.batches) {
        const b = byId.get(e.id);
        if (!b) throw httpError(400, 'A batch in the form does not belong to this material');
        const label = `Batch ${b.batchNo || '(no number)'}`;
        const stockMoved = Math.abs(e.quantity - b.quantity) > EPS || Math.abs(e.remaining - b.remaining) > EPS;
        if (b.isFim && stockMoved) throw httpError(400, `${label} is customer property (FIM) - its quantity can't be changed here`);
        if (e.remaining - e.quantity > EPS) throw httpError(400, `${label}: in stock (${e.remaining}) is more than received (${e.quantity})`);
        const newNo = blankToNull(e.batchNo) ?? null;
        if ((newNo || '') !== (b.batchNo || '')) {
          if (newNo && product.batches.some((o) => o.id !== b.id && o.batchNo === newNo)) {
            throw httpError(400, `Batch number "${newNo}" is already used on this material`);
          }
          if (b.batchNo && newNo) {
            await cascadeBatchNo(tx, { productId: product.id, batchId: b.id, from: b.batchNo, to: newNo });
          } else {
            await tx.productBatch.update({ where: { id: b.id }, data: { batchNo: newNo } });
          }
        }
        const data = {};
        if (Math.abs(e.quantity - b.quantity) > EPS) data.quantity = e.quantity;
        if (Math.abs(e.remaining - b.remaining) > EPS) { data.remaining = e.remaining; remaining.set(b.id, e.remaining); }
        if (e.dateOfExpiry !== undefined) {
          const exp = toDate(e.dateOfExpiry);
          if ((exp?.getTime() || 0) !== (b.dateOfExpiry?.getTime() || 0)) data.dateOfExpiry = exp;
        }
        if (Object.keys(data).length) await tx.productBatch.update({ where: { id: b.id }, data });
      }

      // ── total ──
      const oldBatchTotal = product.batches.reduce((a, b) => a + b.remaining, 0);
      const oldUnbatched = round(product.currentStock - oldBatchTotal);
      const newUnbatched = body.unbatched ?? Math.max(0, oldUnbatched);
      const newTotal = round([...remaining.values()].reduce((a, n) => a + n, 0) + newUnbatched);
      const delta = round(newTotal - product.currentStock);

      // ── reservations ──
      const unitIds = body.unitStocks.map((u) => u.unitId);
      if (new Set(unitIds).size !== unitIds.length) throw httpError(400, 'The same unit is listed twice');
      const deptNames = body.deptStocks.map((x) => x.dept);
      if (new Set(deptNames).size !== deptNames.length) throw httpError(400, 'The same department is listed twice');
      for (const x of body.deptStocks) {
        if (!OWNER_DEPTS.includes(x.dept)) throw httpError(400, `"${x.dept}" is not a department that holds stock`);
      }
      if (unitIds.length) {
        const found = await tx.unit.count({ where: { id: { in: unitIds } } });
        if (found !== unitIds.length) throw httpError(400, 'Unknown unit in the reservations');
      }
      // Rows left out of the form are cleared - the form always sends the full list.
      const finalUnits = new Map(product.unitStocks.map((u) => [u.unitId, 0]));
      body.unitStocks.forEach((u) => finalUnits.set(u.unitId, u.quantity));
      const finalDepts = new Map(product.deptStocks.map((x) => [x.dept, 0]));
      body.deptStocks.forEach((x) => finalDepts.set(x.dept, x.quantity));
      const reserved = round([...finalUnits.values(), ...finalDepts.values()].reduce((a, n) => a + n, 0));
      if (reserved - newTotal > EPS) {
        throw httpError(400, `Reserved for units/departments (${reserved}) is more than the total stock (${newTotal}). Lower a reservation.`);
      }
      for (const [unitId, quantity] of finalUnits) {
        const before = product.unitStocks.find((u) => u.unitId === unitId)?.quantity ?? 0;
        if (Math.abs(before - quantity) < EPS) continue;
        await tx.productUnitStock.upsert({
          where: { productId_unitId: { productId: product.id, unitId } },
          create: { productId: product.id, unitId, quantity },
          update: { quantity },
        });
      }
      for (const [dept, quantity] of finalDepts) {
        const before = product.deptStocks.find((x) => x.dept === dept)?.quantity ?? 0;
        if (Math.abs(before - quantity) < EPS) continue;
        await tx.productDeptStock.upsert({
          where: { productId_dept: { productId: product.id, dept } },
          create: { productId: product.id, dept, quantity },
          update: { quantity },
        });
      }

      if (Math.abs(delta) > EPS) {
        await tx.product.update({ where: { id: product.id }, data: { currentStock: newTotal } });
        // Ledger row so Stock Movements still reconciles to the new total.
        await tx.stockMovement.create({
          data: {
            productId: product.id, type: 'ADJUSTMENT', quantity: delta,
            referenceType: 'StockCorrection', notes: 'Stock correction',
          },
        });
      }
      return { currentStock: newTotal };
    }, { maxWait: 10000, timeout: 30000 });

    res.json({ ok: true, ...result });
  } catch (error) { sendError(res, error, 'stock save'); }
});

// Material picker for the PR-line "Material Code" box: active catalogue
// materials matching a code or name.
router.get('/materials', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const rows = await prisma.product.findMany({
      where: {
        isActive: true, isCustomerProperty: false,
        ...(q ? {
          OR: [
            { materialCode: { contains: q, mode: 'insensitive' } },
            { sku: { contains: q, mode: 'insensitive' } },
            { name: { contains: q, mode: 'insensitive' } },
          ],
        } : {}),
      },
      orderBy: { name: 'asc' },
      take: 30,
      select: { id: true, name: true, materialCode: true, sku: true, unit: true, currentStock: true },
    });
    res.json({ rows: rows.map((p) => ({ ...p, code: codeOf(p) })) });
  } catch (error) { sendError(res, error, 'material lookup'); }
});

// ═══════════════════════════════ PURCHASE REQUESTS ═══════════════════════════════

router.get('/prs', async (req, res) => {
  try {
    const { skip, take } = paginate(req.query.page, req.query.limit);
    const q = (req.query.q || '').trim();
    const where = {};
    if (q) {
      where.OR = [
        { requestNumber: { contains: q, mode: 'insensitive' } },
        { items: { some: { productName: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.purchaseRequest.findMany({
        where, orderBy: { createdAt: 'desc' }, skip, take,
        select: {
          id: true, requestNumber: true, status: true, createdAt: true, isRnd: true,
          unit: { select: { name: true } },
          manager: { select: { name: true } },
          workOrder: { select: { workOrderNumber: true } },
          items: { select: { productName: true, requestedQty: true, productUnit: true } },
        },
      }),
      prisma.purchaseRequest.count({ where }),
    ]);
    res.json({ rows, total, totalPages: Math.max(1, Math.ceil(total / take)) });
  } catch (error) { sendError(res, error, 'PR list'); }
});

router.get('/prs/:id', async (req, res) => {
  try {
    const pr = await prisma.purchaseRequest.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, requestNumber: true, status: true, createdAt: true, notes: true,
        unit: { select: { name: true } },
        manager: { select: { name: true } },
        items: {
          orderBy: { id: 'asc' },
          select: {
            id: true, productName: true, productUnit: true, requestedQty: true, adminApprovedQty: true,
            purchasedQty: true, requiredByDate: true, purpose: true, materialSpecification: true, itemRemarks: true,
            productId: true,
            product: { select: { id: true, name: true, materialCode: true, sku: true, isActive: true } },
          },
        },
      },
    });
    if (!pr) return res.status(404).json({ error: 'Purchase request not found' });
    res.json(pr);
  } catch (error) { sendError(res, error, 'PR read'); }
});

const prSchema = z.object({
  requestNumber: z.string().trim().min(1, 'PR number is required'),
  notes: optText,
  items: z.array(z.object({
    id: z.string().uuid(),
    // Material: a different code moves the line to that existing material; a new
    // name renames the material itself everywhere (utils/materialChain).
    materialCode: z.string().trim().max(100).optional().nullable(),
    productName: z.string().trim().min(1, 'Material name is required').max(500).optional(),
    requestedQty: z.number().min(0),
    adminApprovedQty: z.number().min(0).nullable().optional(),
    productUnit: z.string().trim().min(1),
    requiredByDate: optDate,
    purpose: optText,
    materialSpecification: optText,
    itemRemarks: optText,
  })).default([]),
});

router.put('/prs/:id', async (req, res) => {
  try {
    const body = prSchema.parse(req.body);
    const moved = [];
    const { oldNumber } = await prisma.$transaction(async (tx) => {
      const pr = await tx.purchaseRequest.findUnique({
        where: { id: req.params.id },
        select: {
          id: true, requestNumber: true,
          items: { select: { id: true, requestId: true, productId: true, productName: true, product: true } },
        },
      });
      if (!pr) throw httpError(404, 'Purchase request not found');
      const itemIds = new Set(pr.items.map((i) => i.id));
      const itemById = new Map(pr.items.map((i) => [i.id, i]));
      const relinked = new Set();

      // ── material changes first, so the line copy below reads the result ──
      for (const it of body.items) {
        const line = itemById.get(it.id);
        if (!line) throw httpError(400, 'A line in the form does not belong to this PR');
        const code = (it.materialCode || '').trim();
        const currentCode = line.product ? codeOf(line.product) : '';
        if (code && code !== currentCode) {
          const target = await productByCode(tx, code);
          if (!target) throw httpError(400, `No material with code ${code} in Master Data. Add it there first, or use an existing code.`);
          const out = await relinkPrLine(tx, line, target);
          if (out.changed) relinked.add(line.id);
          moved.push({ line: line.productName, to: `${target.name} (${codeOf(target)})`, ...out });
          continue;
        }
        const name = (it.productName || '').trim();
        if (name && name !== line.productName) {
          if (line.product) {
            // The line names a catalogue material - renaming it renames the material.
            await renameMaterial(tx, line.product, { name });
          } else {
            // Free-text line (Tools & Fixtures) - only this line and its copies.
            await tx.purchaseRequestItem.update({ where: { id: line.id }, data: { productName: name } });
          }
        }
      }

      await tx.purchaseRequest.update({
        where: { id: pr.id },
        data: { requestNumber: body.requestNumber, notes: blankToNull(body.notes) },
      });
      for (const it of body.items) {
        if (!itemIds.has(it.id)) throw httpError(400, 'A line in the form does not belong to this PR');
        await tx.purchaseRequestItem.update({
          where: { id: it.id },
          data: {
            requestedQty: it.requestedQty,
            adminApprovedQty: it.adminApprovedQty ?? null,
            // A relinked line takes its UOM from the new material.
            productUnit: relinked.has(it.id) ? undefined : it.productUnit,
            requiredByDate: it.requiredByDate === undefined ? undefined : toDate(it.requiredByDate),
            purpose: blankToNull(it.purpose),
            materialSpecification: blankToNull(it.materialSpecification),
            itemRemarks: blankToNull(it.itemRemarks),
          },
        });
      }

      // The PR number is quoted as text on inward rows and in stock-ledger notes.
      const from = pr.requestNumber;
      const to = body.requestNumber;
      if (from !== to) {
        const inward = await tx.materialInwardRegister.findMany({
          where: { prNumbers: { contains: from } }, select: { id: true, prNumbers: true },
        });
        for (const r of inward) {
          const prNumbers = swapListEntry(r.prNumbers, from, to);
          if (prNumbers !== r.prNumbers) await tx.materialInwardRegister.update({ where: { id: r.id }, data: { prNumbers } });
        }
        const moves = await tx.stockMovement.findMany({ where: { notes: { contains: from } }, select: { id: true, notes: true } });
        for (const m of moves) {
          const notes = replaceWhole(m.notes, from, to);
          if (notes !== m.notes) await tx.stockMovement.update({ where: { id: m.id }, data: { notes } });
        }
      }
      return { oldNumber: from };
    }, { maxWait: 10000, timeout: 30000 });

    await rewriteNotifications(oldNumber, body.requestNumber);
    res.json({ ok: true, moved });
  } catch (error) { sendError(res, error, 'PR save'); }
});

// ═══════════════════════════════ PURCHASE ORDERS ═══════════════════════════════

router.get('/pos', async (req, res) => {
  try {
    const { skip, take } = paginate(req.query.page, req.query.limit);
    const q = (req.query.q || '').trim();
    const where = {};
    if (q) {
      where.OR = [
        { orderNumber: { contains: q, mode: 'insensitive' } },
        { customName: { contains: q, mode: 'insensitive' } },
        { supplierName: { contains: q, mode: 'insensitive' } },
        { items: { some: { productName: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where, orderBy: { createdAt: 'desc' }, skip, take,
        select: {
          id: true, orderNumber: true, customName: true, supplierName: true, totalAmount: true,
          status: true, createdAt: true,
          purchaseRequest: { select: { requestNumber: true } },
          items: { select: { productName: true } },
        },
      }),
      prisma.purchaseOrder.count({ where }),
    ]);
    res.json({ rows, total, totalPages: Math.max(1, Math.ceil(total / take)) });
  } catch (error) { sendError(res, error, 'PO list'); }
});

router.get('/pos/:id', async (req, res) => {
  try {
    const po = await prisma.purchaseOrder.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, orderNumber: true, customName: true, supplierName: true, totalAmount: true,
        status: true, createdAt: true, isUnion: true,
        purchaseRequest: { select: { requestNumber: true } },
        items: {
          orderBy: { id: 'asc' },
          select: {
            id: true, productName: true, productUnit: true, quantity: true, unitPrice: true,
            totalPrice: true, receivedQty: true, _count: { select: { allocations: true } },
          },
        },
      },
    });
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    res.json(po);
  } catch (error) { sendError(res, error, 'PO read'); }
});

const poSchema = z.object({
  orderNumber: z.string().trim().max(120).optional().nullable(),
  customName: z.string().trim().min(1, 'Order name is required'),
  supplierName: z.string().trim().min(1, 'Supplier is required'),
  items: z.array(z.object({
    id: z.string().uuid(),
    quantity: z.number().min(0),
    unitPrice: z.number().min(0),
  })).default([]),
});

router.put('/pos/:id', async (req, res) => {
  try {
    const body = poSchema.parse(req.body);
    const newNumber = blankToNull(body.orderNumber) ?? null;

    const { oldNumber } = await prisma.$transaction(async (tx) => {
      const po = await tx.purchaseOrder.findUnique({
        where: { id: req.params.id },
        select: {
          id: true, orderNumber: true, supplierName: true,
          items: { select: { id: true, quantity: true, unitPrice: true, totalPrice: true, receivedQty: true, allocations: { select: { id: true } } } },
        },
      });
      if (!po) throw httpError(404, 'Purchase order not found');
      const items = new Map(po.items.map((i) => [i.id, i]));

      for (const e of body.items) {
        const it = items.get(e.id);
        if (!it) throw httpError(400, 'A line in the form does not belong to this PO');
        if (e.quantity + EPS < it.receivedQty) {
          throw httpError(400, `Ordered qty can't go below what has already arrived (${it.receivedQty})`);
        }
        const qtyMoved = Math.abs(e.quantity - it.quantity) > EPS;
        if (qtyMoved && it.allocations.length > 1) {
          throw httpError(400, 'This line is shared by several PRs (union order) - its quantity can\'t be changed here');
        }
        const totalPrice = round(e.quantity * e.unitPrice);
        await tx.purchaseOrderItem.update({
          where: { id: it.id }, data: { quantity: e.quantity, unitPrice: e.unitPrice, totalPrice },
        });
        if (qtyMoved && it.allocations.length === 1) {
          await tx.purchaseOrderItemAllocation.update({ where: { id: it.allocations[0].id }, data: { allocatedQty: e.quantity } });
        }
        it.totalPrice = totalPrice;
      }
      const totalAmount = round([...items.values()].reduce((a, i) => a + (i.totalPrice || 0), 0));

      await tx.purchaseOrder.update({
        where: { id: po.id },
        data: { orderNumber: newNumber, customName: body.customName, supplierName: body.supplierName, totalAmount },
      });

      if (body.supplierName !== po.supplierName) {
        await tx.materialInwardRegister.updateMany({ where: { purchaseOrderId: po.id }, data: { supplierName: body.supplierName } });
      }

      // PO number → batch numbers derived from it, ledger notes, MIV lines, QC lots, inward rows.
      const from = po.orderNumber;
      if (from && newNumber && from !== newNumber) {
        const derived = (v) => !!v && new RegExp(`^${escapeRe(from)}(?![0-9A-Za-z])`).test(String(v).trim());
        const rename = (v) => replaceWhole(v, from, newNumber);

        const inspections = await tx.qCInspection.findMany({ where: { purchaseOrderId: po.id }, select: { id: true, batchNo: true } });
        const movements = await tx.stockMovement.findMany({
          where: { referenceType: 'PurchaseOrder', referenceId: po.id }, select: { id: true, batchNumber: true, notes: true },
        });
        const inwardRows = await tx.materialInwardRegister.findMany({ where: { purchaseOrderId: po.id }, select: { id: true, batchNo: true } });
        const batches = movements.length
          ? await tx.productBatch.findMany({
            where: { referenceType: 'PurchaseOrder', referenceId: { in: movements.map((m) => m.id) } },
            select: { id: true, batchNo: true, notes: true },
          })
          : [];
        const oldBatchNos = new Set();
        [...inspections, ...inwardRows, ...batches].forEach((r) => { if (derived(r.batchNo)) oldBatchNos.add(r.batchNo); });
        movements.forEach((m) => { if (derived(m.batchNumber)) oldBatchNos.add(m.batchNumber); });

        for (const i of inspections) {
          if (derived(i.batchNo)) await tx.qCInspection.update({ where: { id: i.id }, data: { batchNo: rename(i.batchNo) } });
        }
        for (const m of movements) {
          const data = {};
          if (derived(m.batchNumber)) data.batchNumber = rename(m.batchNumber);
          const notes = rename(m.notes);
          if (notes !== m.notes) data.notes = notes;
          if (Object.keys(data).length) await tx.stockMovement.update({ where: { id: m.id }, data });
        }
        for (const b of batches) {
          const data = {};
          if (derived(b.batchNo)) data.batchNo = rename(b.batchNo);
          const notes = rename(b.notes);
          if (notes !== b.notes) data.notes = notes;
          if (Object.keys(data).length) await tx.productBatch.update({ where: { id: b.id }, data });
        }
        for (const r of inwardRows) {
          if (derived(r.batchNo)) await tx.materialInwardRegister.update({ where: { id: r.id }, data: { batchNo: rename(r.batchNo) } });
        }
        for (const old of oldBatchNos) {
          await tx.requestItem.updateMany({ where: { materialBatchNo: old }, data: { materialBatchNo: rename(old) } });
        }
      }
      return { oldNumber: from };
    }, { maxWait: 10000, timeout: 30000 });

    if (oldNumber && newNumber) await rewriteNotifications(oldNumber, newNumber);
    res.json({ ok: true });
  } catch (error) { sendError(res, error, 'PO save'); }
});

// ═══════════════════════════════ MATERIAL INWARD ═══════════════════════════════

router.get('/inward', async (req, res) => {
  try {
    const { skip, take } = paginate(req.query.page, req.query.limit);
    const q = (req.query.q || '').trim();
    const where = {};
    if (q) {
      where.OR = [
        { mirNo: { contains: q, mode: 'insensitive' } },
        { itemDescription: { contains: q, mode: 'insensitive' } },
        { supplierName: { contains: q, mode: 'insensitive' } },
        { batchNo: { contains: q, mode: 'insensitive' } },
        { docNumber: { contains: q, mode: 'insensitive' } },
        { prNumbers: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.materialInwardRegister.findMany({
        where, orderBy: { inwardDate: 'desc' }, skip, take,
        select: {
          id: true, mirNo: true, inwardDate: true, docType: true, docNumber: true, supplierName: true,
          itemDescription: true, qtyReceived: true, uom: true, batchNo: true, status: true,
          prNumbers: true, manualPoNumber: true, purchaseOrderId: true,
        },
      }),
      prisma.materialInwardRegister.count({ where }),
    ]);
    const poIds = [...new Set(rows.map((r) => r.purchaseOrderId).filter(Boolean))];
    const pos = poIds.length
      ? await prisma.purchaseOrder.findMany({ where: { id: { in: poIds } }, select: { id: true, orderNumber: true } })
      : [];
    const poMap = Object.fromEntries(pos.map((p) => [p.id, p.orderNumber]));
    res.json({
      rows: rows.map((r) => ({ ...r, poNumber: poMap[r.purchaseOrderId] || r.manualPoNumber || null })),
      total,
      totalPages: Math.max(1, Math.ceil(total / take)),
    });
  } catch (error) { sendError(res, error, 'inward list'); }
});

router.get('/inward/:id', async (req, res) => {
  try {
    const row = await prisma.materialInwardRegister.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, mirNo: true, inwardDate: true, docType: true, docNumber: true, documentDate: true,
        vehicleDetails: true, supplierName: true, itemDescription: true, uom: true, qtyReceived: true,
        batchNo: true, manufacturingDate: true, dateOfExpiry: true, purpose: true, status: true,
        prNumbers: true, inwardedAt: true,
      },
    });
    if (!row) return res.status(404).json({ error: 'Inward entry not found' });
    res.json(row);
  } catch (error) { sendError(res, error, 'inward read'); }
});

const inwardSchema = z.object({
  mirNo: z.string().trim().min(1, 'MIR number is required'),
  inwardDate: optDate,
  docNumber: optText,
  documentDate: optDate,
  vehicleDetails: optText,
  supplierName: optText,
  qtyReceived: z.number().min(0).nullable().optional(),
  batchNo: optText,
  manufacturingDate: optDate,
  dateOfExpiry: optDate,
  purpose: optText,
});

router.put('/inward/:id', async (req, res) => {
  try {
    const body = inwardSchema.parse(req.body);
    const { oldMir } = await prisma.$transaction(async (tx) => {
      const row = await tx.materialInwardRegister.findUnique({ where: { id: req.params.id } });
      if (!row) throw httpError(404, 'Inward entry not found');

      const qtyMoved = body.qtyReceived !== undefined && body.qtyReceived !== null
        && Math.abs((row.qtyReceived ?? 0) - body.qtyReceived) > EPS;
      if (qtyMoved && row.status === 'INWARDED') {
        throw httpError(400, 'This entry is already in stock - change the quantity from Stock Details instead');
      }

      const newBatch = blankToNull(body.batchNo) ?? null;
      const data = {
        mirNo: body.mirNo,
        inwardDate: body.inwardDate ? new Date(body.inwardDate) : undefined,
        docNumber: blankToNull(body.docNumber),
        documentDate: body.documentDate === undefined ? undefined : toDate(body.documentDate),
        vehicleDetails: blankToNull(body.vehicleDetails),
        supplierName: blankToNull(body.supplierName),
        batchNo: newBatch,
        manufacturingDate: body.manufacturingDate === undefined ? undefined : toDate(body.manufacturingDate),
        dateOfExpiry: body.dateOfExpiry === undefined ? undefined : toDate(body.dateOfExpiry),
        purpose: blankToNull(body.purpose),
      };
      if (qtyMoved) data.qtyReceived = body.qtyReceived;
      await tx.materialInwardRegister.update({ where: { id: row.id }, data });

      // The MIR number is shared by every row of one receipt (and stamped on the PO).
      if (row.mirNo && row.mirNo !== body.mirNo) {
        await tx.materialInwardRegister.updateMany({ where: { mirNo: row.mirNo }, data: { mirNo: body.mirNo } });
        await tx.purchaseOrder.updateMany({ where: { mirNo: row.mirNo }, data: { mirNo: body.mirNo } });
        await tx.productRequest.updateMany({ where: { mirNo: row.mirNo }, data: { mirNo: body.mirNo } });
      }

      // The stock batch this row created carries the same lot details.
      if (row.batchId) {
        const batch = await tx.productBatch.findUnique({ where: { id: row.batchId } });
        if (batch) {
          if (row.batchNo && newBatch && row.batchNo !== newBatch) {
            await cascadeBatchNo(tx, { productId: batch.productId, batchId: batch.id, from: row.batchNo, to: newBatch });
            if (row.purchaseOrderId) {
              await tx.qCInspection.updateMany({ where: { purchaseOrderId: row.purchaseOrderId, batchNo: row.batchNo }, data: { batchNo: newBatch } });
            }
          } else if ((batch.batchNo || '') !== (newBatch || '')) {
            await tx.productBatch.update({ where: { id: batch.id }, data: { batchNo: newBatch } });
          }
          const bData = {};
          if (data.dateOfExpiry !== undefined) bData.dateOfExpiry = data.dateOfExpiry;
          if (data.manufacturingDate !== undefined) bData.dateOfManufacturing = data.manufacturingDate;
          // Direct / cash entries keep the supplier on the batch; PO batches read it from the PO.
          if (!row.purchaseOrderId) bData.supplierName = data.supplierName;
          if (Object.keys(bData).length) await tx.productBatch.update({ where: { id: batch.id }, data: bData });
        }
      }
      return { oldMir: row.mirNo };
    }, { maxWait: 10000, timeout: 30000 });

    if (oldMir && oldMir !== body.mirNo) await rewriteNotifications(oldMir, body.mirNo);
    res.json({ ok: true });
  } catch (error) { sendError(res, error, 'inward save'); }
});

// ══════════════════════════════════════ MIVs ══════════════════════════════════════

router.get('/mivs', async (req, res) => {
  try {
    const { skip, take } = paginate(req.query.page, req.query.limit);
    const q = (req.query.q || '').trim();
    const where = {};
    if (q) {
      where.OR = [
        { requestNumber: { contains: q, mode: 'insensitive' } },
        { issueNo: { contains: q, mode: 'insensitive' } },
        { items: { some: { product: { name: { contains: q, mode: 'insensitive' } } } } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.productRequest.findMany({
        where, orderBy: { createdAt: 'desc' }, skip, take,
        select: {
          id: true, requestNumber: true, issueNo: true, status: true, createdAt: true,
          unit: { select: { name: true } },
          manager: { select: { name: true } },
          purchaseRequest: { select: { requestNumber: true } },
          items: { select: { quantity: true, product: { select: { name: true, unit: true } } } },
        },
      }),
      prisma.productRequest.count({ where }),
    ]);
    res.json({ rows, total, totalPages: Math.max(1, Math.ceil(total / take)) });
  } catch (error) { sendError(res, error, 'MIV list'); }
});

router.get('/mivs/:id', async (req, res) => {
  try {
    const miv = await prisma.productRequest.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, requestNumber: true, issueNo: true, issueDate: true, referenceNo: true, mirNo: true,
        remarks: true, notes: true, status: true, createdAt: true,
        unit: { select: { name: true } },
        manager: { select: { name: true } },
        items: {
          orderBy: { id: 'asc' },
          select: {
            id: true, quantity: true, approvedQty: true, collectedQty: true, purpose: true, materialBatchNo: true,
            product: { select: { name: true, unit: true } },
          },
        },
      },
    });
    if (!miv) return res.status(404).json({ error: 'MIV not found' });
    res.json(miv);
  } catch (error) { sendError(res, error, 'MIV read'); }
});

const mivSchema = z.object({
  requestNumber: z.string().trim().min(1, 'MIV number is required'),
  issueNo: optText,
  issueDate: optDate,
  referenceNo: optText,
  mirNo: optText,
  remarks: optText,
  notes: optText,
  items: z.array(z.object({
    id: z.string().uuid(),
    quantity: z.number().min(0),
    approvedQty: z.number().min(0).nullable().optional(),
    purpose: optText,
    materialBatchNo: optText,
  })).default([]),
});

router.put('/mivs/:id', async (req, res) => {
  try {
    const body = mivSchema.parse(req.body);
    const { oldNumber } = await prisma.$transaction(async (tx) => {
      const miv = await tx.productRequest.findUnique({
        where: { id: req.params.id },
        select: { id: true, requestNumber: true, items: { select: { id: true, collectedQty: true } } },
      });
      if (!miv) throw httpError(404, 'MIV not found');
      const items = new Map(miv.items.map((i) => [i.id, i]));

      await tx.productRequest.update({
        where: { id: miv.id },
        data: {
          requestNumber: body.requestNumber,
          issueNo: blankToNull(body.issueNo),
          issueDate: body.issueDate === undefined ? undefined : toDate(body.issueDate),
          referenceNo: blankToNull(body.referenceNo),
          mirNo: blankToNull(body.mirNo),
          remarks: blankToNull(body.remarks),
          notes: blankToNull(body.notes),
        },
      });
      for (const e of body.items) {
        const it = items.get(e.id);
        if (!it) throw httpError(400, 'A line in the form does not belong to this MIV');
        if (e.approvedQty != null && e.approvedQty + EPS < (it.collectedQty || 0)) {
          throw httpError(400, `Approved qty can't go below what was already issued (${it.collectedQty})`);
        }
        await tx.requestItem.update({
          where: { id: e.id },
          data: {
            quantity: e.quantity,
            approvedQty: e.approvedQty ?? null,
            purpose: blankToNull(e.purpose),
            materialBatchNo: blankToNull(e.materialBatchNo),
          },
        });
      }

      // Issued stock-ledger rows quote the MIV number in their notes.
      const from = miv.requestNumber;
      if (from !== body.requestNumber) {
        const moves = await tx.stockMovement.findMany({
          where: { OR: [{ referenceId: miv.id }, { notes: { contains: from } }] }, select: { id: true, notes: true },
        });
        for (const m of moves) {
          const notes = replaceWhole(m.notes, from, body.requestNumber);
          if (notes !== m.notes) await tx.stockMovement.update({ where: { id: m.id }, data: { notes } });
        }
      }
      return { oldNumber: from };
    }, { maxWait: 10000, timeout: 30000 });

    await rewriteNotifications(oldNumber, body.requestNumber);
    res.json({ ok: true });
  } catch (error) { sendError(res, error, 'MIV save'); }
});

module.exports = router;
