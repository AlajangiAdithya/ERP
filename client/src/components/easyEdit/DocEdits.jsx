// Easy-edit screens for the documents: Purchase Requests, Purchase Orders,
// Material Inward entries and MIVs. Each list shows the same main columns as the
// real page; tapping a row opens a plain form with only the fields people see.
import { useEffect, useState } from 'react';
import api from '../../api/axios';
import Badge from '../ui/Badge';
import { formatDate } from '../../utils/formatters';
import {
  EasyList, EditorShell, Field, Cell, LinesTable, Td, Section, toDateInput, toNum, numOrZero, EASY_API,
} from './kit';

const pretty = (s) => (s ? String(s).replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '-');
const StatusBadge = ({ value }) => <Badge color="gray">{pretty(value)}</Badge>;
const itemsSummary = (names) => {
  const list = names.filter(Boolean);
  if (!list.length) return '-';
  return <span className="text-xs">{list.slice(0, 2).join(', ')}{list.length > 2 ? ` +${list.length - 2} more` : ''}</span>;
};

// ═════════════════════════════ Purchase Requests ═════════════════════════════

// Material code box for a PR line: type a code or name, pick from Master Data.
// Picking a different code moves the line (and its quote / PO / pending inward
// rows) to that material.
function MaterialCodeCell({ value, onChange, onMatch, listId }) {
  const [options, setOptions] = useState([]);
  useEffect(() => {
    const q = (value || '').trim();
    if (!q) { setOptions([]); onMatch(null); return undefined; }
    const t = setTimeout(() => {
      api.get(`${EASY_API}/materials`, { params: { q } })
        .then(({ data }) => {
          const rows = data?.rows ?? [];
          setOptions(rows);
          onMatch(rows.find((r) => r.code === q) || null);
        })
        .catch(() => { setOptions([]); onMatch(null); });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <>
      <Cell value={value} onChange={onChange} list={listId} placeholder="Code" />
      <datalist id={listId}>
        {options.map((o) => <option key={o.id} value={o.code}>{`${o.name} (${o.unit})`}</option>)}
      </datalist>
    </>
  );
}

function PrEditor({ row, onClose, onSaved }) {
  const [h, setH] = useState(null);
  const [items, setItems] = useState([]);

  const onLoaded = (pr) => {
    setH({ requestNumber: pr.requestNumber || '', notes: pr.notes || '' });
    setItems(pr.items.map((i) => ({
      ...i,
      origCode: i.product ? (i.product.materialCode || i.product.sku || '') : '',
      codeE: i.product ? (i.product.materialCode || i.product.sku || '') : '',
      nameE: i.productName || '',
      codeMatch: null,
      requestedQtyE: String(i.requestedQty ?? ''),
      adminApprovedQtyE: i.adminApprovedQty == null ? '' : String(i.adminApprovedQty),
      productUnitE: i.productUnit || '',
      requiredByE: toDateInput(i.requiredByDate),
      purposeE: i.purpose || '',
      specE: i.materialSpecification || '',
      remarksE: i.itemRemarks || '',
    })));
  };
  const setItem = (id, patch) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  return (
    <EditorShell
      title={`Edit PR - ${row.requestNumber}`}
      path="prs" id={row.id}
      onClose={onClose} onSaved={onSaved} onLoaded={onLoaded}
      note="A new PR number is also changed on inward entries and stock records that mention it. Material Code: pick another code to move this line - with its quotation, PO line and any entry still waiting to be inwarded - onto that material, so it comes IN under that code. Material Name: renames the material itself everywhere (every PR, PO, inward entry and stock)."
      validate={() => {
        if (!h.requestNumber.trim()) return 'PR number is required';
        if (items.some((i) => !i.productUnitE.trim())) return 'UOM is required on every line';
        if (items.some((i) => !i.nameE.trim())) return 'Material name is required on every line';
        const bad = items.find((i) => i.codeE.trim() && i.codeE.trim() !== i.origCode && !i.codeMatch);
        if (bad) return `No material with code "${bad.codeE.trim()}" - pick one from the list`;
        return '';
      }}
      buildPayload={() => ({
        requestNumber: h.requestNumber.trim(),
        notes: h.notes.trim() || null,
        items: items.map((i) => ({
          id: i.id,
          materialCode: i.codeE.trim() || null,
          productName: i.nameE.trim(),
          requestedQty: numOrZero(i.requestedQtyE),
          adminApprovedQty: toNum(i.adminApprovedQtyE),
          productUnit: i.productUnitE.trim(),
          requiredByDate: i.requiredByE || null,
          purpose: i.purposeE.trim() || null,
          materialSpecification: i.specE.trim() || null,
          itemRemarks: i.remarksE.trim() || null,
        })),
      })}
    >
      {(pr) => h && (
        <>
          <Section title="PR details">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="PR Number *" value={h.requestNumber} onChange={(v) => setH((x) => ({ ...x, requestNumber: v }))} />
              <div className="text-sm text-gray-600 sm:pt-6">
                {pr.unit?.name || 'No unit'} · raised by {pr.manager?.name || '-'} · {formatDate(pr.createdAt)}
              </div>
              <Field label="Notes" value={h.notes} onChange={(v) => setH((x) => ({ ...x, notes: v }))} multiline className="sm:col-span-2" />
            </div>
          </Section>
          <Section title="Materials">
            <LinesTable headers={['Material Code', 'Material Name', 'Requested', 'Approved', 'UOM', 'Required by', 'Purpose', 'Specification', 'Remarks']}>
              {items.map((i) => {
                const switching = i.codeE.trim() !== i.origCode && i.codeE.trim() !== '';
                return (
                <tr key={i.id}>
                  <Td className="min-w-[110px]">
                    <MaterialCodeCell
                      listId={`pr-code-${i.id}`}
                      value={i.codeE}
                      onChange={(v) => setItem(i.id, { codeE: v })}
                      onMatch={(m) => setItem(i.id, { codeMatch: m })}
                    />
                    {i.product && !i.product.isActive && !switching && (
                      <span className="block text-[10px] text-amber-700 mt-0.5">Deleted from Master Data</span>
                    )}
                  </Td>
                  <Td className="min-w-[200px]">
                    {switching ? (
                      <span className={`block text-xs pt-1.5 ${i.codeMatch ? 'text-green-800' : 'text-brand-red'}`}>
                        {i.codeMatch ? `→ ${i.codeMatch.name} (${i.codeMatch.unit})` : 'Code not found'}
                      </span>
                    ) : (
                      <Cell value={i.nameE} onChange={(v) => setItem(i.id, { nameE: v })} />
                    )}
                  </Td>
                  <Td><Cell type="number" value={i.requestedQtyE} onChange={(v) => setItem(i.id, { requestedQtyE: v })} /></Td>
                  <Td><Cell type="number" value={i.adminApprovedQtyE} onChange={(v) => setItem(i.id, { adminApprovedQtyE: v })} placeholder="-" /></Td>
                  <Td><Cell value={i.productUnitE} onChange={(v) => setItem(i.id, { productUnitE: v })} /></Td>
                  <Td><Cell type="date" value={i.requiredByE} onChange={(v) => setItem(i.id, { requiredByE: v })} /></Td>
                  <Td><Cell value={i.purposeE} onChange={(v) => setItem(i.id, { purposeE: v })} /></Td>
                  <Td><Cell value={i.specE} onChange={(v) => setItem(i.id, { specE: v })} /></Td>
                  <Td><Cell value={i.remarksE} onChange={(v) => setItem(i.id, { remarksE: v })} /></Td>
                </tr>
                );
              })}
            </LinesTable>
          </Section>
        </>
      )}
    </EditorShell>
  );
}

export function PrEdit() {
  return (
    <EasyList
      path="prs"
      searchPlaceholder="Search PR number or material…"
      intro="Same list as Purchase Requests. Tap any PR to correct it."
      columns={[
        { key: 'requestNumber', label: 'PR No.', render: (v) => <span className="font-medium text-gray-900">{v}</span> },
        { key: 'createdAt', label: 'Date', render: (v) => formatDate(v) },
        { key: 'unit', label: 'Unit', render: (v) => v?.name || '-' },
        { key: 'manager', label: 'Raised by', render: (v) => v?.name || '-' },
        { key: 'items', label: 'Materials', render: (v) => itemsSummary((v || []).map((i) => i.productName)) },
        { key: 'status', label: 'Status', render: (v) => <StatusBadge value={v} /> },
      ]}
      renderEditor={(row, close, done) => <PrEditor row={row} onClose={close} onSaved={done} />}
    />
  );
}

// ═════════════════════════════ Purchase Orders ═════════════════════════════

function PoEditor({ row, onClose, onSaved }) {
  const [h, setH] = useState(null);
  const [items, setItems] = useState([]);

  const onLoaded = (po) => {
    setH({ orderNumber: po.orderNumber || '', customName: po.customName || '', supplierName: po.supplierName || '' });
    setItems(po.items.map((i) => ({ ...i, qtyE: String(i.quantity), priceE: String(i.unitPrice) })));
  };
  const setItem = (id, patch) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const total = items.reduce((a, i) => a + numOrZero(i.qtyE) * numOrZero(i.priceE), 0);

  return (
    <EditorShell
      title={`Edit PO - ${row.orderNumber || row.customName}`}
      path="pos" id={row.id}
      onClose={onClose} onSaved={onSaved} onLoaded={onLoaded}
      note="A new PO number is also changed on its batch numbers, QC lots, MIVs and inward entries. A new supplier name is also changed on its inward entries."
      validate={() => {
        if (!h.customName.trim()) return 'Order name is required';
        if (!h.supplierName.trim()) return 'Supplier is required';
        const low = items.find((i) => numOrZero(i.qtyE) < (i.receivedQty || 0));
        return low ? `${low.productName}: ordered qty can't be less than already arrived (${low.receivedQty})` : '';
      }}
      buildPayload={() => ({
        orderNumber: h.orderNumber.trim() || null,
        customName: h.customName.trim(),
        supplierName: h.supplierName.trim(),
        items: items.map((i) => ({ id: i.id, quantity: numOrZero(i.qtyE), unitPrice: numOrZero(i.priceE) })),
      })}
    >
      {(po) => h && (
        <>
          <Section title="PO details">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="PO Number" value={h.orderNumber} onChange={(v) => setH((x) => ({ ...x, orderNumber: v }))} placeholder="RAPS/PO/26-27/…" />
              <Field label="Order Name *" value={h.customName} onChange={(v) => setH((x) => ({ ...x, customName: v }))} />
              <Field label="Supplier *" value={h.supplierName} onChange={(v) => setH((x) => ({ ...x, supplierName: v }))} />
              <div className="text-sm text-gray-600 sm:pt-6">PR {po.purchaseRequest?.requestNumber || '-'} · {formatDate(po.createdAt)}</div>
            </div>
          </Section>
          <Section title="Items">
            <LinesTable headers={['Material', 'Ordered', 'Unit Price', 'Total', 'Arrived']}>
              {items.map((i) => (
                <tr key={i.id}>
                  <Td className="font-medium text-gray-800 min-w-[160px]">{i.productName} <span className="text-xs text-gray-400">({i.productUnit})</span></Td>
                  <Td>
                    <Cell type="number" value={i.qtyE} disabled={i._count?.allocations > 1} onChange={(v) => setItem(i.id, { qtyE: v })} />
                    {i._count?.allocations > 1 && <span className="text-[10px] text-gray-500">Shared by several PRs</span>}
                  </Td>
                  <Td><Cell type="number" value={i.priceE} onChange={(v) => setItem(i.id, { priceE: v })} /></Td>
                  <Td className="text-right whitespace-nowrap">{(numOrZero(i.qtyE) * numOrZero(i.priceE)).toFixed(2)}</Td>
                  <Td className="text-right text-gray-500">{i.receivedQty}</Td>
                </tr>
              ))}
            </LinesTable>
            <p className="text-right text-sm font-semibold text-navy-800">PO Total: {total.toFixed(2)}</p>
          </Section>
        </>
      )}
    </EditorShell>
  );
}

export function PoEdit() {
  return (
    <EasyList
      path="pos"
      searchPlaceholder="Search PO number, supplier or material…"
      intro="Same list as Purchase Orders. Tap any PO to correct it."
      columns={[
        { key: 'orderNumber', label: 'PO No.', render: (v) => <span className="font-medium text-gray-900">{v || '000'}</span> },
        { key: 'customName', label: 'Order' },
        { key: 'supplierName', label: 'Supplier' },
        { key: 'items', label: 'Materials', render: (v) => itemsSummary((v || []).map((i) => i.productName)) },
        { key: 'totalAmount', label: 'Total', render: (v) => Number(v || 0).toFixed(2) },
        { key: 'createdAt', label: 'Date', render: (v) => formatDate(v) },
        { key: 'status', label: 'Status', render: (v) => <StatusBadge value={v} /> },
      ]}
      renderEditor={(row, close, done) => <PoEditor row={row} onClose={close} onSaved={done} />}
    />
  );
}

// ═════════════════════════════ Material Inward ═════════════════════════════

function InwardEditor({ row, onClose, onSaved }) {
  const [f, setF] = useState(null);
  const [inStock, setInStock] = useState(false);

  const onLoaded = (r) => {
    setInStock(r.status === 'INWARDED');
    setF({
      mirNo: r.mirNo || '', inwardDate: toDateInput(r.inwardDate), docNumber: r.docNumber || '',
      documentDate: toDateInput(r.documentDate), vehicleDetails: r.vehicleDetails || '',
      supplierName: r.supplierName || '', qtyReceived: r.qtyReceived == null ? '' : String(r.qtyReceived),
      batchNo: r.batchNo || '', manufacturingDate: toDateInput(r.manufacturingDate),
      dateOfExpiry: toDateInput(r.dateOfExpiry), purpose: r.purpose || '',
    });
  };
  const set = (k) => (v) => setF((x) => ({ ...x, [k]: v }));

  return (
    <EditorShell
      title={`Edit inward - ${row.mirNo}`}
      path="inward" id={row.id}
      onClose={onClose} onSaved={onSaved} onLoaded={onLoaded}
      note="A new MIR number is changed on every line of this receipt. A new batch number or expiry date is also changed on the stock batch, stock records and MIVs."
      validate={() => (!f.mirNo.trim() ? 'MIR number is required' : '')}
      buildPayload={() => ({
        mirNo: f.mirNo.trim(),
        inwardDate: f.inwardDate || undefined,
        docNumber: f.docNumber.trim() || null,
        documentDate: f.documentDate || null,
        vehicleDetails: f.vehicleDetails.trim() || null,
        supplierName: f.supplierName.trim() || null,
        qtyReceived: toNum(f.qtyReceived),
        batchNo: f.batchNo.trim() || null,
        manufacturingDate: f.manufacturingDate || null,
        dateOfExpiry: f.dateOfExpiry || null,
        purpose: f.purpose.trim() || null,
      })}
    >
      {(r) => f && (
        <Section title={r.itemDescription || 'Inward entry'} hint={`PR ${r.prNumbers || '-'} · ${pretty(r.status)}`}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="MIR No. *" value={f.mirNo} onChange={set('mirNo')} />
            <Field label="Inward Date" type="date" value={f.inwardDate} onChange={set('inwardDate')} />
            <Field label={`${pretty(r.docType)} No.`} value={f.docNumber} onChange={set('docNumber')} />
            <Field label="Document Date" type="date" value={f.documentDate} onChange={set('documentDate')} />
            <Field label="Supplier" value={f.supplierName} onChange={set('supplierName')} />
            <Field label="Vehicle Details" value={f.vehicleDetails} onChange={set('vehicleDetails')} />
            <Field
              label={`Qty Received (${r.uom || ''})`} type="number" value={f.qtyReceived} onChange={set('qtyReceived')}
              disabled={inStock} hint={inStock ? 'Already in stock - change the quantity under Stock Details' : undefined}
            />
            <Field label="Batch No." value={f.batchNo} onChange={set('batchNo')} />
            <Field label="Manufacturing Date" type="date" value={f.manufacturingDate} onChange={set('manufacturingDate')} />
            <Field label="Expiry Date" type="date" value={f.dateOfExpiry} onChange={set('dateOfExpiry')} />
            <Field label="Purpose" value={f.purpose} onChange={set('purpose')} multiline className="sm:col-span-2" />
          </div>
        </Section>
      )}
    </EditorShell>
  );
}

export function InwardEdit() {
  return (
    <EasyList
      path="inward"
      searchPlaceholder="Search MIR no., material, supplier, batch, invoice…"
      intro="Same list as the Inward Material Register. Tap any entry to correct it."
      columns={[
        { key: 'mirNo', label: 'MIR No.', render: (v) => <span className="font-medium text-gray-900">{v}</span> },
        { key: 'inwardDate', label: 'Date', render: (v) => formatDate(v) },
        { key: 'itemDescription', label: 'Material' },
        { key: 'qtyReceived', label: 'Qty', render: (v, r) => (v == null ? '-' : `${v} ${r.uom || ''}`) },
        { key: 'supplierName', label: 'Supplier', render: (v) => v || '-' },
        { key: 'poNumber', label: 'PO No.', render: (v) => v || '-' },
        { key: 'batchNo', label: 'Batch', render: (v) => v || '-' },
        { key: 'status', label: 'Status', render: (v) => <StatusBadge value={v} /> },
      ]}
      renderEditor={(row, close, done) => <InwardEditor row={row} onClose={close} onSaved={done} />}
    />
  );
}

// ═════════════════════════════════ MIVs ═════════════════════════════════

function MivEditor({ row, onClose, onSaved }) {
  const [h, setH] = useState(null);
  const [items, setItems] = useState([]);

  const onLoaded = (m) => {
    setH({
      requestNumber: m.requestNumber || '', issueNo: m.issueNo || '', issueDate: toDateInput(m.issueDate),
      referenceNo: m.referenceNo || '', mirNo: m.mirNo || '', remarks: m.remarks || '', notes: m.notes || '',
    });
    setItems(m.items.map((i) => ({
      ...i,
      qtyE: String(i.quantity),
      approvedE: i.approvedQty == null ? '' : String(i.approvedQty),
      purposeE: i.purpose || '',
      batchE: i.materialBatchNo || '',
    })));
  };
  const set = (k) => (v) => setH((x) => ({ ...x, [k]: v }));
  const setItem = (id, patch) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  return (
    <EditorShell
      title={`Edit MIV - ${row.requestNumber}`}
      path="mivs" id={row.id}
      onClose={onClose} onSaved={onSaved} onLoaded={onLoaded}
      note="Stock already issued is not changed here - correct stock under Stock Details. A new MIV number is also changed on the stock records that mention it."
      validate={() => {
        if (!h.requestNumber.trim()) return 'MIV number is required';
        const low = items.find((i) => i.approvedE !== '' && numOrZero(i.approvedE) < (i.collectedQty || 0));
        return low ? `${low.product?.name}: approved qty can't be less than already issued (${low.collectedQty})` : '';
      }}
      buildPayload={() => ({
        requestNumber: h.requestNumber.trim(),
        issueNo: h.issueNo.trim() || null,
        issueDate: h.issueDate || null,
        referenceNo: h.referenceNo.trim() || null,
        mirNo: h.mirNo.trim() || null,
        remarks: h.remarks.trim() || null,
        notes: h.notes.trim() || null,
        items: items.map((i) => ({
          id: i.id, quantity: numOrZero(i.qtyE), approvedQty: toNum(i.approvedE),
          purpose: i.purposeE.trim() || null, materialBatchNo: i.batchE.trim() || null,
        })),
      })}
    >
      {(m) => h && (
        <>
          <Section title="MIV details" hint={`${m.unit?.name || 'No unit'} · ${m.manager?.name || '-'} · ${formatDate(m.createdAt)} · ${pretty(m.status)}`}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="MIV No. *" value={h.requestNumber} onChange={set('requestNumber')} />
              <Field label="Issue No." value={h.issueNo} onChange={set('issueNo')} />
              <Field label="Issue Date" type="date" value={h.issueDate} onChange={set('issueDate')} />
              <Field label="Reference No." value={h.referenceNo} onChange={set('referenceNo')} />
              <Field label="MIR No." value={h.mirNo} onChange={set('mirNo')} />
              <Field label="Remarks" value={h.remarks} onChange={set('remarks')} />
              <Field label="Notes" value={h.notes} onChange={set('notes')} multiline className="sm:col-span-2" />
            </div>
          </Section>
          <Section title="Materials">
            <LinesTable headers={['Material', 'Requested', 'Approved', 'Issued', 'Purpose', 'Batch No.']}>
              {items.map((i) => (
                <tr key={i.id}>
                  <Td className="font-medium text-gray-800 min-w-[160px]">{i.product?.name} <span className="text-xs text-gray-400">({i.product?.unit})</span></Td>
                  <Td><Cell type="number" value={i.qtyE} onChange={(v) => setItem(i.id, { qtyE: v })} /></Td>
                  <Td><Cell type="number" value={i.approvedE} onChange={(v) => setItem(i.id, { approvedE: v })} placeholder="-" /></Td>
                  <Td className="text-right text-gray-500">{i.collectedQty}</Td>
                  <Td><Cell value={i.purposeE} onChange={(v) => setItem(i.id, { purposeE: v })} /></Td>
                  <Td><Cell value={i.batchE} onChange={(v) => setItem(i.id, { batchE: v })} /></Td>
                </tr>
              ))}
            </LinesTable>
          </Section>
        </>
      )}
    </EditorShell>
  );
}

export function MivEdit() {
  return (
    <EasyList
      path="mivs"
      searchPlaceholder="Search MIV number, issue no. or material…"
      intro="Same list as the MIV requests. Tap any MIV to correct it."
      columns={[
        { key: 'requestNumber', label: 'MIV No.', render: (v) => <span className="font-medium text-gray-900">{v}</span> },
        { key: 'createdAt', label: 'Date', render: (v) => formatDate(v) },
        { key: 'unit', label: 'Unit', render: (v) => v?.name || '-' },
        { key: 'manager', label: 'Requested by', render: (v) => v?.name || '-' },
        { key: 'items', label: 'Materials', render: (v) => itemsSummary((v || []).map((i) => i.product?.name)) },
        { key: 'purchaseRequest', label: 'Against PR', render: (v) => v?.requestNumber || '-' },
        { key: 'status', label: 'Status', render: (v) => <StatusBadge value={v} /> },
      ]}
      renderEditor={(row, close, done) => <MivEditor row={row} onClose={close} onSaved={done} />}
    />
  );
}
