import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import Badge from '../ui/Badge';
import { Select } from '../ui/Input';
import { formatDate } from '../../utils/formatters';
import { UOM_OPTIONS } from '../../utils/units';
import useMaterialCategories from '../../hooks/useMaterialCategories';
import { withStoredType } from '../../utils/materialTypes';
import {
  EasyList, EditorShell, Field, Cell, LinesTable, Td, Section, toDateInput, numOrZero,
} from './kit';

const EPS = 0.0001;
const r4 = (n) => Math.round(n * 10000) / 10000;

const columns = [
  { key: 'materialCode', label: 'Material Code' },
  { key: 'name', label: 'Name', render: (v) => <span className="font-medium text-gray-900">{v}</span> },
  { key: 'category', label: 'Category' },
  { key: 'currentStock', label: 'Total Stock', render: (v, r) => `${v} ${r.unit}` },
  {
    key: 'unitStocks', label: 'Owned by',
    render: (_v, r) => {
      const owners = [
        ...(r.unitStocks || []).map((u) => `${u.unit?.name || u.unit?.code}: ${u.quantity}`),
        ...(r.deptStocks || []).map((d) => `${d.dept}: ${d.quantity}`),
      ];
      return owners.length ? <span className="text-xs">{owners.join(', ')}</span> : <span className="text-xs text-gray-400">Pool</span>;
    },
  },
  { key: 'minStockLevel', label: 'Min Level', render: (v, r) => (v > 0 ? `${v} ${r.unit}` : '-') },
  { key: 'shelfLife', label: 'Shelf Life', render: (v) => v || '-' },
  { key: 'storageTemp', label: 'Room Temp', render: (v) => v || '-' },
];

