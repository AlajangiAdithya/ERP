// "Merge PRs" workspace on Quotation Management (Purchase).
//
// 1. Pick the PRs to merge - searchable by PR no., unit, requester or material.
// 2. The board lines their open materials up side by side, grouped by material:
//      • in 2+ of the picked PRs  → can be pooled into ONE quotation (and so one
//        union PO after Admin approves it). Each PR's share stays recorded, so
//        on inward the qty still splits back to the right unit.
//      • in only one picked PR    → quoted on its own, from that PR.
//    e.g. PR-1 {a, b, c} + PR-2 {a, c, d}: a and c pool, b and d stay separate.
// 3. Tick which pooled materials / PR lines to include and create the pooled
//    quotation (supplier + price are entered in the union form that opens).
// Below it, a searchable history of every merged quotation and the PO it became.
import { useEffect, useMemo, useState } from 'react';
import { GitMerge, Search, Layers, Plus, History, X, CheckSquare, Square } from 'lucide-react';
import api from '../../api/axios';
import Card from '../ui/Card';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import { formatDate } from '../../utils/formatters';
import { materialKeyOf, isPoolableLine, qtyOf } from '../../utils/prPooling';

const fmtQty = (n) => String(Math.round((Number(n) || 0) * 1000) / 1000);
const formatCurrency = (amt) => `₹${Number(amt || 0).toLocaleString('en-IN')}`;

const STAGE_META = {
  DRAFT: { color: 'amber', label: 'Draft - not sent' },
  REVOKED_DRAFT: { color: 'amber', label: 'Revoked - back to draft' },
  WITH_ADMIN: { color: 'blue', label: 'With Admin' },
  ON_HOLD: { color: 'red', label: 'On hold' },
  APPROVED: { color: 'green', label: 'Approved' },
  PO_CREATED: { color: 'green', label: 'PO created' },
  SUPERSEDED: { color: 'gray', label: 'Replaced' },
};

