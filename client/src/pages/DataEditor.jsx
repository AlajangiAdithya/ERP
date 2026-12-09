// DATA_EDITOR "Edit Data" page for non-technical staff.
//
// The main tabs look like the real pages (Stock Details, Purchase Requests,
// Purchase Orders, Material Inward, MIVs): same list, same main columns. Tap a
// row, fix the main fields in a plain form, Save. The server
// (/api/data-editor/easy) carries every change into the records that copy it,
// so the rest of the system shows the corrected value everywhere.
//
// "Advanced" keeps the old raw table editor (every table, every column) for
// anything the easy tabs don't cover. Server refuses deletes on
// User / Session / AuditLog.
import { useState } from 'react';
import { Table2, Package, FileText, ShoppingCart, PackagePlus, ClipboardList, Wrench } from 'lucide-react';
import PageHero from '../components/shared/PageHero';
import TableWorkbench from '../components/shared/TableWorkbench';
import StockEdit from '../components/easyEdit/StockEdit';
import { PrEdit, PoEdit, InwardEdit, MivEdit } from '../components/easyEdit/DocEdits';

const TABS = [
  { key: 'stock', label: 'Stock Details', Icon: Package, Comp: StockEdit },
  { key: 'prs', label: 'Purchase Requests', Icon: FileText, Comp: PrEdit },
  { key: 'pos', label: 'Purchase Orders', Icon: ShoppingCart, Comp: PoEdit },
  { key: 'inward', label: 'Material Inward', Icon: PackagePlus, Comp: InwardEdit },
  { key: 'mivs', label: 'MIVs', Icon: ClipboardList, Comp: MivEdit },
  { key: 'advanced', label: 'Advanced', Icon: Wrench, Comp: null },
];

const TAB_KEY = 'dataEditor.tab';
const readTab = () => {
  try { return localStorage.getItem(TAB_KEY) || 'stock'; } catch { return 'stock'; }
};

export default function DataEditor() {
  const [tab, setTab] = useState(readTab);
  const choose = (key) => {
    setTab(key);
    try { localStorage.setItem(TAB_KEY, key); } catch { /* private mode - fine */ }
  };
  const active = TABS.find((t) => t.key === tab) || TABS[0];

  return (
    <div className="p-3 sm:p-6 space-y-4 sm:space-y-6">
      <PageHero
        title="Edit Data"
        subtitle="Find the record the way it looks on its normal page, tap it, fix it, Save. The change shows everywhere."
        eyebrow="Data Editor"
        icon={Table2}
      />

      <div className="flex gap-1 border-b border-gray-200 overflow-x-auto">
        {TABS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => choose(key)}
            className={`shrink-0 inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
              active.key === key ? 'border-navy-700 text-navy-700' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Icon size={15} /> {label}
          </button>
        ))}
      </div>

      {active.Comp ? (
        <active.Comp key={active.key} />
      ) : (
        <TableWorkbench
          base="/data-editor"
          title="Advanced"
          embedded
          allowDelete
          note="Every table and every column. Use this only for things the other tabs don't cover."
        />
      )}
    </div>
  );
}
