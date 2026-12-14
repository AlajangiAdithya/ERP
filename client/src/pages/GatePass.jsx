import { useState, useEffect, useMemo } from 'react';
import {
  Plus, Trash2, RotateCcw, CheckCircle2, Truck, PackageCheck,
  Send, ShieldCheck, Calculator, Stamp, XCircle, Clock, AlertCircle, LayoutList,
  DoorOpen, FileText, Upload, FileDown, ClipboardList, Briefcase,
  GitBranch, ArrowRight, ArrowDown, User, Workflow, Eye, Filter, Pencil, PackageSearch,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import FimStatusRegister from '../components/fim/FimStatusRegister';
import PageHero from '../components/shared/PageHero';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input, { Select, Textarea } from '../components/ui/Input';
import { UOM_OPTIONS } from '../utils/units';
import DateRangeFilter from '../components/shared/DateRangeFilter';
import Badge from '../components/ui/Badge';
import Modal from '../components/ui/Modal';
import { checkFileSize } from '../utils/fileGuard';
import { formatDate, formatDateTime } from '../utils/formatters';
import GatePassPdf from '../components/pdf/GatePassPdf';
import DownloadPdfButton from '../components/pdf/DownloadPdfButton';
import { pdf } from '@react-pdf/renderer';
import TatBadge from '../components/shared/TatBadge';
import WorkOrderPicker from '../components/shared/WorkOrderPicker';
import { SlaNotice, SlaDelayRemark } from '../components/shared/SlaGate';
import { slaRemarkState } from '../utils/sla';

// When a gate pass is awaiting a decision, this is the timestamp its 48-hour SLA
// clock runs from - used by the ageing badge and the delay-remark gate.
//   • PENDING_STORE   → from when the pass was raised (createdAt)
//   • PENDING_ACCOUNTS → from when Stores forwarded it (storeInchargeAt)
const gpPendingSince = (g) =>
  g?.status === 'PENDING_STORE' ? g.createdAt
    : g?.status === 'PENDING_ACCOUNTS' ? (g.storeInchargeAt || g.createdAt)
      : null;

// The registers reachable from this page. The toggle at the top switches which
// one is shown, and seeds the kind chosen when a new gate pass is created.
//  • OUTSIDE   → Outward register (RAMS/GPR/01) - delivered to a site office.
//  • LOCAL_JOB → Local Job Work register (RAPS/JL-JW) - returns to stores.
//  • FIM       → FIM / Customer Property status register. The same register is
//    also a tab on Material Inward (where the FIM is first recorded); it is
//    shown in both places because a FIM comes in and goes back on gate passes,
//    so people look for it here too. Not a gate pass kind - it has its own
//    component and none of the status tabs / sheet below apply to it.
const FIM_VIEW = 'FIM';
const KIND_VIEWS = [
  { key: 'OUTSIDE',   label: 'Outward (RAMS/GPR/01)',   Icon: DoorOpen },
  { key: 'LOCAL_JOB', label: 'Local Job (RAPS/JL-JW)',  Icon: Briefcase },
  { key: FIM_VIEW,    label: 'FIM Status',              Icon: PackageSearch },
];

const STATUS_TABS = [
  { key: 'ALL', label: 'All', Icon: LayoutList },
  { key: 'PENDING_STORE', label: 'Pending Store', Icon: Clock },
  { key: 'PENDING_ACCOUNTS', label: 'Pending Accounts', Icon: Calculator },
  { key: 'PENDING_STORE_REVIEW', label: 'Pending Store Review', Icon: PackageCheck },
  { key: 'PENDING_LOGISTICS', label: 'Pending Logistics', Icon: Truck },
  { key: 'IN_TRANSIT', label: 'In Transit', Icon: Send },
  { key: 'PENDING_RETURN', label: 'Pending Return', Icon: RotateCcw },
  { key: 'CLOSED', label: 'Closed', Icon: CheckCircle2 },
  { key: 'REJECTED', label: 'Rejected', Icon: XCircle },
];

const STATUS_META = {
  DRAFT:                { color: 'gray',   label: 'Draft' },
  PENDING_STORE:        { color: 'yellow', label: 'Pending Store' },
  PENDING_ACCOUNTS:     { color: 'yellow', label: 'Pending Accounts' },
  PENDING_STORE_REVIEW: { color: 'yellow', label: 'Pending Store Review' },
  PENDING_LOGISTICS:    { color: 'yellow', label: 'Pending Logistics' },
  IN_TRANSIT:           { color: 'blue',   label: 'In Transit' },
  PENDING_RETURN:       { color: 'yellow', label: 'Pending Return' },
  PENDING_APPROVAL:     { color: 'yellow', label: 'Pending Approval' },
  APPROVED:             { color: 'blue',   label: 'Approved' },
  RETURNED:             { color: 'green',  label: 'Returned' },
  CLOSED:               { color: 'gray',   label: 'Closed' },
  REJECTED:             { color: 'red',    label: 'Rejected' },
  OPEN:                 { color: 'yellow', label: 'Open (legacy)' },
};
// Status colour → sheet Pill tone.
const TONE_BY_COLOR = { gray: 'gray', yellow: 'amber', blue: 'blue', green: 'green', red: 'red', purple: 'purple', orange: 'amber' };
const statusTone = (s) => TONE_BY_COLOR[STATUS_META[s]?.color] || 'gray';

const KIND_META = {
  LOCAL_JOB: { color: 'purple', label: 'Local Job' },
  OUTSIDE:   { color: 'blue',   label: 'Outside' },
};

// An outward pass whose lines link back to inward FIM = a FIM return. New ones
// are OUTSIDE-kind Delivery Challans; older ones were kind=null.
const isFimReturn = (g) => (g.items || []).some((it) => it.sourceInwardGatePassItemId);

const PASS_TYPE_LABEL = {
  RETURNABLE: 'Returnable',
  NON_RETURNABLE: 'Non-Returnable',
  DELIVERY_CHALLAN: 'Delivery Challan',
  INVOICE: 'Invoice',
};

// source: 'RAPS' (our material, typed in) | 'FIM' (customer property going
// back - an Outside pass only; the row is filled from the picked FIM line).
const blankItem = (source = 'RAPS') => ({
  source, fimBatchId: '',
  description: '', quantity: '', unit: 'pcs', workOrderId: '',
  dispatchedTo: '', itemPurpose: '', probableReturnDate: '',
  itemPassType: 'RETURNABLE',
  contactPersonDetails: '',
});

// Each role lands on the tab where they actually have work to do.
const DEFAULT_TAB_BY_ROLE = {
  LOGISTICS: 'PENDING_LOGISTICS',
  ACCOUNTING: 'PENDING_ACCOUNTS',
  FINANCE: 'PENDING_ACCOUNTS',
  STORE_MANAGER: 'PENDING_STORE',
  MANAGER: 'PENDING_STORE',
  QC: 'PENDING_STORE',
  ADMIN: 'ALL',
};

// ──────────────────────────────────────────────────────────────────────────────
// Returnable-due helpers: a returnable gate pass that has not yet been closed
// surfaces a blinking indicator once we're within 24h of its earliest probable
// return date, and stays blinking after the due date until Stores acks.
// ──────────────────────────────────────────────────────────────────────────────
const OPEN_RETURN_STATUSES = ['PENDING_LOGISTICS', 'IN_TRANSIT', 'PENDING_RETURN'];

function returnDueInfo(g) {
  if (!g || g.passType !== 'RETURNABLE') return null;
  if (!OPEN_RETURN_STATUSES.includes(g.status)) return null;
  const dates = (g.items || [])
    .map((it) => it.probableReturnDate)
    .filter(Boolean)
    .map((d) => new Date(d));
  if (!dates.length) return null;
  const earliest = new Date(Math.min(...dates.map((d) => d.getTime())));
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDue = new Date(earliest.getFullYear(), earliest.getMonth(), earliest.getDate()).getTime();
  const daysUntil = Math.round((startOfDue - startOfToday) / 86400000);
  if (daysUntil > 1) return null;
  return {
    earliest,
    daysUntil,
    overdue: daysUntil < 0,
    dueToday: daysUntil === 0,
    dueTomorrow: daysUntil === 1,
  };
}

function ReturnDueBadge({ info, compact = false }) {
  if (!info) return null;
  const cls = info.overdue
    ? 'bg-red-100 text-red-700 border-red-300'
    : 'bg-amber-100 text-amber-800 border-amber-300';
  const label = info.overdue
    ? `Return overdue (${Math.abs(info.daysUntil)}d)`
    : info.dueToday
      ? 'Return due today'
      : 'Return due tomorrow';
  return (
    <span
      title={`Probable return: ${info.earliest.toLocaleDateString()}`}
      className={`inline-flex items-center gap-1 ${compact ? 'px-1.5 py-0.5 text-[10px]' : 'px-2 py-0.5 text-xs'} font-medium rounded border animate-pulse ${cls}`}
    >
      <span className={`inline-block ${compact ? 'w-1.5 h-1.5' : 'w-2 h-2'} rounded-full ${info.overdue ? 'bg-red-500' : 'bg-amber-500'}`}></span>
      {label}
    </span>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// Inline actions - which workflow steps a given role can take on a row, right
// now. Mirrors the server's stage/role gating so the buttons only ever appear
// when the action will actually succeed.
// ──────────────────────────────────────────────────────────────────────────────
function availableActions(g, role) {
  const isAdmin = role === 'ADMIN';
  const isV2 = !!g.kind;
  const isOutside = g.kind === 'OUTSIDE';
  const isLocalJob = g.kind === 'LOCAL_JOB';
  const isReturnable = g.passType === 'RETURNABLE';
  const acts = [];

  if (g.status === 'PENDING_STORE' && (role === 'STORE_MANAGER' || isAdmin)) acts.push('store-approve');
  if (g.status === 'PENDING_ACCOUNTS' && isOutside && (role === 'ACCOUNTING' || role === 'FINANCE' || isAdmin)) acts.push('accounts-invoice');
  if (g.status === 'PENDING_STORE_REVIEW' && (role === 'STORE_MANAGER' || isAdmin)) acts.push('store-review');
  if (g.status === 'PENDING_LOGISTICS' && isV2 && (role === 'LOGISTICS' || isAdmin)) acts.push('logistics');
  if (g.status === 'IN_TRANSIT' && isOutside && (role === 'LOGISTICS' || isAdmin)) acts.push('arrival-ack');
  if ((role === 'STORE_MANAGER' || isAdmin) && (
    (g.status === 'IN_TRANSIT' && isLocalJob) ||
    (g.status === 'PENDING_RETURN' && isOutside && isReturnable)
  )) acts.push('stores-ack');

  // Legacy kind=null passes (older FIM returns) still finish on the old rails:
  // Accounts approves, then Stores closes once the material has gone.
  if (!isV2 && g.status === 'PENDING_ACCOUNTS' && (role === 'ACCOUNTING' || role === 'FINANCE' || isAdmin)) acts.push('legacy-accounts');
  if (!isV2 && ['APPROVED', 'OPEN', 'RETURNED'].includes(g.status) && (role === 'STORE_MANAGER' || isAdmin)) acts.push('legacy-close');

  const stageRole = {
    PENDING_STORE: ['STORE_MANAGER', 'ADMIN'],
    PENDING_ACCOUNTS: ['ACCOUNTING', 'FINANCE', 'ADMIN'],
    PENDING_STORE_REVIEW: ['STORE_MANAGER', 'ADMIN'],
    PENDING_LOGISTICS: ['LOGISTICS', 'ADMIN'],
  }[g.status];
  if (stageRole && stageRole.includes(role) && isV2) acts.push('reject');

  return acts;
}

const ACTION_DEFS = {
  'store-approve':   { title: 'Stores Approval',     short: 'Approve',  tone: 'amber', Icon: ShieldCheck },
  'accounts-invoice':{ title: 'Accounts - Invoice',  short: 'Invoice',  tone: 'amber', Icon: Calculator },
  'store-review':    { title: 'Stores Final Review', short: 'Review',   tone: 'amber', Icon: PackageCheck },
  'logistics':       { title: 'Logistics - Dispatch',short: 'Vehicle',  tone: 'blue',  Icon: Truck },
  'arrival-ack':     { title: 'Acknowledge Arrival', short: 'Arrival',  tone: 'blue',  Icon: Stamp },
  'stores-ack':      { title: 'Close Gate Pass',     short: 'Close',    tone: 'green', Icon: CheckCircle2 },
  'legacy-accounts': { title: 'Accounts Approval',   short: 'Approve',  tone: 'amber', Icon: Calculator },
  'legacy-close':    { title: 'Close Gate Pass',     short: 'Close',    tone: 'green', Icon: CheckCircle2 },
};

export default function GatePass() {
  const { user } = useAuth();
  const role = user?.role;
  // Stores raises its own outward passes too - those skip the stores-approval
  // stage entirely (the server releases them straight to Accounts / Logistics).
  const canCreate = ['MANAGER', 'ADMIN', 'PLANNING', 'QC', 'STORE_MANAGER'].includes(role);
  // Editing a still-pending pass belongs to the requester roles only - Stores
  // never has a PENDING_STORE pass of its own to edit, and the server's /edit
  // endpoint does not authorise STORE_MANAGER.
  const canEdit = ['MANAGER', 'ADMIN', 'PLANNING', 'QC'].includes(role);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // 'OUTSIDE' | 'LOCAL_JOB' | 'FIM'. ?tab=fim-status opens straight on FIM Status,
  // matching the same query on Material Inward.
  const [view, setView] = useState(() => (searchParams.get('tab') === 'fim-status' ? FIM_VIEW : 'OUTSIDE'));
  const isFimView = view === FIM_VIEW;
  // Creating from the FIM Status tab opens an Outside pass - FIM rows are
  // picked there (Source = FIM).
  // A new pass makes the raiser pick Local Job / Outside first (no silent
  // default). Only the FIM Status tab pre-picks Outside - FIM can only go out
  // on an Outside pass.
  const createKind = isFimView ? 'OUTSIDE' : null;
  const [activeTab, setActiveTab] = useState(DEFAULT_TAB_BY_ROLE[role] || 'PENDING_STORE');
  const [gatePasses, setGatePasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [showFlow, setShowFlow] = useState(false);
  const [detail, setDetail] = useState(null);       // read-only view
  const [editTarget, setEditTarget] = useState(null); // gate pass being edited
  const [actionFor, setActionFor] = useState(null);  // { gatePass, type }
  const [refreshKey, setRefreshKey] = useState(0);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const load = () => {
    setLoading(true);
    api.get('/gatepasses', {
      params: {
        direction: 'OUTWARD',
        limit: 500,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      },
    })
      .then(({ data }) => setGatePasses(data.gatePasses || []))
      .catch(() => setGatePasses([]))
      .finally(() => setLoading(false));
  };
  useEffect(load, [refreshKey, fromDate, toDate, view]);

  // Rows belonging to the chosen register format. Outward also picks up legacy
  // (kind=null) FIM send-out rows so they stay visible somewhere.
  const viewRows = useMemo(() => gatePasses.filter((g) => (
    view === 'LOCAL_JOB' ? g.kind === 'LOCAL_JOB' : (g.kind === 'OUTSIDE' || !g.kind)
  )), [gatePasses, view]);

  const counts = useMemo(() => {
    const c = { ALL: viewRows.length };
    viewRows.forEach((g) => { c[g.status] = (c[g.status] || 0) + 1; });
    return c;
  }, [viewRows]);

  const filtered = useMemo(
    () => (activeTab === 'ALL' ? viewRows : viewRows.filter((g) => g.status === activeTab)),
    [viewRows, activeTab]
  );

  const refresh = () => setRefreshKey((k) => k + 1);

  return (
    <div className="space-y-6">
      <PageHero
        title="Gate Pass"
        subtitle="OUTWARD movement in one register sheet - pick Outward (delivered to a site office) or Local Job (returns to stores). Every step is actioned right in the row."
        eyebrow="Outward Movement"
        icon={DoorOpen}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setShowFlow(true)}>
              <Workflow size={16} /> View Workflow
            </Button>
            {canCreate && (
              <Button onClick={() => setShowCreate(true)}>
                <Plus size={16} /> Create Gate Pass
              </Button>
            )}
          </div>
        }
      />

      {/* Register toggle - swaps the sheet columns + workflow. */}
      <div className="flex flex-wrap gap-2 border-b border-gray-200">
        {KIND_VIEWS.map(({ key, label, Icon }) => (
          <button
            key={key}
            onClick={() => setView(key)}
            className={`px-3 py-2 text-sm font-medium border-b-2 transition-colors -mb-px ${
              view === key ? 'border-navy-700 text-navy-700' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}>
            <Icon size={14} className="inline mr-1.5" />{label}
          </button>
        ))}
      </div>

      {isFimView && (
        <FimStatusRegister user={user} onOpenProduct={(id) => navigate(`/products/${id}`)} />
      )}

      {!isFimView && (
      <Card className="p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 text-xs font-medium text-navy-500">
            <Filter size={13} /> Showing <span className="font-bold text-navy-800">{filtered.length}</span> of {viewRows.length}
          </div>
          <DateRangeFilter fromDate={fromDate} toDate={toDate} onFromChange={setFromDate} onToChange={setToDate} />
        </div>

        <div className="flex flex-wrap gap-2">
          {STATUS_TABS.map(({ key, label, Icon }) => {
            const on = activeTab === key;
            return (
              <button
                key={key}
                onClick={() => setActiveTab(key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${on ? 'bg-navy-800 text-white shadow-sm' : 'bg-navy-50 text-navy-700 hover:bg-navy-100'}`}>
                <Icon size={13} /> {label}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${on ? 'bg-white/20 text-white' : 'bg-white text-navy-500'}`}>{counts[key] || 0}</span>
              </button>
            );
          })}
        </div>
      </Card>
      )}

      {isFimView ? null : loading ? (
        <Card><p className="text-navy-500 text-center py-8">Loading…</p></Card>
      ) : filtered.length === 0 ? (
        <Card>
          <div className="text-center py-12">
            <DoorOpen size={32} className="mx-auto text-navy-300 mb-3" />
            <p className="text-navy-700 font-semibold">No gate passes here</p>
            <p className="text-navy-500 text-sm mt-1">
              {activeTab === 'ALL'
                ? `No ${view === 'LOCAL_JOB' ? 'local job' : 'outward'} gate passes yet.`
                : `Nothing in ${STATUS_META[activeTab]?.label.toLowerCase()}.`}
            </p>
          </div>
        </Card>
      ) : (
        <GatePassSheet
          rows={filtered}
          view={view}
          role={role}
          canEdit={canEdit}
          onView={setDetail}
          onEdit={setEditTarget}
          onAction={(gatePass, type) => setActionFor({ gatePass, type })}
        />
      )}

      {showCreate && (
        <CreateGatePassModal
          defaultKind={createKind}
          onClose={() => setShowCreate(false)}
          onCreated={() => { setShowCreate(false); refresh(); }}
        />
      )}

      {editTarget && (
        <CreateGatePassModal
          defaultKind={editTarget.kind || 'OUTSIDE'}
          initialData={editTarget}
          editId={editTarget.id}
          onClose={() => setEditTarget(null)}
          onCreated={() => { setEditTarget(null); refresh(); }}
        />
      )}

      {detail && (
        <DetailModal gatePass={detail} onClose={() => setDetail(null)} />
      )}

      {actionFor && (
        <ActionModal
          gatePass={actionFor.gatePass}
          type={actionFor.type}
          onClose={() => setActionFor(null)}
          onDone={() => { setActionFor(null); refresh(); }}
        />
      )}

      {showFlow && <WorkflowModal onClose={() => setShowFlow(false)} />}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────
// The Excel-style register sheet - one row per gate pass, columns adapt to the
// chosen format, every workflow step actioned inline from the row.
// ────────────────────────────────────────────────────────────────────
function GatePassSheet({ rows, view, role, canEdit, onView, onEdit, onAction }) {
  const isLocal = view === 'LOCAL_JOB';
  return (
    <Card className="!p-0 overflow-hidden">
      <div className="overflow-x-auto">
        <table className="min-w-full text-[11.5px] border-separate border-spacing-0">
          <thead className="sticky top-0 z-20">
            <tr>
              <Th sticky>Pass No.</Th>
              {isLocal && <Th>JW / PO No.</Th>}
              <Th>Date</Th>
              {isLocal ? (
                <>
                  <Th>Item(s)</Th>
                  <Th>Purpose</Th>
                  <Th>Probable Rtn.</Th>
                  <Th>Issued To Dept</Th>
                  <Th groupEnd>Return Date</Th>
                </>
              ) : (
                <>
                  <Th>Dispatched To / Dest.</Th>
                  <Th>Item(s)</Th>
                  <Th>Pass Type</Th>
                  <Th groupEnd>Invoice / DC</Th>
                </>
              )}
              <Th>Vehicle</Th>
              <Th>Raised By</Th>
              <Th>Status / Stage</Th>
              <Th>Action</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((g, i) => {
              const meta = STATUS_META[g.status] || { label: g.status, color: 'gray' };
              const zebra = i % 2 ? 'bg-brand-gray' : 'bg-white';
              const accent =
                g.status === 'CLOSED' ? 'border-l-green-500'
                : g.status === 'REJECTED' ? 'border-l-red-500'
                : g.status === 'IN_TRANSIT' ? 'border-l-blue-500'
                : g.status?.startsWith('PENDING') ? 'border-l-amber-500'
                : 'border-l-navy-300';
              const due = returnDueInfo(g);
              const earliest = earliestReturn(g);
              const acts = availableActions(g, role);
              const vehicleNode = g.assignedVehicle ? (
                <span className="text-[10px]">
                  <span className="font-mono">{g.assignedVehicle.regNumber}</span>
                  {g.assignedVehicle.driverName && <span className="text-gray-500"> · {g.assignedVehicle.driverName}</span>}
                </span>
              ) : g.vehicleNo
                ? <span className="text-[10px]">{g.vehicleNo}{g.driverName ? ` · ${g.driverName}` : ''}</span>
                : <span className="text-gray-400">Pending</span>;

              return (
                <tr key={g.id} className={`group ${zebra} hover:bg-navy-50 transition-colors`}>
                  <Td sticky className={`border-l-4 ${accent}`}>
                    <button onClick={() => onView(g)} className="font-mono text-[11px] font-semibold text-navy-800 hover:text-navy-600 hover:underline">
                      {g.passNumber}
                    </button>
                    {g.createdBy?.unit?.name && (
                      <div className="text-[10px] text-gray-500">{g.createdBy.unit.name}</div>
                    )}
                    <div className="mt-1 flex items-center gap-1 flex-wrap">
                      {isFimReturn(g)
                        ? <Pill tone="amber">FIM Return</Pill>
                        : g.kind
                          ? <Pill tone={g.kind === 'LOCAL_JOB' ? 'purple' : 'blue'}>{KIND_META[g.kind]?.label}</Pill>
                          : <Pill tone="gray">Legacy</Pill>}
                      <ReturnDueBadge info={due} compact />
                    </div>
                  </Td>

                  {isLocal && <Td className="font-mono text-[10px] text-navy-700">{g.jobWorkNo || <Dash />}</Td>}
                  <Td>{formatDate(g.date)}</Td>

                  {isLocal ? (
                    <>
                      <Td nowrap={false} className="min-w-[180px] max-w-[260px]"><ItemsCell items={g.items} /></Td>
                      <Td nowrap={false} className="max-w-[160px]"><span className="text-gray-600 line-clamp-2">{joinField(g.items, 'itemPurpose') || <Dash />}</span></Td>
                      <Td>{earliest ? formatDate(earliest) : <Dash />}</Td>
                      <Td nowrap={false} className="max-w-[140px]">{joinField(g.items, 'dispatchedTo') || g.partyName || <Dash />}</Td>
                      <Td groupEnd>{g.actualReturnDate ? formatDate(g.actualReturnDate) : <Dash />}</Td>
                    </>
                  ) : (
                    <>
                      <Td nowrap={false} className="max-w-[170px]">{g.partyName || <Dash />}</Td>
                      <Td nowrap={false} className="min-w-[180px] max-w-[260px]"><ItemsCell items={g.items} /></Td>
                      <Td className="text-gray-600">{g.passType ? PASS_TYPE_LABEL[g.passType] : <Dash />}</Td>
                      <Td groupEnd className="text-[10px] text-gray-600">
                        {g.invoiceNo || g.dcNo
                          ? <>{g.invoiceNo && <div>Inv: {g.invoiceNo}</div>}{g.dcNo && <div>DC: {g.dcNo}</div>}</>
                          : <Dash />}
                      </Td>
                    </>
                  )}

                  <Td nowrap={false} className="max-w-[150px]">
                    {vehicleNode}
                    {g.privateVehicle && <div className="mt-0.5"><Pill tone="purple">Private / Hired</Pill></div>}
                  </Td>
                  <Td nowrap={false} className="max-w-[130px]">{g.createdBy?.name || <Dash />}</Td>
                  <Td nowrap={false} className="max-w-[160px]">
                    <div className="flex flex-col items-start gap-1">
                      <Pill tone={statusTone(g.status)}>{meta.label}</Pill>
                      <TatBadge since={gpPendingSince(g)} />
                    </div>
                    {g.rejectedReason && <div className="text-[10px] text-rose-700 mt-0.5 line-clamp-2" title={g.rejectedReason}>⚠ {g.rejectedReason}</div>}
                  </Td>

                  {/* Action */}
                  <Td nowrap={false} className="min-w-[150px]">
                    <div className="flex flex-col gap-1 items-start">
                      {acts.filter((t) => t !== 'reject').map((t) => {
                        const def = ACTION_DEFS[t];
                        const label = t === 'logistics' && (g.assignedVehicleId || g.privateVehicle) ? 'Dispatch' : def.short;
                        const Icon = def.Icon;
                        return (
                          <ActBtn key={t} tone={def.tone} onClick={() => onAction(g, t)}>
                            <Icon size={11} /> {label}
                          </ActBtn>
                        );
                      })}
                      <div className="flex items-center gap-1 flex-wrap">
                        <DownloadPdfButton
                          document={<GatePassPdf data={g} />}
                          fileName={`${g.passNumber}.pdf`}
                          label={g.accountsReceiptUrl ? 'PDF + receipt' : 'PDF'}
                          className="!px-2 !py-1 !text-[10px]"
                          appendPdfs={g.accountsReceiptUrl ? [g.accountsReceiptUrl] : null}
                        />
                        <IconBtn title="View details" onClick={() => onView(g)}><Eye size={13} /></IconBtn>
                        {canEdit && !isFimReturn(g) && g.status === 'PENDING_STORE' && (
                          <IconBtn title="Edit gate pass" onClick={() => onEdit(g)}><Pencil size={13} /></IconBtn>
                        )}
                        {acts.includes('reject') && (
                          <IconBtn title="Reject" danger onClick={() => onAction(g, 'reject')}><XCircle size={13} /></IconBtn>
                        )}
                      </div>
                    </div>
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// Compact stacked list of a pass's items inside one cell.
function ItemsCell({ items = [] }) {
  if (!items.length) return <Dash />;
  const show = items.slice(0, 3);
  return (
    <div className="space-y-0.5">
      {show.map((it, i) => (
        <div key={it.id || i} className="text-[10.5px]">
          <span className="text-navy-800">{it.description}</span>
          {it.quantity != null && <span className="text-gray-400"> · {it.quantity} {it.unit || ''}</span>}
        </div>
      ))}
      {items.length > 3 && <div className="text-[10px] text-gray-400">+{items.length - 3} more</div>}
    </div>
  );
}

const earliestReturn = (g) => {
  const ds = (g.items || []).map((i) => i.probableReturnDate).filter(Boolean).map((d) => new Date(d));
  if (!ds.length) return null;
  return new Date(Math.min(...ds.map((d) => d.getTime())));
};
const joinField = (items, key) => {
  const s = [...new Set((items || []).map((i) => i[key]).filter(Boolean))];
  return s.length ? s.join('; ') : null;
};

// ─── Excel-sheet primitives (shared look with the Inward register) ──────────
function Th({ children, sticky = false, groupEnd = false }) {
  return (
    <th className={`px-3 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-navy-500 bg-navy-50 border-b border-navy-100 whitespace-nowrap
      ${sticky ? 'sticky left-0 z-30 bg-navy-50' : ''} ${groupEnd ? 'border-r-2 border-navy-100' : ''}`}>
      {children}
    </th>
  );
}
function Td({ children, sticky = false, groupEnd = false, nowrap = true, className = '' }) {
  return (
    <td className={`px-3 py-2.5 align-top border-b border-gray-100 text-navy-700
      ${nowrap ? 'whitespace-nowrap' : ''} ${sticky ? 'sticky left-0 z-10 bg-inherit' : ''} ${groupEnd ? 'border-r-2 border-gray-100' : ''} ${className}`}>
      {children}
    </td>
  );
}
const Dash = () => <span className="text-gray-300 select-none">-</span>;

const PILL_TONES = {
  gray:   'bg-gray-100 text-gray-600 ring-gray-200',
  amber:  'bg-amber-50 text-amber-700 ring-amber-200',
  blue:   'bg-blue-50 text-blue-700 ring-blue-200',
  green:  'bg-emerald-50 text-emerald-700 ring-emerald-200',
  red:    'bg-rose-50 text-rose-700 ring-rose-200',
  purple: 'bg-purple-50 text-purple-700 ring-purple-200',
};
const Pill = ({ tone = 'gray', children }) => (
  <span className={`inline-flex items-center text-[9px] font-semibold px-1.5 py-0.5 rounded-full ring-1 ${PILL_TONES[tone]}`}>{children}</span>
);

const ACT_TONES = {
  amber: 'bg-amber-500 hover:bg-amber-600',
  blue:  'bg-blue-600 hover:bg-blue-700',
  green: 'bg-emerald-600 hover:bg-emerald-700',
};
const ActBtn = ({ tone = 'blue', busy, onClick, children }) => (
  <button onClick={onClick} disabled={busy}
    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-semibold text-white transition disabled:opacity-50 ${ACT_TONES[tone]}`}>
    {children}
  </button>
);
const IconBtn = ({ title, danger, onClick, children }) => (
  <button title={title} onClick={onClick}
    className={`p-1.5 rounded-md transition ${danger ? 'text-gray-400 hover:text-rose-600 hover:bg-rose-100' : 'text-navy-600 hover:text-navy-800 hover:bg-navy-100'}`}>
    {children}
  </button>
);

// ────────────────────────────────────────────────────────────────────
// Action popup - launched from a row button. Renders just the focused box for
// the chosen workflow step; reuses the same step components as before.
// ────────────────────────────────────────────────────────────────────
function LegacyStepBox({ busy, note, remarkLabel, buttonLabel, onSubmit }) {
  const [remark, setRemark] = useState('');
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-600">{note}</p>
      <Textarea label={remarkLabel} value={remark} onChange={(e) => setRemark(e.target.value)} rows={2} />
      <div className="flex justify-end">
        <Button disabled={busy} onClick={() => onSubmit(remark.trim())}>
          <CheckCircle2 size={14} /> {busy ? 'Saving…' : buttonLabel}
        </Button>
      </div>
    </div>
  );
}

// Accounts (and Admin) can attach or replace the gate pass receipt after the
// invoice step - e.g. a clearer scan. Hidden on rejected / inward passes.
function ReceiptReplaceButton({ g }) {
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  if (!['ACCOUNTING', 'FINANCE', 'ADMIN'].includes(user?.role)) return null;
  if (g.direction !== 'OUTWARD' || g.status === 'REJECTED' || !g.accountsAt) return null;
  const upload = async (file) => {
    if (!file || !checkFileSize(file)) return;
    if (!/\.(pdf|png|jpe?g)$/i.test(file.name || '')) { alert('Only PDF, PNG or JPG files.'); return; }
    setBusy(true);
    try {
      const form = new FormData();
      form.append('receipt', file);
      await api.put(`/gatepasses/${g.id}/accounts-receipt`, form);
      setDone('Receipt saved - reopen to see it.');
    } catch (err) {
      alert(err.response?.data?.error || 'Could not save the receipt');
    } finally {
      setBusy(false);
    }
  };
  return (
    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-navy-700 hover:bg-gray-50">
      <Upload size={14} /> {busy ? 'Uploading…' : done || (g.accountsReceiptUrl ? 'Replace receipt' : 'Attach receipt')}
      <input type="file" accept="application/pdf,image/png,image/jpeg" className="sr-only" disabled={busy} onChange={(e) => upload(e.target.files?.[0])} />
    </label>
  );
}

// "Which pass is this, and where is it?" - shown at the top of every action
// popup: the number, type, who raised it, where it is going, and a step bar with
// the current step highlighted.
const FLOW_STEPS = {
  OUTSIDE: [
    { key: 'PENDING_STORE', label: 'Store Incharge' },
    { key: 'PENDING_ACCOUNTS', label: 'Accounts' },
    { key: 'PENDING_STORE_REVIEW', label: 'Stores review' },
    { key: 'PENDING_LOGISTICS', label: 'Logistics' },
    { key: 'IN_TRANSIT', label: 'In transit' },
    { key: 'PENDING_RETURN', label: 'Return', returnableOnly: true },
    { key: 'CLOSED', label: 'Closed' },
  ],
  LOCAL_JOB: [
    { key: 'PENDING_STORE', label: 'Store Incharge' },
    { key: 'PENDING_LOGISTICS', label: 'Logistics' },
    { key: 'IN_TRANSIT', label: 'At vendor' },
    { key: 'CLOSED', label: 'Closed' },
  ],
};

function PassSummary({ g }) {
  const steps = (FLOW_STEPS[g.kind] || []).filter((st) => !st.returnableOnly || g.passType === 'RETURNABLE');
  const at = steps.findIndex((st) => st.key === g.status);
  const dest = [...new Set((g.items || []).map((it) => it.dispatchedTo).filter(Boolean))].join(', ') || g.partyName || g.siteName;
  return (
    <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="font-mono text-lg font-bold text-navy-900">{g.passNumber}</span>
        {g.kind && <Pill tone={g.kind === 'LOCAL_JOB' ? 'purple' : 'blue'}>{KIND_META[g.kind]?.label}</Pill>}
        {isFimReturn(g) && <Pill tone="amber">Has FIM</Pill>}
        <Pill tone={statusTone(g.status)}>{STATUS_META[g.status]?.label || g.status}</Pill>
        {g.passType && <span className="text-sm text-gray-600">Type: <strong className="text-navy-800">{PASS_TYPE_LABEL[g.passType] || g.passType}</strong></span>}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
        <div><span className="text-gray-500">Raised by: </span><span className="font-medium text-gray-800">{g.createdBy?.name || '-'}</span>{g.createdBy?.unit?.name ? <span className="text-gray-500"> · {g.createdBy.unit.name}</span> : null}</div>
        <div><span className="text-gray-500">Raised on: </span><span className="font-medium text-gray-800">{formatDate(g.date || g.createdAt)}</span></div>
        <div><span className="text-gray-500">Going to: </span><span className="font-medium text-gray-800">{dest || '-'}</span></div>
      </div>
      {steps.length > 0 && at !== -1 && (
        <ol className="flex flex-wrap items-center gap-1.5" aria-label="Where this gate pass is">
          {steps.map((st, i) => {
            const done = i < at;
            const now = i === at;
            return (
              <li key={st.key} className="flex items-center gap-1.5">
                <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${
                  now ? 'bg-navy-700 text-white' : done ? 'bg-green-100 text-green-800' : 'bg-white text-gray-400 border border-gray-200'
                }`}>
                  {done ? <CheckCircle2 size={12} /> : <span className="tabular-nums">{i + 1}</span>}
                  {st.label}{now ? ' (now)' : ''}
                </span>
                {i < steps.length - 1 && <span className="text-gray-300">›</span>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

// The gate pass PDF drawn inside the page (no download needed) - Accounts read
// it while filling the invoice step.
function GatePassPdfPreview({ g }) {
  const [url, setUrl] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let made = null;
    setUrl(null);
    setFailed(false);
    pdf(<GatePassPdf data={g} />).toBlob()
      .then((blob) => { if (!alive) return; made = URL.createObjectURL(blob); setUrl(made); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [g]);
  if (failed) return <p className="text-sm text-red-700">Could not draw the gate pass PDF here - use View PDF on the list instead.</p>;
  if (!url) {
    return (
      <div className="flex h-[420px] items-center justify-center rounded-lg border border-gray-200 bg-gray-50 text-sm text-gray-500">
        Preparing the gate pass PDF…
      </div>
    );
  }
  return (
    <iframe title={`Gate pass ${g.passNumber}`} src={url} className="h-[480px] w-full rounded-lg border border-gray-200 bg-white" />
  );
}

function ActionModal({ gatePass, type, onClose, onDone }) {
  const [g, setG] = useState(gatePass);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rejectReason, setRejectReason] = useState('');

  const reload = async () => {
    try { const { data } = await api.get(`/gatepasses/${g.id}`); setG(data); }
    catch { /* ignore */ }
  };

  const act = async (url, body, method = 'put') => {
    setError(''); setBusy(true);
    try { await api[method](url, body || {}); onDone(); }
    catch (err) { setError(err.response?.data?.error || 'Action failed'); setBusy(false); }
  };

  const isReturnable = g.passType === 'RETURNABLE';
  const title = type === 'reject' ? 'Reject Gate Pass' : (ACTION_DEFS[type]?.title || 'Action');
  // The invoice step shows the gate pass PDF alongside the form - give it room.
  const wide = type === 'accounts-invoice' || type === 'logistics';

  return (
    <Modal isOpen onClose={onClose} title={title} subtitle={`Gate pass ${g.passNumber}`} icon={ACTION_DEFS[type]?.Icon} size={wide ? 'xl' : 'lg'}>
      <div className="space-y-4">
        <PassSummary g={g} />
        {error && <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>}

        {type === 'store-approve' && (
          <StoreApproveBox g={g} busy={busy} onSubmit={(b) => act(`/gatepasses/${g.id}/store-approve`, b)} />
        )}
        {type === 'accounts-invoice' && (
          <AccountsInvoiceBox g={g} busy={busy} onSubmit={(b) => act(`/gatepasses/${g.id}/accounts-invoice`, b)} />
        )}
        {type === 'store-review' && (
          <StoreReviewBox busy={busy} onSubmit={(b) => act(`/gatepasses/${g.id}/store-review`, b)} />
        )}
        {type === 'logistics' && (
          <LogisticsBox g={g} busy={busy} onAssigned={reload} onDispatched={onDone} setError={setError} />
        )}
        {type === 'arrival-ack' && (
          <LogisticsArrivalAckBox isReturnable={isReturnable} busy={busy} onSubmit={(b) => act(`/gatepasses/${g.id}/arrival-ack`, b)} />
        )}
        {type === 'stores-ack' && (
          <StoresAckBox g={g} busy={busy} onSubmit={(b) => act(`/gatepasses/${g.id}/stores-ack`, b)} />
        )}
        {type === 'legacy-accounts' && (
          <LegacyStepBox
            busy={busy}
            note="Older-format gate pass. Approving releases it; Stores closes it once the material has left."
            remarkLabel="Delay remark (required if past 48 hours)"
            buttonLabel="Approve"
            onSubmit={(remark) => act(`/gatepasses/${g.id}/accounts-approve`, { accountsDelayRemark: remark || undefined })}
          />
        )}
        {type === 'legacy-close' && (
          <LegacyStepBox
            busy={busy}
            note="Older-format gate pass. Close it once the material has gone out / come back."
            remarkLabel="Closing remark (optional)"
            buttonLabel="Close Gate Pass"
            onSubmit={(remark) => act(`/gatepasses/${g.id}/close`, remark ? { remarks: remark } : {})}
          />
        )}
        {type === 'reject' && (
          <div className="p-3 bg-red-50 border border-red-200 rounded space-y-2">
            <Textarea label="Rejection reason *" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} rows={3} />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={onClose}>Cancel</Button>
              <Button variant="danger" size="sm" disabled={busy || !rejectReason.trim()}
                onClick={() => act(`/gatepasses/${g.id}/reject`, { reason: rejectReason.trim() })}>
                Confirm Reject
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function CreateGatePassModal({ defaultKind = null, initialData = null, editId = null, onClose, onCreated }) {
  const isEdit = !!editId;
  const { user } = useAuth();
  const [workOrders, setWorkOrders] = useState([]);
  const [kind, setKind] = useState(
    initialData?.kind ?? (['OUTSIDE', 'LOCAL_JOB'].includes(defaultKind) ? defaultKind : null)
  );
  const isOutside = kind === 'OUTSIDE';
  // FIM lines this user may send back (same list the server re-checks on save).
  const [fimBatches, setFimBatches] = useState([]);
  const [fimLoaded, setFimLoaded] = useState(false);
  const [passNumber, setPassNumber] = useState(initialData?.passNumber ?? '');
  const [siteName, setSiteName] = useState(initialData?.siteName ?? '');
  const [jobWorkNo, setJobWorkNo] = useState(initialData?.jobWorkNo ?? '');
  const [jobWorkDate, setJobWorkDate] = useState(
    initialData?.jobWorkDate ? initialData.jobWorkDate.slice(0, 10) : ''
  );
  const [remarks, setRemarks] = useState(initialData?.remarks ?? '');
  const [items, setItems] = useState(
    initialData?.items?.length
      ? initialData.items.map((it) => ({
          source: 'RAPS', fimBatchId: '',
          description: it.description || '',
          quantity: it.quantity ?? 1,
          unit: it.unit || 'pcs',
          workOrderId: it.workOrderId || '',
          dispatchedTo: it.dispatchedTo || '',
          itemPurpose: it.itemPurpose || '',
          probableReturnDate: it.probableReturnDate ? it.probableReturnDate.slice(0, 10) : '',
          itemPassType: it.itemPassType || 'RETURNABLE',
          contactPersonDetails: it.contactPersonDetails || '',
        }))
      : [blankItem()]
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Stores raising its own pass: the server signs the stores stage at creation and
  // releases it to the next desk - Accounts for Outside (invoice/DC), Logistics for
  // a Local Job. Everyone else's pass still queues for Store Incharge approval.
  const isStores = user?.role === 'STORE_MANAGER';
  const directNextDesk = kind === 'OUTSIDE' ? 'Accounts for the invoice / DC' : 'Logistics for dispatch';
  const kindOptions = isEdit ? [kind] : ['LOCAL_JOB', 'OUTSIDE'];

  useEffect(() => {
    if (!isOutside || isEdit || fimLoaded) return;
    api.get('/gatepasses/fim-sendable')
      .then(({ data }) => setFimBatches(data?.batches ?? []))
      .catch(() => setFimBatches([]))
      .finally(() => setFimLoaded(true));
  }, [isOutside, isEdit, fimLoaded]);

  const fimById = useMemo(() => new Map(fimBatches.map((b) => [b.id, b])), [fimBatches]);
  const fimCustomerOf = (b) => (b?.sourceInwardGatePass?.customerName || '').trim() || 'Unknown customer';
  const fimRefOf = (b) => b?.sourceInwardGatePass?.fimNumber || b?.sourceInwardGatePass?.passNumber || '';
  // One gate pass returns FIM to one customer - the first FIM row decides it.
  const lockedFimCustomer = useMemo(() => {
    const first = items.find((r) => r.source === 'FIM' && fimById.get(r.fimBatchId));
    return first ? fimCustomerOf(fimById.get(first.fimBatchId)) : null;
  }, [items, fimById]);

  const setRowSource = (idx, source) => setItems((prev) => prev.map((row, i) => (i === idx
    ? (source === 'FIM' ? { ...blankItem('FIM'), itemPassType: 'DELIVERY_CHALLAN' } : blankItem('RAPS'))
    : row)));
  const pickFim = (idx, batchId) => setItems((prev) => prev.map((row, i) => {
    if (i !== idx) return row;
    const b = fimById.get(batchId);
    if (!b) return { ...row, fimBatchId: '', description: '', quantity: '', unit: 'pcs' };
    return {
      ...row,
      fimBatchId: b.id,
      description: b.product?.name || '',
      quantity: b.quantity,
      unit: b.product?.unit || 'pcs',
      itemPassType: 'DELIVERY_CHALLAN',
      probableReturnDate: '',
      dispatchedTo: row.dispatchedTo || fimCustomerOf(b),
      itemPurpose: row.itemPurpose || `Return of FIM ${fimRefOf(b)}`,
    };
  }));

  // All live work orders (any unit) so each dispatched line can be tagged to the
  // WO it goes out / to machining against.
  useEffect(() => {
    api.get('/work-orders/assignable')
      .then(({ data }) => setWorkOrders(data.workOrders || []))
      .catch(() => setWorkOrders([]));
  }, []);

  const updateItem = (idx, k, v) => {
    const copy = [...items];
    copy[idx] = { ...copy[idx], [k]: v };
    setItems(copy);
  };
  const addItem = () => setItems([...items, blankItem()]);
  const removeItem = (idx) => setItems(items.length === 1 ? items : items.filter((_, i) => i !== idx));

  const submit = async () => {
    setError('');
    if (items.some(i => i.source === 'FIM' && !i.fimBatchId)) return setError('Pick the FIM line on every FIM row');
    // Number is auto-generated per unit on the server - no manual entry needed.
    if (items.some(i => !i.description.trim())) return setError('Each item needs a name/description');
    if (items.some(i => !i.quantity || Number(i.quantity) <= 0)) return setError('Each item needs a positive quantity');
    if (items.some(i => i.itemPassType === 'RETURNABLE' && !i.probableReturnDate)) {
      return setError('Returnable items need a probable date of return');
    }

    setSaving(true);
    const payload = {
      passNumber: passNumber.trim(),
      siteName: siteName.trim() || undefined,
      jobWorkNo: kind === 'LOCAL_JOB' ? (jobWorkNo.trim() || undefined) : undefined,
      jobWorkDate: kind === 'LOCAL_JOB' ? (jobWorkDate || undefined) : undefined,
      remarks: remarks.trim() || undefined,
      items: items.map(i => ({
        description: i.description.trim(),
        quantity: Number(i.quantity),
        unit: i.unit || 'pcs',
        workOrderId: i.workOrderId || null,
        dispatchedTo: i.dispatchedTo?.trim() || null,
        itemPurpose: i.itemPurpose?.trim() || null,
        probableReturnDate: i.probableReturnDate || null,
        itemPassType: i.itemPassType || null,
        contactPersonDetails: i.contactPersonDetails?.trim() || null,
        fimBatchId: isOutside && i.source === 'FIM' ? i.fimBatchId : undefined,
      })),
    };
    try {
      if (isEdit) {
        await api.put(`/gatepasses/${editId}/edit`, payload);
      } else {
        await api.post('/gatepasses', { direction: 'OUTWARD', kind, ...payload });
      }
      onCreated();
    } catch (err) {
      setError(err.response?.data?.error || (isEdit ? 'Failed to save changes' : 'Failed to create gate pass request'));
    }
    setSaving(false);
  };

  const cellInput = "w-full px-2 py-1.5 border border-gray-300 rounded text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700";

  // Step 1 (mandatory): pick the type. Nothing else is shown until one is picked,
  // so a pass can't go out as the wrong type by default.
  if (!kind) {
    const choices = [
      {
        key: 'LOCAL_JOB',
        Icon: Briefcase,
        title: 'Local Job',
        text: 'Material / work going to a vendor for a job - comes back to stores when the work is done.',
      },
      {
        key: 'OUTSIDE',
        Icon: DoorOpen,
        title: 'Outside',
        text: 'Material leaving RAPS to another office, a site or a customer - Logistics confirms it arrived. Also used to send customer FIM back.',
      },
    ];
    return (
      <Modal isOpen onClose={onClose} title={isStores ? 'Raise Gate Pass (Stores)' : 'Gate Pass Request'} size="lg">
        <div className="space-y-4">
          <div>
            <p className="text-base font-semibold text-navy-800">Select the Gate Pass Type <span className="text-brand-red">*</span></p>
            <p className="text-sm text-gray-500">Choose one to continue - the form opens after you pick.</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {choices.filter((c) => kindOptions.includes(c.key)).map(({ key, Icon, title, text }) => (
              <button
                key={key}
                type="button"
                onClick={() => setKind(key)}
                className="group flex flex-col items-start gap-3 rounded-xl border-2 border-gray-200 bg-white p-6 text-left transition hover:border-navy-600 hover:bg-navy-50 focus:outline-none focus:ring-4 focus:ring-blue-500/25 focus:border-navy-700"
              >
                <span className="inline-flex h-12 w-12 items-center justify-center rounded-lg bg-navy-100 text-navy-700 group-hover:bg-navy-700 group-hover:text-white">
                  <Icon size={24} />
                </span>
                <span className="text-xl font-bold text-navy-800">{title}</span>
                <span className="text-sm text-gray-600 leading-snug">{text}</span>
              </button>
            ))}
          </div>
          <div className="flex justify-end">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={isEdit
        ? `Edit Gate Pass - ${initialData?.passNumber}`
        : isStores ? 'Raise Gate Pass (Stores)' : 'Gate Pass Request'}
      size="full"
    >
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-navy-200 bg-navy-50 px-4 py-3">
          <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Gate Pass Type</span>
          <span className="text-base font-bold text-navy-800">{KIND_META[kind]?.label}</span>
          {!isEdit && (
            <button
              type="button"
              onClick={() => {
                if (items.some((i) => (i.description || '').trim() || i.fimBatchId) && !window.confirm('Change the gate pass type? The rows you entered stay, but check them again.')) return;
                setKind(null);
              }}
              className="text-xs font-semibold text-blue-700 hover:underline"
            >
              Change
            </button>
          )}
          <p className="basis-full text-xs text-gray-500">
            {kind === 'LOCAL_JOB'
              ? 'Local Job: material/work going to a vendor - returns to stores when work is done.'
              : 'Outside: material leaving RAPS - Logistics confirms arrival. Pick each row\'s Source: RAPS for our own material, FIM to send customer Free Issue Material back (goes as a Delivery Challan to that customer).'}
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <Input
            label="Gate Pass No."
            value={isEdit ? passNumber : 'Auto-generated per unit on save'}
            readOnly
            disabled
          />
          <Input label="Requesting Unit" value={user?.unit?.name || '- (Global)'} readOnly disabled />
          <Input label="Site / Unit" value={siteName} onChange={e => setSiteName(e.target.value)} placeholder="Site or unit" />
          {kind === 'LOCAL_JOB' && (
            <>
              <Input
                label="Job Work / RAPS PO Order No."
                value={jobWorkNo}
                onChange={e => setJobWorkNo(e.target.value)}
                placeholder="e.g. JW/2026/001 or RAPS/PO/2026/001"
              />
              <Input
                type="date"
                label="Date"
                value={jobWorkDate}
                onChange={e => setJobWorkDate(e.target.value)}
              />
            </>
          )}
        </div>

        <>
          <p className="text-xs text-gray-500">
            Enter the Gate Pass No. above; the Date is set automatically. Pass details and Transport are filled by Logistics on dispatch / acknowledgement.{' '}
            {isStores
              ? `You are raising this as Stores, so there is no separate Store Incharge approval - on save it is released straight to ${directNextDesk}.`
              : 'The Store Incharge will approve first, then Logistics assigns the vehicle.'}
          </p>

          <div>
            <div className="flex items-center justify-between mb-3">
              <h4 className="font-medium text-gray-800">Components (RAMS/GPR/01)</h4>
              <Button variant="secondary" size="sm" onClick={addItem}><Plus size={14} /> Add row</Button>
            </div>

            <div className="border border-gray-200 rounded-md overflow-x-auto">
              <table className="w-full text-sm" style={{ minWidth: isOutside ? 1480 : 1240 }}>
                <colgroup>
                  <col style={{ width: '36px' }} />
                  {isOutside && <col style={{ width: '100px' }} />}
                  <col style={{ width: isOutside ? '260px' : '200px' }} />
                  {isOutside && <col style={{ width: '140px' }} />}
                  <col style={{ width: '80px' }} />
                  <col style={{ width: '80px' }} />
                  <col style={{ width: '200px' }} />
                  <col style={{ width: '160px' }} />
                  <col style={{ width: '160px' }} />
                  <col style={{ width: '150px' }} />
                  <col style={{ width: '140px' }} />
                  <col style={{ width: '180px' }} />
                  <col style={{ width: '40px' }} />
                </colgroup>
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr className="text-left">
                    <th className="px-3 py-2.5 text-center font-medium">#</th>
                    {isOutside && <th className="px-3 py-2.5 font-medium">Source</th>}
                    <th className="px-3 py-2.5 font-medium">Name of component</th>
                    {isOutside && <th className="px-3 py-2.5 font-medium">Customer GP</th>}
                    <th className="px-3 py-2.5 text-center font-medium">Qty</th>
                    <th className="px-3 py-2.5 text-center font-medium">UOM</th>
                    <th className="px-3 py-2.5 font-medium">Work Order</th>
                    <th className="px-3 py-2.5 font-medium">Dispatched to</th>
                    <th className="px-3 py-2.5 font-medium">Purpose</th>
                    <th className="px-3 py-2.5 font-medium">Probable return</th>
                    <th className="px-3 py-2.5 font-medium">Pass type</th>
                    <th className="px-3 py-2.5 font-medium">Remarks / Contact</th>
                    <th className="px-2 py-2.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it, idx) => {
                    const isFimRow = isOutside && it.source === 'FIM';
                    const fim = isFimRow ? fimById.get(it.fimBatchId) : null;
                    const takenElsewhere = new Set(items.filter((r, i) => i !== idx && r.source === 'FIM' && r.fimBatchId).map((r) => r.fimBatchId));
                    return (
                    <tr key={idx} className={`border-t border-gray-100 align-top ${isFimRow ? 'bg-orange-50/40' : ''}`}>
                      <td className="px-3 py-2 text-center text-gray-500">{idx + 1}</td>
                      {isOutside && (
                        <td className="px-2 py-2">
                          <select className={cellInput} value={it.source} onChange={e => setRowSource(idx, e.target.value)}
                            aria-label={`Row ${idx + 1} source`}>
                            <option value="RAPS">RAPS</option>
                            <option value="FIM">FIM</option>
                          </select>
                        </td>
                      )}
                      <td className="px-2 py-2">
                        {isFimRow ? (
                          <>
                            <select className={cellInput} value={it.fimBatchId} onChange={e => pickFim(idx, e.target.value)}
                              aria-label={`Row ${idx + 1} FIM line`}>
                              <option value="">{!fimLoaded ? 'Loading FIM…' : fimBatches.length ? 'Pick FIM line…' : 'No FIM ready to go out'}</option>
                              {fimBatches.map((b) => {
                                const otherCustomer = lockedFimCustomer && fimCustomerOf(b) !== lockedFimCustomer && b.id !== it.fimBatchId;
                                return (
                                  <option key={b.id} value={b.id} disabled={takenElsewhere.has(b.id) || !!otherCustomer}>
                                    {`${fimRefOf(b)} · ${b.product?.name || '-'} · ${b.quantity} ${b.product?.unit || 'pcs'} · ${fimCustomerOf(b)}`}
                                  </option>
                                );
                              })}
                            </select>
                            {fim && (
                              <div className="text-[10px] text-gray-500 mt-1 leading-tight">
                                {fimCustomerOf(fim)}{fim.assignedToUnit?.name ? ` · with ${fim.assignedToUnit.name}` : ''}
                                {fim.sourceInwardGatePassItem?.probableReturnDate ? ` · due ${formatDate(fim.sourceInwardGatePassItem.probableReturnDate)}` : ''}
                                {!fim.readyToSendOutAt ? ' · marked ready on raise' : ''}
                              </div>
                            )}
                          </>
                        ) : (
                          <input className={cellInput}
                            value={it.description} onChange={e => updateItem(idx, 'description', e.target.value)} />
                        )}
                      </td>
                      {isOutside && (
                        <td className="px-2 py-2">
                          {fim ? (
                            <div className="pt-1 leading-tight">
                              <div className="font-mono text-xs font-semibold text-navy-800">
                                {fim.sourceInwardGatePass?.customerGatePassNo || '-'}
                              </div>
                              {fim.sourceInwardGatePass?.customerGatePassDate && (
                                <div className="text-[10px] text-gray-500">{formatDate(fim.sourceInwardGatePass.customerGatePassDate)}</div>
                              )}
                            </div>
                          ) : (
                            <span className="block pt-1.5 text-xs text-gray-400">-</span>
                          )}
                        </td>
                      )}
                      <td className="px-2 py-2">
                        {isFimRow ? (
                          <span className="block text-right pt-1.5 font-medium">{fim ? it.quantity : '-'}</span>
                        ) : (
                          <input type="number" min="0" step="any" className={`${cellInput} text-right`}
                            value={it.quantity} onChange={e => updateItem(idx, 'quantity', e.target.value)} />
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {isFimRow ? (
                          <span className="block text-center pt-1.5 text-gray-600">{fim ? it.unit : '-'}</span>
                        ) : (
                          <select className={`${cellInput} text-center`}
                            value={it.unit} onChange={e => updateItem(idx, 'unit', e.target.value)}>
                            {UOM_OPTIONS.map((u) => <option key={u} value={u}>{u}</option>)}
                          </select>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <WorkOrderPicker
                          workOrders={workOrders}
                          value={it.workOrderId}
                          onChange={(v) => updateItem(idx, 'workOrderId', v)}
                          className={`${cellInput} flex items-center gap-2 bg-white text-left`}
                        />
                      </td>
                      <td className="px-2 py-2">
                        <input className={cellInput}
                          value={it.dispatchedTo} onChange={e => updateItem(idx, 'dispatchedTo', e.target.value)} />
                      </td>
                      <td className="px-2 py-2">
                        <input className={cellInput}
                          value={it.itemPurpose} onChange={e => updateItem(idx, 'itemPurpose', e.target.value)} />
                      </td>
                      <td className="px-2 py-2">
                        {it.itemPassType === 'RETURNABLE' ? (
                          <input type="date" className={cellInput}
                            value={it.probableReturnDate} onChange={e => updateItem(idx, 'probableReturnDate', e.target.value)} />
                        ) : (
                          <span className="text-xs text-gray-400 italic">N/A - delivery item</span>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {isFimRow ? (
                          <span className="block text-xs pt-2 text-gray-700">Delivery Challan</span>
                        ) : (
                        <select className={cellInput}
                          value={it.itemPassType} onChange={e => {
                            const v = e.target.value;
                            // Set the type and clear any return date for delivery/
                            // non-returnable items - one atomic update (avoids stale state).
                            setItems(prev => prev.map((row, i) => i === idx
                              ? { ...row, itemPassType: v, probableReturnDate: v === 'RETURNABLE' ? row.probableReturnDate : '' }
                              : row));
                          }}>
                          <option value="RETURNABLE">Returnable</option>
                          <option value="NON_RETURNABLE">Non-Returnable</option>
                          <option value="DELIVERY_CHALLAN">Delivery Challan</option>
                          <option value="INVOICE">Invoice</option>
                        </select>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <input className={cellInput}
                          value={it.contactPersonDetails} onChange={e => updateItem(idx, 'contactPersonDetails', e.target.value)} />
                      </td>
                      <td className="px-2 py-2 text-center">
                        <button onClick={() => removeItem(idx)} className="text-red-500 hover:text-red-700 disabled:opacity-30"
                          disabled={items.length === 1} title="Remove row">
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <p className="text-xs text-gray-500 mt-2">
              Pass details are auto-generated by the system. Transport details are added by Logistics along with delivery acknowledgement. Remarks can be added by anyone.
            </p>
            {isOutside && items.some((i) => i.source === 'FIM') && (
              <p className="text-xs text-gray-500 mt-1">
                FIM rows go back to the customer as a Delivery Challan and stay linked to their FIM entry - the FIM Status register follows the pass and marks the FIM returned when Logistics confirms arrival. One gate pass returns FIM to one customer.
              </p>
            )}
          </div>

        </>

        <Textarea label="Remarks" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />

        <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>
            <Send size={14} /> {saving
              ? (isEdit ? 'Saving…' : 'Submitting…')
              : isEdit
                ? 'Save Changes'
                : isStores
                    ? (kind === 'OUTSIDE' ? 'Raise & Send to Accounts' : 'Raise & Send to Logistics')
                  : 'Submit to Stores'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// Read-only detail view - full fields, approval trail, items and the PDF.
// Every workflow action now lives inline in the sheet; this modal only informs.
function DetailModal({ gatePass: g, onClose }) {
  const isLocalJob = g.kind === 'LOCAL_JOB';
  const dueInfo = returnDueInfo(g);

  return (
    <Modal isOpen onClose={onClose} title={`Gate Pass ${g.passNumber}`} size="xl">
      <div className="space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge color={STATUS_META[g.status]?.color || 'gray'}>{STATUS_META[g.status]?.label || g.status}</Badge>
            {g.kind && <Badge color={KIND_META[g.kind]?.color}>{KIND_META[g.kind]?.label}</Badge>}
            <ReturnDueBadge info={dueInfo} />
          </div>
          <DownloadPdfButton
            document={<GatePassPdf data={g} />}
            fileName={`${g.passNumber}.pdf`}
            label={g.accountsReceiptUrl ? 'View Gate Pass PDF + receipt' : 'View Gate Pass PDF'}
            appendPdfs={g.accountsReceiptUrl ? [g.accountsReceiptUrl] : null}
          />
          {g.accountsReceiptUrl && (
            <a href={g.accountsReceiptUrl} target="_blank" rel="noreferrer" className="text-sm font-medium text-blue-700 underline">
              Receipt only ({g.accountsReceiptName || 'file'})
            </a>
          )}
          <ReceiptReplaceButton g={g} />
        </div>

        <ApprovalTrail g={g} />

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
          <Field label="Date" value={formatDate(g.date)} />
          <Field label="Site / Unit" value={g.siteName} />
          {isLocalJob && <Field label="Job Work / RAPS PO Order No." value={g.jobWorkNo} icon={FileText} />}
          {isLocalJob && <Field label="JW / PO Date" value={g.jobWorkDate ? formatDate(g.jobWorkDate) : ''} />}
          <Field label="Dispatched-to (summary)" value={g.partyName} />
          {(g.assignedVehicle || g.vehicleNo) && (
            <Field
              label={g.privateVehicle ? 'Vehicle (Private / Hired)' : 'Vehicle'}
              value={g.assignedVehicle
                ? `${g.assignedVehicle.regNumber}${g.assignedVehicle.driverName ? ` · ${g.assignedVehicle.driverName}` : ''}${g.assignedVehicle.driverPhone ? ` · ${g.assignedVehicle.driverPhone}` : ''}`
                : `${g.vehicleNo || '-'}${g.driverName ? ` · ${g.driverName}` : ''}${g.driverPhone ? ` · ${g.driverPhone}` : ''}`}
            />
          )}
          {g.invoiceNo && <Field label="Invoice No." value={g.invoiceNo} />}
          {g.dcNo && <Field label="DC No." value={g.dcNo} />}
          {g.dispatchedAt && <Field label="Dispatched At" value={formatDateTime(g.dispatchedAt)} />}
          {g.reachedDate && <Field label="Reached On" value={formatDate(g.reachedDate)} />}
          {g.actualReturnDate && <Field label="Actual Return" value={formatDate(g.actualReturnDate)} />}
          <Field label="Raised By" value={g.createdBy?.name} />
          {g.createdBy?.unit?.name && <Field label="Requesting Unit" value={g.createdBy.unit.name} />}
          <Field label="Raised At" value={formatDateTime(g.createdAt)} />
        </div>

        {g.signedDeliveryPdfUrl && (
          <div className="p-3 bg-blue-50 border border-blue-200 rounded flex items-center justify-between">
            <div className="flex items-center gap-2 text-blue-800 text-sm">
              <FileText size={16} /> Driver-signed delivery PDF available
            </div>
            <a
              href={g.signedDeliveryPdfUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-blue-700 hover:text-blue-900 inline-flex items-center gap-1"
            >
              <FileDown size={12} /> Download
            </a>
          </div>
        )}

        <ItemsTable items={g.items || []} />

        {g.remarks && (
          <div>
            <h4 className="font-medium text-gray-800 mb-1">Remarks</h4>
            <p className="text-sm text-gray-700 whitespace-pre-wrap">{g.remarks}</p>
          </div>
        )}

        {g.rejectedReason && (
          <div className="p-3 bg-red-50 border border-red-200 rounded">
            <p className="text-xs font-medium text-red-700 mb-1">Rejected</p>
            <p className="text-sm text-red-800">{g.rejectedReason}</p>
          </div>
        )}

        <div className="flex justify-end pt-2 border-t border-gray-200">
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}

function ItemsTable({ items }) {
  return (
    <div>
      <h4 className="font-medium text-gray-800 mb-2">Components</h4>
      <div className="border border-gray-200 rounded overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-gray-50">
            <tr className="text-left text-gray-600">
              <th className="px-2 py-1.5">#</th>
              <th className="px-2 py-1.5">Component</th>
              <th className="px-2 py-1.5">Qty</th>
              <th className="px-2 py-1.5">UOM</th>
              <th className="px-2 py-1.5">Work Order</th>
              <th className="px-2 py-1.5">Type</th>
              <th className="px-2 py-1.5">Dispatched to</th>
              <th className="px-2 py-1.5">Purpose</th>
              <th className="px-2 py-1.5">Probable return</th>
              <th className="px-2 py-1.5">Pass details</th>
              <th className="px-2 py-1.5">Transport</th>
              <th className="px-2 py-1.5">Remarks / Contact</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, idx) => (
              <tr key={it.id || idx} className="border-t border-gray-100">
                <td className="px-2 py-1.5">{idx + 1}</td>
                <td className="px-2 py-1.5">{it.description}</td>
                <td className="px-2 py-1.5">{it.quantity}</td>
                <td className="px-2 py-1.5">{it.unit}</td>
                <td className="px-2 py-1.5 text-gray-600">
                  {it.workOrder
                    ? `${it.workOrder.workOrderNumber}${it.workOrder.assignedUnit?.name || it.workOrder.assignedUnitName ? ` · ${it.workOrder.assignedUnit?.name || it.workOrder.assignedUnitName}` : ''}`
                    : '-'}
                </td>
                <td className="px-2 py-1.5 text-gray-600">{it.itemPassType ? PASS_TYPE_LABEL[it.itemPassType] : '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.dispatchedTo || '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.itemPurpose || '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.probableReturnDate ? formatDate(it.probableReturnDate) : '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.gatePassDetails || '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.transportation || '-'}</td>
                <td className="px-2 py-1.5 text-gray-600">{it.contactPersonDetails || it.remarks || '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StoreApproveBox({ g, busy, onSubmit }) {
  const isLegacy = !g.kind;
  // OUTWARD "Outside" passes: the per-item Gate Pass Details belong to Accounts,
  // who fills them at the next step. Stores only supplies Transportation here.
  const detailsOwnedByAccounts = g.kind === 'OUTSIDE';
  const [driverName, setDriverName] = useState(g.driverName || '');
  const [vehicleNo,  setVehicleNo]  = useState(g.vehicleNo  || '');
  const [remarks,    setRemarks]    = useState('');
  const [storeDelayRemark, setStoreDelayRemark] = useState('');

  // 48-hour Stores SLA - from when the pass was raised.
  const sla = slaRemarkState(g.createdAt, storeDelayRemark);

  // Per-item gate pass details + transportation - pre-populate from existing values
  const [itemFields, setItemFields] = useState(
    (g.items || []).map(it => ({
      id:              it.id,
      description:     it.description,
      gatePassDetails: it.gatePassDetails || '',
      transportation:  it.transportation  || '',
    }))
  );

  const updateItem = (idx, key, val) =>
    setItemFields(prev => prev.map((f, i) => i === idx ? { ...f, [key]: val } : f));

  const submit = () => {
    const body = { remarks: remarks.trim() || undefined };
    if (isLegacy) {
      body.driverName = driverName.trim();
      body.vehicleNo  = vehicleNo.trim();
    }
    body.items = itemFields.map(f => ({
      id:             f.id,
      transportation: f.transportation.trim(),
      // Accounts owns Gate Pass Details on OUTSIDE passes (server ignores it there too).
      ...(detailsOwnedByAccounts ? {} : { gatePassDetails: f.gatePassDetails.trim() }),
    }));
    if (storeDelayRemark.trim()) body.storeDelayRemark = storeDelayRemark.trim();
    onSubmit(body);
  };

  const disabled = busy || (isLegacy && (!driverName.trim() || !vehicleNo.trim())) || sla.blocked;

  return (
    <div className="space-y-3">
      <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs font-medium text-amber-800">
        {isLegacy
          ? 'Legacy FIM gate pass - capture driver/vehicle and forward to Accounts'
          : g.kind === 'OUTSIDE'
            ? 'Fill in transportation for each item, then approve and forward to Accounts - Accounts fills the gate pass details'
            : 'Fill in gate pass details for each item, then approve and forward to Logistics'}
      </div>

      {isLegacy && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <Input label="Driver name *"    value={driverName} onChange={e => setDriverName(e.target.value)} />
          <Input label="Vehicle number *" value={vehicleNo}  onChange={e => setVehicleNo(e.target.value)} />
        </div>
      )}

      {/* Per-item gate pass details */}
      {itemFields.length > 0 && (
        <div className="border border-gray-200 rounded overflow-hidden">
          <div className="bg-gray-50 px-3 py-1.5 text-xs font-semibold text-gray-600 border-b border-gray-200">
            {detailsOwnedByAccounts ? 'Transportation per Item' : 'Gate Pass Details per Item'}
          </div>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500 border-b border-gray-100 bg-gray-50/60">
                <th className="px-3 py-1.5 w-8">#</th>
                <th className="px-3 py-1.5">Component</th>
                {!detailsOwnedByAccounts && (
                  <th className="px-3 py-1.5" style={{ minWidth: 160 }}>Gate Pass Details *</th>
                )}
                <th className="px-3 py-1.5" style={{ minWidth: 140 }}>Transportation</th>
              </tr>
            </thead>
            <tbody>
              {itemFields.map((f, idx) => (
                <tr key={f.id} className="border-t border-gray-100">
                  <td className="px-3 py-1.5 text-gray-400">{idx + 1}</td>
                  <td className="px-3 py-1.5 text-gray-700 font-medium">{f.description}</td>
                  {!detailsOwnedByAccounts && (
                    <td className="px-2 py-1">
                      <input
                        className="w-full px-2 py-1 border border-gray-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-navy-400"
                        placeholder="e.g. GP-2024-001"
                        value={f.gatePassDetails}
                        onChange={e => updateItem(idx, 'gatePassDetails', e.target.value)}
                      />
                    </td>
                  )}
                  <td className="px-2 py-1">
                    <input
                      className="w-full px-2 py-1 border border-gray-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-navy-400"
                      placeholder="e.g. Company vehicle / courier"
                      value={f.transportation}
                      onChange={e => updateItem(idx, 'transportation', e.target.value)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {detailsOwnedByAccounts && (
            <p className="px-3 py-1.5 text-[11px] text-gray-500 border-t border-gray-100 bg-gray-50/60">
              Gate Pass Details are entered by Accounts at the next step.
            </p>
          )}
        </div>
      )}

      <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />

      <SlaNotice action="Stores approval" />
      <SlaDelayRemark
        isDelayed={sla.isDelayed}
        value={storeDelayRemark}
        onChange={e => setStoreDelayRemark(e.target.value)}
        error={sla.error}
        action="Stores approval"
      />

      <div className="flex justify-end">
        <Button disabled={disabled} onClick={submit}>
          <ShieldCheck size={14} /> Approve & Forward
        </Button>
      </div>
    </div>
  );
}

function AccountsInvoiceBox({ g, busy, onSubmit }) {
  const [invoiceNo, setInvoiceNo] = useState('');
  const [dcNo, setDcNo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [accountsDelayRemark, setAccountsDelayRemark] = useState('');
  // Accounts may correct the pass type; applied to the pass and its RAPS lines
  // (FIM lines always stay Delivery Challan).
  const [passType, setPassType] = useState(g?.passType || 'DELIVERY_CHALLAN');
  const [receipt, setReceipt] = useState(null);
  const [receiptError, setReceiptError] = useState('');
  const [showPdf, setShowPdf] = useState(true);
  const hasReceipt = !!receipt || !!g?.accountsReceiptUrl;
  const pickReceipt = (file) => {
    setReceiptError('');
    if (!file) { setReceipt(null); return; }
    if (!/\.(pdf|png|jpe?g)$/i.test(file.name || '')) { setReceipt(null); setReceiptError('Only PDF, PNG or JPG files.'); return; }
    if (!checkFileSize(file)) { setReceipt(null); return; }
    setReceipt(file);
  };

  // 48-hour Accounts SLA - from when Stores forwarded the pass to Accounts.
  const sla = slaRemarkState(g?.storeInchargeAt || g?.createdAt, accountsDelayRemark);

  // Per-item Gate Pass Details are owned by Accounts on outward "Outside" passes.
  // Transportation is shown for context only - Stores fills that at its own step.
  const [itemFields, setItemFields] = useState(
    (g?.items || []).map(it => ({
      id:              it.id,
      description:     it.description,
      transportation:  it.transportation || '',
      gatePassDetails: it.gatePassDetails || '',
    }))
  );
  const updateItem = (idx, val) =>
    setItemFields(prev => prev.map((f, i) => i === idx ? { ...f, gatePassDetails: val } : f));

  // Multipart so the receipt file goes with the details in one save.
  const submit = () => {
    const form = new FormData();
    if (invoiceNo.trim()) form.append('invoiceNo', invoiceNo.trim());
    if (dcNo.trim()) form.append('dcNo', dcNo.trim());
    if (remarks.trim()) form.append('remarks', remarks.trim());
    if (accountsDelayRemark.trim()) form.append('accountsDelayRemark', accountsDelayRemark.trim());
    form.append('passType', passType);
    form.append('items', JSON.stringify(itemFields.map(f => ({ id: f.id, gatePassDetails: f.gatePassDetails.trim() }))));
    if (receipt) form.append('receipt', receipt);
    onSubmit(form);
  };

  return (
    <div className="space-y-4">
      {/* The gate pass itself, readable right here. */}
      <section className="rounded-xl border border-gray-200">
        <button type="button" onClick={() => setShowPdf((v) => !v)} className="flex w-full items-center justify-between px-4 py-3 text-left">
          <span className="flex items-center gap-2 text-base font-semibold text-navy-800"><FileText size={18} /> Gate pass PDF</span>
          <span className="text-sm font-medium text-blue-700">{showPdf ? 'Hide' : 'Show'}</span>
        </button>
        {showPdf && <div className="px-4 pb-4"><GatePassPdfPreview g={g} /></div>}
      </section>

      <section className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-navy-900">Step 1 - Invoice / DC details</h3>
          <p className="text-sm text-gray-600">Fill these, attach the gate pass receipt, then forward to Stores for the final review.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Select label="Gate pass type" value={passType} onChange={e => setPassType(e.target.value)}>
            <option value="RETURNABLE">Returnable</option>
            <option value="NON_RETURNABLE">Non-Returnable</option>
            <option value="DELIVERY_CHALLAN">Delivery Challan</option>
            <option value="INVOICE">Invoice</option>
          </Select>
          <Input label="Invoice No." value={invoiceNo} onChange={e => setInvoiceNo(e.target.value)} placeholder="e.g. INV/2026/001" />
          <Input label="Delivery Challan No." value={dcNo} onChange={e => setDcNo(e.target.value)} placeholder="e.g. DC/2026/001" />
        </div>
        {passType !== (g?.passType || 'DELIVERY_CHALLAN') && (
          <p className="text-sm text-amber-800">
            Type will change from <strong>{PASS_TYPE_LABEL[g?.passType] || '-'}</strong> to <strong>{PASS_TYPE_LABEL[passType]}</strong> on save (FIM lines stay Delivery Challan).
          </p>
        )}

      {/* Per-item gate pass details - Accounts owns this column on outward passes. */}
      {itemFields.length > 0 && (
        <div className="border border-gray-200 rounded overflow-hidden bg-white">
          <div className="bg-gray-50 px-3 py-1.5 text-xs font-semibold text-gray-600 border-b border-gray-200">
            Gate Pass Details per Item
          </div>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500 border-b border-gray-100 bg-gray-50/60">
                <th className="px-3 py-1.5 w-8">#</th>
                <th className="px-3 py-1.5">Component</th>
                <th className="px-3 py-1.5" style={{ minWidth: 160 }}>Gate Pass Details *</th>
                <th className="px-3 py-1.5" style={{ minWidth: 140 }}>Transportation</th>
              </tr>
            </thead>
            <tbody>
              {itemFields.map((f, idx) => (
                <tr key={f.id} className="border-t border-gray-100">
                  <td className="px-3 py-1.5 text-gray-400">{idx + 1}</td>
                  <td className="px-3 py-1.5 text-gray-700 font-medium">{f.description}</td>
                  <td className="px-2 py-1">
                    <input
                      className="w-full px-2 py-1 border border-gray-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-navy-400"
                      placeholder="e.g. GP-2024-001"
                      value={f.gatePassDetails}
                      onChange={e => updateItem(idx, e.target.value)}
                    />
                  </td>
                  {/* Filled by Stores at the previous step - read-only here. */}
                  <td className="px-3 py-1.5 text-gray-500">{f.transportation || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />
      </section>

      {/* The receipt rides along with every download of this gate pass. */}
      <section className="rounded-xl border border-blue-200 bg-blue-50/60 p-4 space-y-3">
        <div>
          <h3 className="text-base font-semibold text-navy-900">Step 2 - Gate pass receipt <span className="text-brand-red">*</span></h3>
          <p className="text-sm text-gray-600">Attach the receipt as a PDF or a photo (PNG / JPG). Everyone who downloads this gate pass gets it attached.</p>
        </div>
        <label className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed px-4 py-6 text-center transition ${
          receipt ? 'border-green-400 bg-green-50' : 'border-blue-300 bg-white hover:border-blue-500'
        }`}>
          <Upload size={22} className={receipt ? 'text-green-700' : 'text-blue-700'} />
          <span className="text-sm font-semibold text-navy-800">
            {receipt ? receipt.name : g?.accountsReceiptUrl ? 'Replace the attached receipt' : 'Click to choose the receipt'}
          </span>
          <span className="text-xs text-gray-500">PDF, PNG or JPG</span>
          <input type="file" accept="application/pdf,image/png,image/jpeg" className="sr-only" onChange={(e) => pickReceipt(e.target.files?.[0] || null)} />
        </label>
        {g?.accountsReceiptUrl && !receipt && (
          <p className="text-sm text-gray-700">
            Already attached: <a href={g.accountsReceiptUrl} target="_blank" rel="noreferrer" className="font-medium text-blue-700 underline">{g.accountsReceiptName || 'receipt'}</a>
          </p>
        )}
        {receiptError && <p className="text-sm text-brand-red">{receiptError}</p>}
      </section>

      <SlaNotice action="Accounts step" />
      <SlaDelayRemark
        isDelayed={sla.isDelayed}
        value={accountsDelayRemark}
        onChange={e => setAccountsDelayRemark(e.target.value)}
        error={sla.error}
        action="Accounts step"
      />

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-gray-200 pt-4">
        {(!invoiceNo.trim() && !dcNo.trim()) && <span className="text-sm text-gray-500">Enter an Invoice No. or DC No.</span>}
        {(invoiceNo.trim() || dcNo.trim()) && !hasReceipt && <span className="text-sm text-gray-500">Attach the receipt to continue</span>}
        <Button disabled={busy || (!invoiceNo.trim() && !dcNo.trim()) || !hasReceipt || sla.blocked} onClick={submit}>
          <Calculator size={14} /> Save Invoice & Forward to Stores
        </Button>
      </div>
    </div>
  );
}

function StoreReviewBox({ busy, onSubmit }) {
  const [remarks, setRemarks] = useState('');
  return (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded space-y-2">
      <p className="text-xs font-medium text-amber-800">Confirm review and forward to Logistics for vehicle assignment</p>
      <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />
      <div className="flex justify-end">
        <Button disabled={busy} onClick={() => onSubmit({ remarks: remarks.trim() || undefined })}>
          <PackageCheck size={14} /> Forward to Logistics
        </Button>
      </div>
    </div>
  );
}

const PRIVATE_VEHICLE = '__PRIVATE__';

// "Already on GP-x, GP-y" note for a vehicle, excluding the gate pass being viewed.
function otherAssignments(v, currentId) {
  return (v?.activeAssignments || []).filter((a) => a.id !== currentId);
}

function LogisticsBox({ g, busy, onAssigned, onDispatched, setError }) {
  const [vehicles, setVehicles] = useState([]);
  const [vehicleId, setVehicleId] = useState(g.assignedVehicleId || '');
  const [pv, setPv] = useState({ regNumber: '', vehicleType: '', driverName: '', driverPhone: '' });
  const [signedPdf, setSignedPdf] = useState(null);
  const [remarks, setRemarks] = useState('');
  const [localBusy, setLocalBusy] = useState(false);

  useEffect(() => {
    api.get('/vehicles', { params: { status: 'ACTIVE' } })
      .then(({ data }) => setVehicles(data.vehicles || []))
      .catch(() => setVehicles([]));
  }, []);

  const isPrivate = vehicleId === PRIVATE_VEHICLE;

  const assign = async () => {
    if (isPrivate) {
      if (!pv.regNumber.trim()) return setError('Enter the private vehicle number');
      if (!pv.driverName.trim()) return setError('Enter the driver name');
    } else if (!vehicleId) {
      return setError('Pick a vehicle');
    }
    setError(''); setLocalBusy(true);
    try {
      const body = isPrivate
        ? {
            privateVehicle: {
              regNumber: pv.regNumber.trim(),
              vehicleType: pv.vehicleType.trim() || undefined,
              driverName: pv.driverName.trim(),
              driverPhone: pv.driverPhone.trim() || undefined,
            },
          }
        : { vehicleId };
      await api.put(`/gatepasses/${g.id}/logistics-assign`, body);
      onAssigned();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to assign vehicle');
    }
    setLocalBusy(false);
  };

  const dispatch = async () => {
    if (g.kind === 'OUTSIDE' && !signedPdf) {
      return setError('Driver-signed delivery PDF is required for Outside dispatches');
    }
    setError(''); setLocalBusy(true);
    try {
      const fd = new FormData();
      if (signedPdf) fd.append('signedPdf', signedPdf);
      if (remarks.trim()) fd.append('remarks', remarks.trim());
      await api.post(`/gatepasses/${g.id}/logistics-dispatch`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      onDispatched();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to dispatch');
    }
    setLocalBusy(false);
  };

  const assigned = !!g.assignedVehicleId || !!g.privateVehicle;
  const working = busy || localBusy;

  const selectedVehicle = !isPrivate ? vehicles.find((v) => v.id === vehicleId) : null;
  const selectedOthers = otherAssignments(selectedVehicle, g.id);

  return (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded space-y-3">
      <p className="text-xs font-medium text-amber-800">
        {assigned ? 'Vehicle assigned - confirm dispatch' : 'Assign a vehicle from the register, or use a private / hired one'}
      </p>

      {!assigned && (
        <>
          <Select label="Vehicle *" value={vehicleId} onChange={e => setVehicleId(e.target.value)}>
            <option value="">- Select a vehicle -</option>
            <option value={PRIVATE_VEHICLE}>🚗 Private / Hired vehicle (enter details)</option>
            {vehicles.map((v) => {
              const others = otherAssignments(v, g.id);
              return (
                <option key={v.id} value={v.id}>
                  {v.regNumber} · {v.vehicleType || 'Vehicle'} · {v.driverName || 'No driver'}
                  {others.length ? `  - already on ${others.map(a => a.passNumber).join(', ')}` : ''}
                </option>
              );
            })}
          </Select>

          {isPrivate && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 bg-white border border-amber-200 rounded">
              <Input
                label="Vehicle No. *"
                value={pv.regNumber}
                onChange={e => setPv(p => ({ ...p, regNumber: e.target.value }))}
                placeholder="KA01AB1234"
              />
              <Input
                label="Vehicle Type"
                value={pv.vehicleType}
                onChange={e => setPv(p => ({ ...p, vehicleType: e.target.value }))}
                placeholder="Truck / Tempo / Car"
              />
              <Input
                label="Driver Name *"
                value={pv.driverName}
                onChange={e => setPv(p => ({ ...p, driverName: e.target.value }))}
                placeholder="Driver full name"
              />
              <Input
                label="Driver Phone"
                value={pv.driverPhone}
                onChange={e => setPv(p => ({ ...p, driverPhone: e.target.value }))}
                placeholder="10-digit mobile"
              />
            </div>
          )}

          {!isPrivate && selectedOthers.length > 0 && (
            <p className="text-xs text-amber-700 flex items-start gap-1">
              <AlertCircle size={13} className="mt-0.5 flex-shrink-0" />
              <span>
                This vehicle is already assigned to {selectedOthers.map(a => a.passNumber).join(', ')}.
                You can still use it if it hasn’t left the campus.
              </span>
            </p>
          )}

          <div className="flex justify-end">
            <Button disabled={working || !vehicleId} onClick={assign}>
              <Truck size={14} /> Assign Vehicle
            </Button>
          </div>
        </>
      )}

      {assigned && (
        <>
          <div className="text-sm text-gray-700 flex items-center gap-2 flex-wrap">
            {g.assignedVehicle ? (
              <span>
                <span className="font-mono">{g.assignedVehicle.regNumber}</span>
                {g.assignedVehicle.driverName && <span className="text-gray-500"> · {g.assignedVehicle.driverName}</span>}
                {g.assignedVehicle.driverPhone && <span className="text-gray-500"> · {g.assignedVehicle.driverPhone}</span>}
              </span>
            ) : (
              <span>
                <span className="font-mono">{g.vehicleNo}</span>
                {g.driverName && <span className="text-gray-500"> · {g.driverName}</span>}
                {g.driverPhone && <span className="text-gray-500"> · {g.driverPhone}</span>}
              </span>
            )}
            {g.privateVehicle && <Badge color="purple">Private / Hired</Badge>}
          </div>
          {g.kind === 'OUTSIDE' && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Driver-signed delivery PDF *</label>
              <input
                type="file"
                accept="application/pdf"
                onChange={e => {
                  const f = e.target.files?.[0] || null;
                  if (f && !checkFileSize(f)) { e.target.value = ''; return; }
                  setSignedPdf(f);
                }}
                className="block w-full text-sm text-gray-600 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border file:border-gray-300 file:bg-gray-50 file:text-gray-700 file:text-xs hover:file:bg-gray-100"
              />
            </div>
          )}
          <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />
          <div className="flex justify-end">
            <Button disabled={working || (g.kind === 'OUTSIDE' && !signedPdf)} onClick={dispatch}>
              <Upload size={14} /> Confirm Dispatch
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function LogisticsArrivalAckBox({ busy, isReturnable, onSubmit }) {
  const [reachedDate, setReachedDate] = useState('');
  const [remarks, setRemarks] = useState('');
  return (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded space-y-2">
      <p className="text-xs font-medium text-amber-800">
        Acknowledge arrival at the destination office
        {isReturnable && ' - Stores will close the pass once the material is returned.'}
      </p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <Input
          type="date"
          label="Reached date *"
          value={reachedDate}
          onChange={e => setReachedDate(e.target.value)}
        />
      </div>
      <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />
      <div className="flex justify-end">
        <Button disabled={busy || !reachedDate} onClick={() => onSubmit({ reachedDate, remarks: remarks.trim() || undefined })}>
          <CheckCircle2 size={14} /> {isReturnable ? 'Confirm Arrival' : 'Acknowledge & Close'}
        </Button>
      </div>
    </div>
  );
}

function StoresAckBox({ g, busy, onSubmit }) {
  const [remarks, setRemarks] = useState('');
  const isReturnable = g.passType === 'RETURNABLE';
  return (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded space-y-2">
      <p className="text-xs font-medium text-amber-800">
        {isReturnable
          ? 'Confirm material has been returned to stores'
          : 'Confirm material has reached destination'}
      </p>
      <Textarea label="Remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />
      <div className="flex justify-end">
        <Button disabled={busy} onClick={() => onSubmit({ remarks: remarks.trim() || undefined })}>
          {isReturnable ? <><RotateCcw size={14} /> Acknowledge Return & Close</> : <><CheckCircle2 size={14} /> Acknowledge Arrival & Close</>}
        </Button>
      </div>
    </div>
  );
}

function ApprovalTrail({ g }) {
  const kind = g.kind;
  const stages = [];

  // Raised by Stores itself - the stores stage was signed at creation rather than
  // as a separate review, so the trail says so instead of showing the same person
  // twice as if they had approved their own request.
  const storesRaised = g.createdBy?.role === 'STORE_MANAGER' && g.storeIncharge?.id === g.createdBy?.id;

  // Common: Raised by
  stages.push({ label: 'Raised', user: g.createdBy, at: g.createdAt, icon: Send });
  // Stores approval
  stages.push({
    label: storesRaised ? 'Stores (raised & released)' : 'Stores Approval',
    user: g.storeIncharge,
    at: g.storeInchargeAt,
    icon: PackageCheck,
    remark: g.storeDelayRemark,
  });
  // Accounts (OUTSIDE only)
  if (kind === 'OUTSIDE' || !kind) {
    stages.push({ label: kind === 'OUTSIDE' ? 'Accounts (Invoice)' : 'Accounts', user: g.accountsApprover, at: g.accountsAt, icon: Calculator, remark: g.accountsDelayRemark });
  }
  // Stores Review - OUTSIDE only; LOCAL_JOB skips this stage and goes straight
  // from PENDING_STORE → PENDING_LOGISTICS after the first stores approval.
  if (kind === 'OUTSIDE') {
    const pastStoreReview = !['PENDING_STORE', 'PENDING_ACCOUNTS', 'PENDING_STORE_REVIEW'].includes(g.status);
    stages.push({ label: 'Stores Review', user: g.storeIncharge, at: pastStoreReview ? (g.logisticsAt || g.storeInchargeAt) : null, icon: ClipboardList });
  }
  if (kind) {
    stages.push({ label: 'Logistics Dispatch', user: g.logisticsBy, at: g.dispatchedAt, icon: Truck });
    if (kind === 'OUTSIDE') {
      stages.push({ label: 'Logistics Arrival Ack', user: g.siteOfficeAckBy, at: g.siteOfficeAckAt, icon: Stamp });
      // For returnable outside passes, Stores closes after the material comes back.
      if (g.passType === 'RETURNABLE') {
        stages.push({ label: 'Stores Return Ack', user: g.localReturnedBy, at: g.localReturnedAt, icon: CheckCircle2 });
      }
    } else {
      stages.push({ label: 'Stores Ack', user: g.localReturnedBy, at: g.localReturnedAt || (g.status === 'CLOSED' ? g.approvedAt : null), icon: CheckCircle2 });
    }
  }

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
      {stages.map(({ label, user, at, icon: Icon, remark }, idx) => (
        <div key={`${label}-${idx}`} className={`p-2 rounded border text-xs ${at ? 'bg-green-50 border-green-200' : 'bg-gray-50 border-gray-200'}`}>
          <div className="flex items-center gap-1.5 text-gray-700 font-medium">
            <Icon size={12} /> {label}
          </div>
          {at ? (
            <>
              <p className="text-gray-800 mt-0.5 truncate">{user?.name || '-'}</p>
              <p className="text-gray-500 truncate">{formatDateTime(at)}</p>
            </>
          ) : (
            <p className="text-gray-400 mt-0.5 flex items-center gap-1"><AlertCircle size={10} /> Pending</p>
          )}
          {remark && (
            <p className="mt-1 text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-1" title={remark}>
              ⚠ Delayed &gt;48h: {remark}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

function Field({ label, value, icon: Icon }) {
  return (
    <div>
      <p className="text-xs text-gray-500 flex items-center gap-1">
        {Icon && <Icon size={10} />} {label}
      </p>
      <p className="text-gray-800">{value || '-'}</p>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// Workflow flowchart - visual reference of who acts at each stage, and how
// LOCAL_JOB differs from OUTSIDE (LOCAL_JOB skips Accounts + Store Review).
// ──────────────────────────────────────────────────────────────────────────────
function WorkflowModal({ onClose }) {
  const LOCAL_JOB_STEPS = [
    { role: 'Unit Manager', action: 'Raise gate pass',          status: 'PENDING_STORE',    icon: Plus,         tone: 'gray' },
    { role: 'Stores',       action: 'Approve & forward',        status: 'PENDING_LOGISTICS', icon: ShieldCheck,  tone: 'amber' },
    { role: 'Logistics',    action: 'Assign vehicle + driver',  status: 'PENDING_LOGISTICS', icon: Truck,        tone: 'amber' },
    { role: 'Logistics',    action: 'Confirm dispatch',         status: 'IN_TRANSIT',        icon: Upload,       tone: 'blue' },
    { role: 'Stores',       action: 'Acknowledge return/reach', status: 'CLOSED',            icon: CheckCircle2, tone: 'green' },
  ];

  const OUTSIDE_STEPS = [
    { role: 'Unit Manager', action: 'Raise gate pass',                                 status: 'PENDING_STORE',         icon: Plus,         tone: 'gray' },
    { role: 'Stores',       action: 'Approve & forward to Accounts',                   status: 'PENDING_ACCOUNTS',      icon: ShieldCheck,  tone: 'amber' },
    { role: 'Accounts',     action: 'Add Invoice / DC details',                        status: 'PENDING_STORE_REVIEW',  icon: Calculator,   tone: 'amber' },
    { role: 'Stores',       action: 'Final review & forward',                          status: 'PENDING_LOGISTICS',     icon: PackageCheck, tone: 'amber' },
    { role: 'Logistics',    action: 'Assign vehicle + driver',                         status: 'PENDING_LOGISTICS',     icon: Truck,        tone: 'amber' },
    { role: 'Logistics',    action: 'Upload signed PDF & dispatch',                    status: 'IN_TRANSIT',            icon: Upload,       tone: 'blue' },
    { role: 'Logistics',    action: 'Acknowledge arrival (closes if non-returnable)',  status: 'PENDING_RETURN',        icon: Stamp,        tone: 'amber' },
    { role: 'Stores',       action: 'Acknowledge return (returnable only)',            status: 'CLOSED',                icon: CheckCircle2, tone: 'green' },
  ];

  return (
    <Modal isOpen onClose={onClose} title="Gate Pass Workflow" size="xl">
      <div className="space-y-6">
        <div className="p-3 bg-blue-50 border border-blue-200 rounded text-sm text-blue-900">
          <p className="font-medium mb-1 flex items-center gap-1.5">
            <GitBranch size={14} /> Two parallel flows
          </p>
          <p className="text-xs text-blue-800">
            The path forks based on the gate pass <span className="font-medium">kind</span> chosen at creation.
            Local Job goes straight from Stores to Logistics. Outside passes through Accounts and a final Stores Review first.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <FlowColumn
            title="Local Job"
            subtitle="Material leaves and returns to stores (RAPS/JL-JW)"
            color="purple"
            steps={LOCAL_JOB_STEPS}
          />
          <FlowColumn
            title="Outside"
            subtitle="Material delivered to a site office (RAMS/GPR/01)"
            color="blue"
            steps={OUTSIDE_STEPS}
          />
        </div>

        <div className="p-3 bg-gray-50 border border-gray-200 rounded text-xs text-gray-700">
          <p className="font-medium mb-1">Notes</p>
          <ul className="list-disc ml-4 space-y-0.5">
            <li>
              When <span className="font-medium">Stores</span> raises the gate pass itself, the Stores approval step is skipped -
              it is signed at creation and released straight to Accounts (Outside) or Logistics (Local Job).
            </li>
            <li>Logistics pre-registers all company vehicles in the <span className="font-medium">Vehicles</span> page; the dispatch picker pulls from that pool.</li>
            <li>For Outside dispatches, a driver-signed delivery PDF is mandatory before confirming dispatch.</li>
            <li>Rejection is allowed at any pending stage - the gate pass moves to REJECTED with the reviewer's reason captured.</li>
          </ul>
        </div>
      </div>
    </Modal>
  );
}

function FlowColumn({ title, subtitle, color, steps }) {
  const headerTone = {
    purple: 'bg-purple-50 border-purple-200 text-purple-800',
    blue:   'bg-blue-50 border-blue-200 text-blue-800',
  }[color] || 'bg-gray-50 border-gray-200 text-gray-800';

  return (
    <div className="space-y-3">
      <div className={`p-3 rounded border ${headerTone}`}>
        <p className="text-sm font-semibold">{title}</p>
        <p className="text-[11px] opacity-80 mt-0.5">{subtitle}</p>
      </div>
      <div className="space-y-2">
        {steps.map((s, idx) => (
          <div key={idx}>
            <FlowStep step={idx + 1} {...s} />
            {idx < steps.length - 1 && (
              <div className="flex justify-center py-1">
                <ArrowDown size={14} className="text-gray-400" />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function FlowStep({ step, role, action, status, icon: Icon, tone }) {
  const toneClasses = {
    gray:  'bg-gray-50 border-gray-200',
    amber: 'bg-amber-50 border-amber-200',
    blue:  'bg-blue-50 border-blue-200',
    green: 'bg-green-50 border-green-200',
  }[tone] || 'bg-gray-50 border-gray-200';

  const badgeColor = {
    gray:  'gray',
    amber: 'yellow',
    blue:  'blue',
    green: 'green',
  }[tone] || 'gray';

  return (
    <div className={`p-3 rounded border ${toneClasses} flex items-start gap-3`}>
      <div className="flex-shrink-0 w-7 h-7 rounded-full bg-white border border-gray-300 flex items-center justify-center text-xs font-semibold text-gray-700">
        {step}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 text-xs text-gray-600 font-medium">
          <User size={11} /> {role}
        </div>
        <p className="text-sm text-gray-900 font-medium mt-0.5 flex items-center gap-1.5">
          <Icon size={13} className="text-gray-500" /> {action}
        </p>
        <div className="mt-1.5 flex items-center gap-1.5 text-[10px] text-gray-500">
          <ArrowRight size={10} /> <Badge color={badgeColor}>{status.replace(/_/g, ' ')}</Badge>
        </div>
      </div>
    </div>
  );
}