export default function MergePrsWorkspace({ prs = [], onCreatePooled, onAddQuote, reloadKey }) {
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState(() => new Set());
  // PR-item ids the user un-ticked on the board (everything else is included).
  const [excluded, setExcluded] = useState(() => new Set());

  // PRs that still have something to quote, with only those lines.
  const openPrs = useMemo(() => prs
    .map((pr) => ({ ...pr, openItems: (pr.items || []).filter(isPoolableLine) }))
    .filter((pr) => pr.openItems.length > 0), [prs]);

  // Drop picks that are no longer open (quoted away, cancelled) after a reload.
  useEffect(() => {
    setPicked((prev) => new Set([...prev].filter((id) => openPrs.some((p) => p.id === id))));
  }, [openPrs]);

  const visiblePrs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return openPrs;
    return openPrs.filter((pr) => [
      pr.requestNumber, pr.unit?.code, pr.unit?.name, pr.manager?.name,
      ...pr.openItems.map((i) => i.productName),
      ...pr.openItems.map((i) => i.product?.materialCode),
    ].some((v) => (v || '').toLowerCase().includes(q)));
  }, [openPrs, search]);

  // Which PRs share a material with the picked ones - flagged in the list so
  // the obvious merge partners stand out.
  const pickedPrs = useMemo(() => openPrs.filter((p) => picked.has(p.id)), [openPrs, picked]);
  const pickedKeys = useMemo(() => new Set(pickedPrs.flatMap((p) => p.openItems.map(materialKeyOf))), [pickedPrs]);

  const toggle = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // Material board for the picked PRs.
  const groups = useMemo(() => {
    const map = new Map();
    for (const pr of pickedPrs) {
      for (const it of pr.openItems) {
        const key = materialKeyOf(it);
        if (!map.has(key)) {
          map.set(key, {
            key,
            name: it.productName,
            code: it.product?.materialCode || it.product?.sku || '',
            unit: it.productUnit || 'pcs',
            lines: [],
          });
        }
        map.get(key).lines.push({ pr, item: it });
      }
    }
    const list = [...map.values()].map((g) => ({ ...g, prCount: new Set(g.lines.map((l) => l.pr.id)).size }));
    return {
      common: list.filter((g) => g.prCount >= 2).sort((a, b) => b.prCount - a.prCount || a.name.localeCompare(b.name)),
      single: list.filter((g) => g.prCount < 2).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }, [pickedPrs]);

  const isIn = (itemId) => !excluded.has(itemId);
  const toggleLine = (itemId) => setExcluded((prev) => {
    const next = new Set(prev);
    if (next.has(itemId)) next.delete(itemId); else next.add(itemId);
    return next;
  });
  const toggleGroup = (g) => {
    const ids = g.lines.map((l) => l.item.id);
    const allIn = ids.every(isIn);
    setExcluded((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (allIn ? next.add(id) : next.delete(id)));
      return next;
    });
  };

  // A pooled material only counts when 2+ different PRs are still ticked on it.
  const readyGroups = groups.common.filter((g) => new Set(g.lines.filter((l) => isIn(l.item.id)).map((l) => l.pr.id)).size >= 2);

  const createPooled = () => {
    const keep = new Set(readyGroups.flatMap((g) => g.lines.filter((l) => isIn(l.item.id)).map((l) => l.item.id)));
    const prsForUnion = pickedPrs
      .map((pr) => ({ ...pr, items: pr.openItems.filter((i) => keep.has(i.id)) }))
      .filter((pr) => pr.items.length > 0);
    onCreatePooled(prsForUnion);
  };

  const clearAll = () => { setPicked(new Set()); setExcluded(new Set()); };

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3 mb-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-800 flex items-center gap-2">
              <GitMerge size={18} className="text-purple-600" /> Merge PRs - pool common materials into one quotation / PO
            </h2>
            <p className="text-xs text-gray-500 mt-0.5 max-w-3xl">
              Tick the PRs to merge. Materials found in two or more of them can be quoted together as one quotation, which becomes one PO once Admin approves it - each PR&apos;s quantity stays on record, so inward still splits it back to the right unit. Materials only one PR asks for are quoted on their own from that PR.
            </p>
          </div>
          {picked.size > 0 && (
            <Button size="sm" variant="secondary" onClick={clearAll}><X size={14} className="mr-1" /> Clear selection</Button>
          )}
        </div>

        {/* Step 1 - pick PRs */}
        <div className="relative mb-2">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search PR no., unit, requester or material…"
            className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700"
          />
        </div>
        {openPrs.length === 0 ? (
          <p className="text-center text-gray-400 py-6 text-sm">No PRs with materials waiting for a quotation.</p>
        ) : (
          <div className="border border-gray-200 rounded-md max-h-[300px] overflow-y-auto divide-y divide-gray-100">
            {visiblePrs.length === 0 && <p className="text-center text-gray-400 py-4 text-sm">No PR matches &quot;{search}&quot;.</p>}
            {visiblePrs.map((pr) => {
              const on = picked.has(pr.id);
              const shared = !on && picked.size > 0 && pr.openItems.filter((i) => pickedKeys.has(materialKeyOf(i))).length;
              return (
                <label key={pr.id} className={`flex items-start gap-3 px-3 py-2 cursor-pointer ${on ? 'bg-purple-50' : 'hover:bg-gray-50'}`}>
                  <input type="checkbox" className="mt-1 h-4 w-4 accent-purple-700" checked={on} onChange={() => toggle(pr.id)} />
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-navy-800 text-sm">{pr.requestNumber}</span>
                      {pr.unit && <Badge color="blue">{pr.unit.code || pr.unit.name}</Badge>}
                      <span className="text-xs text-gray-500">{pr.manager?.name} · {formatDate(pr.createdAt)}</span>
                      <span className="text-xs text-gray-500">· {pr.openItems.length} open material{pr.openItems.length === 1 ? '' : 's'}</span>
                      {shared > 0 && <Badge color="purple">{shared} common with your pick</Badge>}
                    </div>
                    <div className="text-[11px] text-gray-500 truncate">
                      {pr.openItems.map((i) => i.productName).join(' · ')}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {/* Step 2 - material board */}
        {picked.size === 1 && (
          <p className="text-xs text-amber-700 mt-3">Pick at least one more PR to see which materials they share.</p>
        )}
        {picked.size >= 2 && (
          <div className="mt-4 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-purple-800 flex items-center gap-1.5 mb-2">
                <Layers size={15} /> Common materials - pool into one quotation ({groups.common.length})
              </h3>
              {groups.common.length === 0 ? (
                <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded p-3">
                  These PRs don&apos;t share any open material. Quote each PR on its own, or pick other PRs.
                </p>
              ) : (
                <div className="space-y-2">
                  {groups.common.map((g) => {
                    const ids = g.lines.map((l) => l.item.id);
                    const allIn = ids.every(isIn);
                    const someIn = ids.some(isIn);
                    const total = g.lines.filter((l) => isIn(l.item.id)).reduce((s, l) => s + qtyOf(l.item), 0);
                    const ready = readyGroups.includes(g);
                    return (
                      <div key={g.key} className={`border rounded-md ${ready ? 'border-purple-300 bg-purple-50/40' : 'border-gray-200 bg-gray-50'}`}>
                        <button type="button" onClick={() => toggleGroup(g)} className="w-full flex flex-wrap items-center gap-2 px-3 py-2 text-left">
                          {allIn ? <CheckSquare size={16} className="text-purple-700" /> : <Square size={16} className={someIn ? 'text-purple-400' : 'text-gray-400'} />}
                          <span className="font-semibold text-sm text-navy-800">{g.name}</span>
                          {g.code && <span className="font-mono text-[11px] text-gray-500">{g.code}</span>}
                          <Badge color="purple">in {g.prCount} PRs</Badge>
                          <span className="ml-auto text-xs font-semibold text-navy-700">Pooled qty: {fmtQty(total)} {g.unit}</span>
                        </button>
                        <div className="px-3 pb-2 flex flex-wrap gap-2">
                          {g.lines.map(({ pr, item }) => {
                            const on = isIn(item.id);
                            return (
                              <label key={item.id} className={`inline-flex items-center gap-1.5 text-xs border rounded px-2 py-1 cursor-pointer ${on ? 'bg-white border-purple-300 text-navy-800' : 'bg-gray-100 border-gray-200 text-gray-400 line-through'}`}>
                                <input type="checkbox" className="h-3.5 w-3.5 accent-purple-700" checked={on} onChange={() => toggleLine(item.id)} />
                                {pr.requestNumber}{pr.unit ? ` · ${pr.unit.code || pr.unit.name}` : ''} - {fmtQty(qtyOf(item))} {item.productUnit}
                              </label>
                            );
                          })}
                        </div>
                        {!ready && <p className="px-3 pb-2 text-[11px] text-amber-700">Needs at least 2 different PRs ticked to pool.</p>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {groups.single.length > 0 && (
              <div>
                <h3 className="text-sm font-semibold text-gray-700 mb-2">Only in one PR - quote separately ({groups.single.length})</h3>
                <div className="border border-gray-200 rounded-md divide-y divide-gray-100">
                  {groups.single.map((g) => {
                    const { pr, item } = g.lines[0];
                    return (
                      <div key={g.key} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                        <span className="text-navy-800">{g.name}</span>
                        {g.code && <span className="font-mono text-[11px] text-gray-500">{g.code}</span>}
                        <span className="text-xs text-gray-500">- {fmtQty(qtyOf(item))} {item.productUnit} · {pr.requestNumber}</span>
                        <Button size="sm" variant="secondary" className="ml-auto" onClick={() => onAddQuote(prs.find((p) => p.id === pr.id) || pr)}>
                          <Plus size={13} className="mr-1" /> Quote in {pr.requestNumber}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-navy-800 text-white px-4 py-3">
              <span className="text-sm">
                <span className="font-semibold">{readyGroups.length}</span> material{readyGroups.length === 1 ? '' : 's'} ready to pool from{' '}
                <span className="font-semibold">{picked.size}</span> PRs
              </span>
              <Button size="sm" onClick={createPooled} disabled={readyGroups.length === 0}>
                <GitMerge size={14} className="mr-1" /> Create pooled quotation
              </Button>
            </div>
          </div>
        )}
      </Card>

      <MergeHistory reloadKey={reloadKey} />
    </div>
  );
}

// Every merged quotation, newest first: PRs pooled, materials, supplier, where it
// stands and the PO it turned into. Searchable on the server.
function MergeHistory({ reloadKey }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => {
      setLoading(true);
      api.get('/quotations/merge-history', { params: { q: q.trim() || undefined } })
        .then(({ data }) => setRows(data?.rows ?? []))
        .catch(() => setRows([]))
        .finally(() => setLoading(false));
    }, 250);
    return () => clearTimeout(t);
  }, [q, open, reloadKey]);

  return (
    <Card>
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full flex items-center justify-between text-left">
        <h2 className="text-base font-semibold text-gray-800 flex items-center gap-2">
          <History size={17} className="text-navy-600" /> Merge history - pooled quotations and their POs
        </h2>
        <span className="text-xs text-navy-600 font-medium">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search quotation no., PR no., PO no., material or supplier…"
              className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700"
            />
          </div>
          {loading ? (
            <div className="flex justify-center py-6">
              <div className="w-7 h-7 border-4 border-navy-700 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : rows.length === 0 ? (
            <p className="text-center text-gray-400 py-4 text-sm">{q ? 'Nothing matches that search.' : 'No merged quotations yet.'}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-gray-500">
                    <th className="px-2 py-2 font-medium">Quotation</th>
                    <th className="px-2 py-2 font-medium">Date</th>
                    <th className="px-2 py-2 font-medium">Merged PRs</th>
                    <th className="px-2 py-2 font-medium">Materials</th>
                    <th className="px-2 py-2 font-medium">Supplier</th>
                    <th className="px-2 py-2 font-medium text-right">Amount</th>
                    <th className="px-2 py-2 font-medium">Status</th>
                    <th className="px-2 py-2 font-medium">PO</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const stage = STAGE_META[r.stage] || { color: 'gray', label: r.stage };
                    const suppliers = [...new Set([r.supplierName, ...r.items.map((i) => i.supplierName)].filter(Boolean))];
                    return (
                      <tr key={r.id} className="border-b border-gray-50 align-top">
                        <td className="px-2 py-2 font-medium text-purple-700 whitespace-nowrap">{r.quotationNumber}</td>
                        <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">{formatDate(r.createdAt)}<div className="text-gray-400">{r.createdBy?.name}</div></td>
                        <td className="px-2 py-2">
                          <div className="flex flex-wrap gap-1">
                            {r.prs.map((p) => <Badge key={p.id} color="navy">{p.requestNumber}{p.unit ? ` · ${p.unit.code || p.unit.name}` : ''}</Badge>)}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-xs text-gray-700">
                          {r.items.map((i, idx) => <div key={idx}>{i.productName} - {fmtQty(i.quantity)} {i.productUnit}</div>)}
                        </td>
                        <td className="px-2 py-2 text-xs text-gray-600">{suppliers.join(', ') || '-'}</td>
                        <td className="px-2 py-2 text-right font-semibold text-navy-700 whitespace-nowrap">{formatCurrency(r.totalAmount)}</td>
                        <td className="px-2 py-2">
                          <Badge color={stage.color}>{stage.label}</Badge>
                          {r.stage === 'ON_HOLD' && r.holdNote && <div className="text-[11px] text-red-700 mt-1 max-w-[180px]">{r.holdNote}</div>}
                        </td>
                        <td className="px-2 py-2 text-xs">
                          {r.purchaseOrders.length
                            ? r.purchaseOrders.map((po) => <div key={po.id} className="font-mono text-navy-700">{po.orderNumber || 'No number yet'}</div>)
                            : <span className="text-gray-400">-</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