function StockEditor({ row, onClose, onSaved }) {
  const { labels: materialTypes } = useMaterialCategories();
  const [d, setD] = useState(null);
  const [batches, setBatches] = useState([]);
  const [unbatched, setUnbatched] = useState('0');
  const [unitRows, setUnitRows] = useState([]);
  const [deptRows, setDeptRows] = useState([]);
  const [meta, setMeta] = useState({ units: [], depts: [], currentStock: 0, unbatched: 0 });

  const onLoaded = (p) => {
    setD({
      materialCode: p.materialCode || '', name: p.name || '', category: p.category || '', unit: p.unit || 'pcs',
      description: p.description || '', minStockLevel: String(p.minStockLevel ?? 0),
      shelfLife: p.shelfLife || '', storageTemp: p.storageTemp || '',
    });
    setBatches(p.batches.map((b) => ({
      ...b, batchNoE: b.batchNo || '', quantityE: String(b.quantity), remainingE: String(b.remaining),
      expiryE: toDateInput(b.dateOfExpiry),
    })));
    setUnbatched(String(Math.max(0, p.unbatched)));
    setUnitRows(p.unitStocks.map((u) => ({ unitId: u.unitId, quantity: String(u.quantity), existing: true })));
    setDeptRows(p.deptStocks.map((x) => ({ dept: x.dept, quantity: String(x.quantity), existing: true })));
    setMeta({ units: p.units, depts: p.depts, currentStock: p.currentStock, unbatched: p.unbatched });
  };

  const set = (k) => (v) => setD((x) => ({ ...x, [k]: v }));
  const setBatch = (id, patch) => setBatches((bs) => bs.map((b) => (b.id === id ? { ...b, ...patch } : b)));

  const totals = useMemo(() => {
    const total = r4(batches.reduce((a, b) => a + numOrZero(b.remainingE), 0) + numOrZero(unbatched));
    const reserved = r4([...unitRows, ...deptRows].reduce((a, x) => a + numOrZero(x.quantity), 0));
    return { total, reserved, pool: r4(total - reserved) };
  }, [batches, unbatched, unitRows, deptRows]);

  const freeUnits = meta.units.filter((u) => !unitRows.some((r) => r.unitId === u.id));
  const freeDepts = meta.depts.filter((x) => !deptRows.some((r) => r.dept === x));

  const validate = () => {
    if (!d.materialCode.trim()) return 'Material code is required';
    if (!d.name.trim()) return 'Name is required';
    for (const b of batches) {
      if (numOrZero(b.remainingE) - numOrZero(b.quantityE) > EPS) {
        return `Batch ${b.batchNo || '(no number)'}: "In stock" can't be more than "Received"`;
      }
    }
    if (unitRows.some((u) => !u.unitId)) return 'Pick a unit on every unit row';
    if (deptRows.some((x) => !x.dept)) return 'Pick a department on every department row';
    if (totals.pool < -EPS) return `Reserved (${totals.reserved}) is more than total stock (${totals.total})`;
    return '';
  };

  const buildPayload = () => ({
    details: {
      materialCode: d.materialCode.trim(), name: d.name.trim(), category: d.category || null, unit: d.unit,
      description: d.description.trim() || null, minStockLevel: numOrZero(d.minStockLevel),
      shelfLife: d.shelfLife.trim() || null, storageTemp: d.storageTemp.trim() || null,
    },
    batches: batches.map((b) => ({
      id: b.id, batchNo: b.batchNoE.trim() || null, quantity: numOrZero(b.quantityE),
      remaining: numOrZero(b.remainingE), dateOfExpiry: b.expiryE || null,
    })),
    unbatched: numOrZero(unbatched),
    unitStocks: unitRows.map((u) => ({ unitId: u.unitId, quantity: numOrZero(u.quantity) })),
    deptStocks: deptRows.map((x) => ({ dept: x.dept, quantity: numOrZero(x.quantity) })),
  });

  return (
    <EditorShell
      title={`Edit material - ${row.name}`}
      path="stock" id={row.id}
      onClose={onClose} onSaved={onSaved} onLoaded={onLoaded}
      validate={validate} buildPayload={buildPayload}
      note="A new name, UOM or category is also changed on every PR, PO and inward entry of this material. Batches, unit stock and the total are saved together so they always add up."
    >
      {() => d && (
        <>
          <Section title="Material details">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Material Code *" value={d.materialCode} onChange={set('materialCode')} />
              <Field label="Name *" value={d.name} onChange={set('name')} />
              <Select label="Category" value={d.category} onChange={(e) => set('category')(e.target.value)}>
                <option value="">-</option>
                {withStoredType(materialTypes, d.category).map((t) => <option key={t} value={t}>{t}</option>)}
              </Select>
              <Select label="Unit (UOM)" value={d.unit} onChange={(e) => set('unit')(e.target.value)}>
                {[...new Set([d.unit, ...UOM_OPTIONS])].map((u) => <option key={u} value={u}>{u}</option>)}
              </Select>
              <Field label="Min Stock Level" type="number" value={d.minStockLevel} onChange={set('minStockLevel')} />
              <Field label="Shelf Life" value={d.shelfLife} onChange={set('shelfLife')} />
              <Field label="Room / Storage Temp" value={d.storageTemp} onChange={set('storageTemp')} />
              <Field label="Specification / Description" value={d.description} onChange={set('description')} multiline className="sm:col-span-2" />
            </div>
          </Section>

          <Section title="Stock by batch" hint="Oldest batch is issued first. Change the numbers that are wrong.">
            {batches.length === 0 ? (
              <p className="text-xs text-gray-400 italic">No batches for this material.</p>
            ) : (
              <LinesTable headers={['Batch No.', 'Received on', 'Received', 'In stock', 'Expiry']}>
                {batches.map((b) => (
                  <tr key={b.id}>
                    <Td>
                      <Cell value={b.batchNoE} onChange={(v) => setBatch(b.id, { batchNoE: v })} placeholder="(no number)" />
                      {b.isFim && <Badge color="blue" className="mt-1">FIM - qty locked</Badge>}
                    </Td>
                    <Td className="text-xs text-gray-500 whitespace-nowrap">{formatDate(b.receivedDate)}</Td>
                    <Td><Cell type="number" value={b.quantityE} disabled={b.isFim} onChange={(v) => setBatch(b.id, { quantityE: v })} /></Td>
                    <Td><Cell type="number" value={b.remainingE} disabled={b.isFim} onChange={(v) => setBatch(b.id, { remainingE: v })} /></Td>
                    <Td><Cell type="date" value={b.expiryE} onChange={(v) => setBatch(b.id, { expiryE: v })} /></Td>
                  </tr>
                ))}
              </LinesTable>
            )}
            <div className="flex items-end gap-3 max-w-xs">
              <Field label="Stock without a batch" type="number" value={unbatched} onChange={setUnbatched} hint="Old opening stock that never got a batch" />
            </div>
          </Section>

          <Section title="Stock held for units / departments" hint="Whatever is not held for someone is the shared pool.">
            <div className="space-y-2">
              {unitRows.map((u, i) => (
                <div key={`u${i}`} className="flex items-center gap-2">
                  <Select
                    className="flex-1" value={u.unitId} disabled={u.existing}
                    onChange={(e) => setUnitRows((rs) => rs.map((r, j) => (j === i ? { ...r, unitId: e.target.value } : r)))}
                  >
                    <option value="">Pick unit…</option>
                    {meta.units.filter((x) => x.id === u.unitId || freeUnits.includes(x)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </Select>
                  <div className="w-28"><Cell type="number" value={u.quantity} onChange={(v) => setUnitRows((rs) => rs.map((r, j) => (j === i ? { ...r, quantity: v } : r)))} /></div>
                  <button type="button" title="Remove" className="text-gray-400 hover:text-brand-red" onClick={() => setUnitRows((rs) => rs.filter((_, j) => j !== i))}><Trash2 size={15} /></button>
                </div>
              ))}
              {deptRows.map((x, i) => (
                <div key={`d${i}`} className="flex items-center gap-2">
                  <Select
                    className="flex-1" value={x.dept} disabled={x.existing}
                    onChange={(e) => setDeptRows((rs) => rs.map((r, j) => (j === i ? { ...r, dept: e.target.value } : r)))}
                  >
                    <option value="">Pick department…</option>
                    {meta.depts.filter((n) => n === x.dept || freeDepts.includes(n)).map((n) => <option key={n} value={n}>{n}</option>)}
                  </Select>
                  <div className="w-28"><Cell type="number" value={x.quantity} onChange={(v) => setDeptRows((rs) => rs.map((r, j) => (j === i ? { ...r, quantity: v } : r)))} /></div>
                  <button type="button" title="Remove" className="text-gray-400 hover:text-brand-red" onClick={() => setDeptRows((rs) => rs.filter((_, j) => j !== i))}><Trash2 size={15} /></button>
                </div>
              ))}
              <div className="flex gap-4">
                {freeUnits.length > 0 && (
                  <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-navy-700" onClick={() => setUnitRows((rs) => [...rs, { unitId: '', quantity: '0' }])}>
                    <Plus size={13} /> Add unit
                  </button>
                )}
                {freeDepts.length > 0 && (
                  <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-navy-700" onClick={() => setDeptRows((rs) => [...rs, { dept: '', quantity: '0' }])}>
                    <Plus size={13} /> Add department
                  </button>
                )}
              </div>
            </div>
          </Section>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-lg bg-navy-50/60 p-3 text-center">
            <div><p className="text-[11px] text-gray-500">Total before</p><p className="text-sm font-semibold">{meta.currentStock} {d.unit}</p></div>
            <div><p className="text-[11px] text-gray-500">Total after</p><p className="text-sm font-bold text-navy-800">{totals.total} {d.unit}</p></div>
            <div><p className="text-[11px] text-gray-500">Held for units/depts</p><p className="text-sm font-semibold">{totals.reserved} {d.unit}</p></div>
            <div><p className="text-[11px] text-gray-500">Shared pool</p><p className={`text-sm font-semibold ${totals.pool < -EPS ? 'text-brand-red' : ''}`}>{totals.pool} {d.unit}</p></div>
          </div>
        </>
      )}
    </EditorShell>
  );
}

export default function StockEdit() {
  return (
    <EasyList
      path="stock"
      columns={columns}
      searchPlaceholder="Search material name, code or category…"
      intro="Same list as Stock Details. Tap any material to correct it."
      renderEditor={(row, close, done) => <StockEditor row={row} onClose={close} onSaved={done} />}
    />
  );
}
