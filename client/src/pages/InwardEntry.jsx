import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Package, Plus, FlaskConical, ClipboardCheck, CheckCircle2,
  Search, Filter, X, Pencil, Trash2, ArrowDownToLine, Building2,
  Paperclip, Upload, FileText, FileSearch, ExternalLink, UserRound,
  Send, FileInput, AlertTriangle, Wrench, FileWarning, Repeat, ShieldCheck,
  PackageSearch,
} from 'lucide-react';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input, { Select, Textarea } from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import Badge from '../components/ui/Badge';
import PageHero from '../components/shared/PageHero';
import { matchesSearch, productSearchFields } from '../utils/smartSearch';
import DateRangeFilter from '../components/shared/DateRangeFilter';
import RegisterDownload from '../components/shared/RegisterDownload';
import FimStatusRegister from '../components/fim/FimStatusRegister';
import { formatDate, formatDateTime } from '../utils/formatters';
import { UOM_OPTIONS } from '../utils/units';
import { MATERIAL_TYPE_OPTIONS } from '../utils/materialTypes';
import { checkFileSize } from '../utils/fileGuard';
import { reasonError } from '../utils/reasonValidation';
import DownloadPdfButton from '../components/pdf/DownloadPdfButton';
import InwardInspectionReportPdf from '../components/pdf/InwardInspectionReportPdf';
import InwardInspectionRequestPdf from '../components/pdf/InwardInspectionRequestPdf';

// Uploaded docs are served from the API origin (strip the trailing /api).
const API_ORIGIN = (api.defaults.baseURL || '').replace(/\/api\/?$/, '') || '';
const fileUrl = (u) => (u && u.startsWith('http') ? u : `${API_ORIGIN}${u || ''}`);

// Customer test reports / material certificates attached to a FIM entry. The
// customer hands over whatever they have, so every common document or scan
// format is accepted (validated by extension - DWG/office mimes vary by browser).
const TR_ACCEPT = '.pdf,.jpg,.jpeg,.png,.dwg,.doc,.docx,.xls,.xlsx,.zip';
const TR_EXT_RE = /\.(pdf|png|jpe?g|dwg|docx?|xlsx?|zip)$/i;
const TR_MAX_MB = 15;

// Read-only link list for FIM test reports - used on the FIM inward views.
function TestReportLinks({ items, label }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {label && <span className="text-gray-500">{label}</span>}
      {items.map((r, i) => (
        <a
          key={r.id || r.url || i}
          href={fileUrl(r.url)} target="_blank" rel="noreferrer"
          className="inline-flex items-center gap-1 text-navy-700 hover:underline max-w-[220px] truncate"
          title={r.name || 'Test report'}
        >
          <FlaskConical size={11} /> {r.name || 'Test report'}
        </a>
      ))}
    </div>
  );
}

// PO terms & conditions annexure - a static client asset, the same one merged
// into PO PDFs. Surfaced to QC alongside the PO/PR/supplier reference docs.
const TNC_DOC = { label: 'PO Terms & Conditions Annexure', url: `${window.location.origin}/po-terms-and-conditions.pdf` };

// Reference documents QC views: server-supplied refDocs (PO/PR/supplier) plus
// the static T&C annexure (only when the row came from a PO).
const refDocsFor = (row) => {
  const list = Array.isArray(row.refDocs) ? [...row.refDocs] : [];
  if (row.poNumber) list.push(TNC_DOC);
  return list;
};

// Inward Inspection Request form (RAPS/IIR Rev 01) - numbered rows in 4 sections,
// matching the printed form. Stores reviews the auto-filled values and edits.
const IIR_REQUEST_SECTIONS = [
  { title: 'Purchase Requisition details', rows: [
    { key: 'prNoDate', no: '01', label: 'Purchase requisition no. & Date' },
    { key: 'materialDesc', no: '02', label: 'Material description and Specification' },
    { key: 'qtyAsPerPR', no: '03', label: 'Quantity as per PR' },
  ] },
  { title: 'Enquiry & Budgetary quote details', rows: [
    { key: 'supplierDetails', no: '04', label: 'Supplier details' },
    { key: 'budgetaryQuote', no: '05', label: 'Budgetary quote details' },
    { key: 'supplierAssessment', no: '06', label: 'Supplier Assessment form' },
  ] },
  { title: 'Purchase order details', rows: [
    { key: 'poNoDate', no: '07', label: 'Purchase order no. & date' },
    { key: 'qtyOrdered', no: '08', label: 'Quantity ordered' },
    { key: 'deliveryRequiredBy', no: '09', label: 'Delivery Required by' },
    { key: 'scopeOfWork', no: '10', label: 'Scope of Work as per PO' },
  ] },
  { title: 'Invoice & DC Details', rows: [
    { key: 'invoiceNoDate', no: '11', label: 'Invoice no. & date' },
    { key: 'dcNo', no: '12', label: 'DC no. if any' },
    { key: 'gatePassNo', no: '13', label: 'Gate pass no. (FIM/others)' },
    { key: 'gatePassType', no: '14', label: 'Gate pass type' },
    { key: 'probableReturnDate', no: '15', label: 'Probable date of Return' },
    { key: 'materialReceiptDate', no: '16', label: 'Material receipt date @RAPS, Store' },
  ] },
];

// Pre-fill the request form from the register row (every field stays editable).
const iirRequestDefaults = (row) => {
  const orderedQtyText = row.orderedQty != null ? `${fmtQty(row.orderedQty)} ${row.uom || ''}`.trim() : '';
  const hasAssessment = refDocsFor(row).some((d) => /assessment/i.test(d.label));
  const isInv = ['INVOICE', 'CASH_PURCHASE'].includes(row.docType);
  return {
    ionNoDate: '',
    prNoDate: row.prNumbers || '',
    materialDesc: row.itemDescription || '',
    qtyAsPerPR: '',
    supplierDetails: row.supplierName || '',
    budgetaryQuote: '',
    supplierAssessment: hasAssessment ? 'Attached (see reference documents)' : '',
    poNoDate: row.poNumber || '',
    qtyOrdered: orderedQtyText,
    deliveryRequiredBy: '',
    scopeOfWork: '',
    invoiceNoDate: isInv && row.docNumber ? `${row.docNumber} · ${formatDate(row.inwardDate)}` : '',
    dcNo: row.docType === 'DELIVERY_CHALLAN' ? (row.docNumber || '') : '',
    gatePassNo: row.docType === 'GATE_PASS' ? (row.docNumber || '') : '',
    gatePassType: '',
    probableReturnDate: '',
    materialReceiptDate: formatDate(row.inwardDate),
    storesRemark: '',
  };
};

// Stores owns the register; QC reviews each lot inline. Everyone else is read-only.
// INWARD_QC and IN_PROCESS_QC are the inspection-only QC operators - same review
// actions as QC, nothing else.
const WRITE_ROLES = ['ADMIN', 'STORE_MANAGER'];
const QC_ROLES = ['ADMIN', 'QC', 'INWARD_QC', 'IN_PROCESS_QC'];
// An inspection filed by one of the inspection-only operators is not final: QC (or
// Admin) signs it off before Stores may inward the lot. Mirror of
// QC_OPERATOR_ROLES / QC_APPROVE_ROLES on the server.
const QC_OPERATOR_ROLES = ['INWARD_QC', 'IN_PROCESS_QC'];
const QC_APPROVE_ROLES = ['ADMIN', 'QC'];
// Who may mark a lot "QC not required". Mirrors QC_WAIVE_ROLES on the server -
// QC proper, the concerned unit manager, and Admin. Never Stores (it raises the
// receipt, so it can't wave its own receipt through) and never INWARD_QC /
// IN_PROCESS_QC (those logins perform inspections, they don't decide which
// materials need one).
const QC_WAIVE_ROLES = ['ADMIN', 'QC', 'MANAGER'];

// Who performed a QC review, with their role spelled out so an Inward QC or
// In-Process QC operator is clearly distinguished from full QC on the register and
// the report.
const QC_ROLE_LABELS = {
  QC: 'Quality Control', INWARD_QC: 'Inward QC', IN_PROCESS_QC: 'In-Process QC', ADMIN: 'Admin',
};
const reviewerLabel = (u) => (u ? `${u.name}${u.role ? ` (${QC_ROLE_LABELS[u.role] || u.role})` : ''}` : '');

// Inward-write = Stores roles only. Mirror of the server (materialInward.routes.js).
// Unit managers get only the generic own-unit edit grant - no inward-entry access.
const canInwardWrite = (user) => WRITE_ROLES.includes(user?.role);

const DOC_TYPES = [
  { value: 'INVOICE', label: 'Invoice' },
  { value: 'CASH_PURCHASE', label: 'Cash Purchase' },
  { value: 'DELIVERY_CHALLAN', label: 'Delivery Challan' },
  { value: 'GATE_PASS', label: 'Gate Pass' },
];

// Owner departments a direct / cash purchase can be assigned to (mirrors the
// server's OWNER_DEPTS). Units come from /units. One or the other is required -
// a hand-entered receipt can no longer be left in the general pool.
const ASSIGN_DEPTS = ['Designs', 'QC', 'Lab', 'Metrology', 'NDT', 'Safety', 'Planning'];
const docLabel = (v) => DOC_TYPES.find((d) => d.value === v)?.label || v;

// Product / material type - same vocabulary as the PR form (PurchaseRequests)
// and MATERIAL_TYPES on the server; see utils/materialTypes.js. Whatever is
// picked here becomes the category of the product created at inward.

const STATUS_META = {
  DRAFT:           { label: 'Draft',            tone: 'gray' },
  QC_REQUESTED:    { label: 'QC Requested',     tone: 'amber' },
  QC_IN_REVIEW:    { label: 'In Review',        tone: 'blue' },
  // Filed by an Inward QC / In-Process QC operator, waiting on QC's signature.
  // Not inwardable in this state.
  QC_PENDING_APPROVAL: { label: 'Awaiting QC Approval', tone: 'amber' },
  QC_DONE:         { label: 'QC Done',          tone: 'green' },
  QC_NOT_REQUIRED: { label: 'QC Not Required',  tone: 'violet' },
  ON_HOLD:         { label: 'On Hold',          tone: 'red' },
  INWARDED:        { label: 'Inwarded',         tone: 'green' },
};
const RESULT_TONE = { PASSED: 'green', PARTIAL: 'amber', FAILED: 'red', ON_HOLD: 'red' };

const STATUS_TABS = ['ALL', 'DRAFT', 'QC_REQUESTED', 'QC_IN_REVIEW', 'QC_PENDING_APPROVAL', 'QC_DONE', 'QC_NOT_REQUIRED', 'ON_HOLD', 'INWARDED'];

// Status accent on the sticky MIR column. A bare 4px rule was too easy to miss on
// a dense sheet, so each status now gets a thicker bar plus a colour wash that
// fades out across the cell. The wash is alpha-based and sits on top of the
// cell's inherited background, so zebra striping and row hover still read through.
const ROW_ACCENTS = {
  // Alpha steps must stay on Tailwind's opacity scale (multiples of 5) - an
  // off-scale value like /12 generates no class at all and the stop is lost.
  //
  // Draft is the "nothing has happened yet" state - deliberately the faintest,
  // and kept on the muted navy-300 so it never reads as the blue "In Review".
  gray:   'border-l-[5px] border-l-navy-300 bg-gradient-to-r from-navy-300/25 via-navy-300/10 to-transparent',
  amber:  'border-l-[5px] border-l-amber-500 bg-gradient-to-r from-amber-400/45 via-amber-400/15 to-transparent',
  blue:   'border-l-[5px] border-l-blue-500 bg-gradient-to-r from-blue-500/40 via-blue-500/10 to-transparent',
  green:  'border-l-[5px] border-l-emerald-500 bg-gradient-to-r from-emerald-500/40 via-emerald-500/10 to-transparent',
  red:    'border-l-[5px] border-l-rose-500 bg-gradient-to-r from-rose-500/40 via-rose-500/10 to-transparent',
  violet: 'border-l-[5px] border-l-violet-500 bg-gradient-to-r from-violet-500/40 via-violet-500/10 to-transparent',
};

// Which accent a row carries. A failed QC outcome outranks the row's own status
// so a rejected lot always reads red, whatever stage it is sitting at.
function rowAccent(r) {
  if (r.status === 'INWARDED') return ROW_ACCENTS.green;
  if (r.status === 'ON_HOLD' || r.qcResult === 'FAILED') return ROW_ACCENTS.red;
  if (r.status === 'QC_REQUESTED' || r.status === 'QC_PENDING_APPROVAL') return ROW_ACCENTS.amber;
  if (r.status === 'QC_IN_REVIEW') return ROW_ACCENTS.blue;
  if (r.status === 'QC_NOT_REQUIRED') return ROW_ACCENTS.violet;
  if (r.status === 'QC_DONE') return ROW_ACCENTS.green;
  return ROW_ACCENTS.gray;
}

const fmtQty = (n) => (n == null ? '-' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));

// Mirror of the server's per-unit split (proportional to allocated qty; the last
// unit absorbs the rounding remainder). Used only to preview where stock lands.
function splitPreview(allocs, qty) {
  const list = Array.isArray(allocs) ? allocs.filter((a) => a && a.unitId) : [];
  const total = list.reduce((s, a) => s + (a.allocatedQty || 0), 0);
  const round3 = (n) => Math.round(n * 1000) / 1000;
  let assigned = 0;
  return list.map((a, i) => {
    let q;
    if (i === list.length - 1) {
      q = round3((qty || 0) - assigned);
    } else {
      q = total > 0 ? round3((qty || 0) * ((a.allocatedQty || 0) / total)) : round3((qty || 0) / list.length);
      assigned += q;
    }
    return { unitId: a.unitId, unitName: a.unitName, unitCode: a.unitCode, qty: q };
  });
}

// Two ways material comes inward: the PO/direct register (left tab) and
// customer-supplied Free Issue Material recorded via inward gate passes (FIM tab).
// The third tab tracks what happened to that FIM afterwards - assignment, unit
// acceptance, return dates and send-out. It used to sit on the Gate Pass page,
// but a FIM only exists because Stores inwarded it, so the whole lifecycle now
// reads on this one page.
const MAIN_TABS = [
  { key: 'register',   label: 'Inward Material Register', Icon: Package },
  { key: 'fim',        label: 'Inward FIM / Customer Property', Icon: FileInput },
  { key: 'fim-status', label: 'FIM Status', Icon: PackageSearch },
];

// Moving FIM Status here widened the route's allowlist, so the two intake tabs
// are gated back to the roles that could always see them. LOGISTICS /
// SITE_OFFICE / PLANNING reach this page only for FIM Status - the register and
// the FIM intake form stay out of their view, exactly as before the move.
const INWARD_REGISTER_ROLES = [
  'ADMIN', 'STORE_MANAGER', 'MANAGER', 'QC', 'INWARD_QC', 'IN_PROCESS_QC', 'DESIGNS', 'RND', 'SAFETY', 'ACCOUNTING', 'FINANCE',
];
// Conversely, FIM Status keeps the audience it had on the Gate Pass page - the
// inward-only logins (INWARD_QC, IN_PROCESS_QC, Designs, R&D) gain nothing from
// the move.
const FIM_STATUS_ROLES = [
  'ADMIN', 'MANAGER', 'STORE_MANAGER', 'ACCOUNTING', 'FINANCE', 'LOGISTICS', 'SAFETY', 'SITE_OFFICE', 'PLANNING', 'QC',
];

const TAB_SUBTITLES = {
  register: 'Receive materials into stores - the inward register for PO / direct purchases, or customer-supplied Free Issue Material (FIM) via inward gate passes.',
  fim: 'Receive materials into stores - the inward register for PO / direct purchases, or customer-supplied Free Issue Material (FIM) via inward gate passes.',
  'fim-status': 'Customer property (FIM) from the day it is inwarded to the day it goes back - assignment, unit acceptance, return dates and send-out.',
};

export default function InwardEntry() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const role = user?.role;
  // FIM / customer-property intake stays Stores-only (the server rejects unit managers).
  const canEditFim = WRITE_ROLES.includes(role);

  const tabs = useMemo(() => MAIN_TABS.filter(({ key }) => (
    key === 'fim-status' ? FIM_STATUS_ROLES.includes(role) : INWARD_REGISTER_ROLES.includes(role)
  )), [role]);

  // Honour ?tab=fim-status so the Dispatch hub's FIM Status card lands on the
  // right tab for a role that also has the register. Otherwise open on the first
  // tab this role actually has - a logistics / site-office / planning login only
  // gets FIM Status.
  const [searchParams] = useSearchParams();
  const [mainTab, setMainTab] = useState(() => {
    const asked = searchParams.get('tab');
    if (asked && tabs.some((t) => t.key === asked)) return asked;
    return tabs[0]?.key || 'fim-status';
  });
  const activeTab = tabs.some((t) => t.key === mainTab) ? mainTab : tabs[0]?.key;

  if (!tabs.length) return null;

  return (
    <div className="space-y-6">
      <PageHero
        title="Material Inward"
        subtitle={TAB_SUBTITLES[activeTab]}
        eyebrow={activeTab === 'fim-status' ? 'Customer Property' : 'Stores'}
        icon={Package}
      />

      {tabs.length > 1 && (
        <div className="flex flex-wrap gap-2 border-b border-gray-200">
          {tabs.map(({ key, label, Icon }) => (
            <button
              key={key}
              onClick={() => setMainTab(key)}
              className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors -mb-px ${
                activeTab === key ? 'border-navy-700 text-navy-700' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}>
              <Icon size={16} className="inline mr-2" />{label}
            </button>
          ))}
        </div>
      )}

      {activeTab === 'register' && <MaterialInwardRegister />}
      {activeTab === 'fim' && <FromGatePassMode canEdit={canEditFim} />}
      {activeTab === 'fim-status' && (
        <FimStatusRegister user={user} onOpenProduct={(id) => navigate(`/products/${id}`)} />
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────
// Inward Material Register - PO & direct/cash receipts (request QC, review,
// then inward into stock).
// ────────────────────────────────────────────────────────────────────
function MaterialInwardRegister() {
  const { user } = useAuth();
  const role = user?.role;
  const canWrite = canInwardWrite(user);
  const isQC = QC_ROLES.includes(role);
  // "QC not required" - QC, the concerned unit manager, and Admin only.
  const canWaiveQc = QC_WAIVE_ROLES.includes(role);
  // Signing off an inspection filed by an Inward QC / In-Process QC operator.
  const canApproveQc = QC_APPROVE_ROLES.includes(role);
  // Editing existing rows is a lighter grant than full inward write: Stores (canWrite)
  // plus any unit manager (Units 1–5), who can view and edit every row in the shared
  // register regardless of which unit it is bound for (the server allows all-unit edits).
  const canEdit = canWrite || role === 'MANAGER';

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('ALL');
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [requestFor, setRequestFor] = useState(null); // row -> request QC
  const [reviewFor, setReviewFor] = useState(null);    // row -> QC review
  const [waiveFor, setWaiveFor] = useState(null);      // row -> mark QC not required
  const [inwardFor, setInwardFor] = useState(null);    // row -> final inward
  const [editFor, setEditFor] = useState(null);
  const [docsFor, setDocsFor] = useState(null);        // row -> manage / view documents
  const [reportFor, setReportFor] = useState(null);    // row -> view filled IIR report
  const [approveFor, setApproveFor] = useState(null);  // row -> approve / send back an operator's inspection
  const [resendFor, setResendFor] = useState(null);    // row -> resend held/failed lot to QC
  const [replaceFor, setReplaceFor] = useState(null);  // failed row -> record replacement inward
  const [busyId, setBusyId] = useState(null);

  // Inward-date range - filters the register and decides what the PDF / Excel
  // download holds.
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const load = () => {
    setLoading(true);
    api.get('/material-inward', { params: { limit: 1000, fromDate: fromDate || undefined, toDate: toDate || undefined } })
      .then(({ data }) => setRows(data.rows || []))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [fromDate, toDate]);

  const counts = useMemo(() => {
    const c = { ALL: rows.length };
    rows.forEach((r) => { c[r.status] = (c[r.status] || 0) + 1; });
    return c;
  }, [rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (tab !== 'ALL' && r.status !== tab) return false;
      if (q) {
        const hay = [
          r.mirNo, r.docNumber, r.poNumber, r.prNumbers, r.itemDescription,
          r.supplierName, r.batchNo, r.issuedToLabel, ...(r.mivs || []).map((m) => m.mivNo),
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    // Work waiting on *this* user floats to the top of the sheet - QC should never
    // have to hunt the register for the inspections it has to sign off, and the
    // operators should see the lots queued for them first. Everything else keeps
    // the server's order.
    //
    // The priority is computed per MIR, not per row: several items can share one
    // MIR number and the sheet draws them as one block, so they have to move
    // together or the block would be split apart.
    const waitsOnMe = (r) => (canApproveQc && r.status === 'QC_PENDING_APPROVAL')
      || (isQC && !canApproveQc && ['QC_REQUESTED', 'QC_IN_REVIEW'].includes(r.status));
    if (!isQC && !canApproveQc) return list;
    const hot = new Set();
    list.forEach((r) => { if (waitsOnMe(r)) hot.add(r.mirNo || r.id); });
    // Array.prototype.sort is stable, so rows inside a MIR keep their order.
    return [...list].sort((a, b) => Number(hot.has(b.mirNo || b.id)) - Number(hot.has(a.mirNo || a.id)));
  }, [rows, tab, search, isQC, canApproveQc]);

  // How many inspections are sitting on this user's signature right now.
  const pendingApprovals = useMemo(
    () => (canApproveQc ? rows.filter((r) => r.status === 'QC_PENDING_APPROVAL').length : 0),
    [rows, canApproveQc],
  );

  // ── Per-row inline actions ──
  const act = async (id, fn) => {
    setBusyId(id);
    try { await fn(); load(); }
    catch (err) { alert(err.response?.data?.error || 'Action failed'); }
    finally { setBusyId(null); }
  };
  const takeReview = (row) => act(row.id, async () => {
    await api.post(`/material-inward/${row.id}/take-review`);
    setReviewFor({ ...row, status: 'QC_IN_REVIEW' });
  });
  const del = (row) => {
    if (!window.confirm(`Delete inward ${row.mirNo}? This cannot be undone.`)) return;
    act(row.id, () => api.delete(`/material-inward/${row.id}`));
  };

  return (
    <div className="space-y-6">
      <Card className="p-4 space-y-4">
        <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
          <div className="relative flex-1 min-w-0">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search MIR, PO, PR, item, supplier, batch, MIV…"
              className="w-full pl-9 pr-9 py-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-navy-500 focus:bg-white transition-colors"
            />
            {search && (
              <button onClick={() => setSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"><X size={14} /></button>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-xs font-medium text-navy-500">
            <Filter size={13} /> Showing <span className="font-bold text-navy-800">{filtered.length}</span> of {rows.length}
          </div>
          {canWrite && (
            <Button onClick={() => setShowNew(true)}>
              <Plus size={16} className="mr-1.5" /> New Inward
            </Button>
          )}
        </div>

        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2.5">
          <DateRangeFilter fromDate={fromDate} toDate={toDate} onFromChange={setFromDate} onToChange={setToDate} />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-gray-600">
              Download register {fromDate || toDate ? 'for these dates' : '(all dates)'}:
            </span>
            <RegisterDownload endpoint="/material-inward/register-report" params={{ fromDate, toDate }} />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {STATUS_TABS.map((t) => {
            const on = tab === t;
            return (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${on ? 'bg-navy-800 text-white shadow-sm' : 'bg-navy-50 text-navy-700 hover:bg-navy-100'}`}
              >
                {t === 'ALL' ? 'All' : STATUS_META[t]?.label || t}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${on ? 'bg-white/20 text-white' : 'bg-white text-navy-500'}`}>{counts[t] || 0}</span>
              </button>
            );
          })}
        </div>
      </Card>

      {/* One-click route to the inspections waiting on this user's signature. */}
      {pendingApprovals > 0 && tab !== 'QC_PENDING_APPROVAL' && (
        <div className="flex items-start gap-3 rounded-lg border-l-4 border-amber-500 bg-amber-50 p-3">
          <ShieldCheck size={16} className="mt-0.5 shrink-0 text-amber-700" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-amber-900">
              {pendingApprovals} inspection{pendingApprovals === 1 ? '' : 's'} waiting for your approval
            </p>
            <p className="text-[11px] text-amber-800 mt-0.5">
              Filed by Inward QC / In-Process QC. Stores cannot inward these lots until you approve them.
            </p>
          </div>
          <Button size="sm" onClick={() => setTab('QC_PENDING_APPROVAL')}>Review now</Button>
        </div>
      )}

      {loading ? (
        <Card><p className="text-navy-500 text-center py-8">Loading…</p></Card>
      ) : filtered.length === 0 ? (
        <Card>
          <div className="text-center py-12">
            <Package size={32} className="mx-auto text-navy-300 mb-3" />
            <p className="text-navy-700 font-semibold">No inward entries yet</p>
            <p className="text-navy-500 text-sm mt-1">{canWrite ? 'Click “New Inward” when material reaches the store.' : 'Entries will appear here once Stores records them.'}</p>
          </div>
        </Card>
      ) : (
        <InwardSheet
          rows={filtered}
          canWrite={canWrite}
          canEdit={canEdit}
          isQC={isQC}
          canWaiveQc={canWaiveQc}
          canApproveQc={canApproveQc}
          busyId={busyId}
          onRequestQc={setRequestFor}
          onTakeReview={takeReview}
          onContinueReview={setReviewFor}
          onWaiveQc={setWaiveFor}
          onApproveReview={setApproveFor}
          onInward={setInwardFor}
          onEdit={setEditFor}
          onDelete={del}
          onDocs={setDocsFor}
          onViewReport={setReportFor}
          onResend={setResendFor}
          onReplace={setReplaceFor}
        />
      )}

      {showNew && (
        <NewInwardModal onClose={() => setShowNew(false)} onSaved={() => { setShowNew(false); load(); }} />
      )}
      {editFor && (
        <NewInwardModal editRow={editFor} onClose={() => setEditFor(null)} onSaved={() => { setEditFor(null); load(); }} />
      )}
      {requestFor && (
        <RequestQcModal row={requestFor} onClose={() => setRequestFor(null)} onDone={() => { setRequestFor(null); load(); }} />
      )}
      {reviewFor && (
        <ReviewModal row={reviewFor} onClose={() => setReviewFor(null)} onDone={() => { setReviewFor(null); load(); }} />
      )}
      {waiveFor && (
        <WaiveQcModal row={waiveFor} onClose={() => setWaiveFor(null)} onDone={() => { setWaiveFor(null); load(); }} />
      )}
      {inwardFor && (
        <InwardConfirmModal row={inwardFor} onClose={() => setInwardFor(null)} onDone={() => { setInwardFor(null); load(); }} />
      )}
      {docsFor && (
        <DocsModal row={docsFor} canWrite={canWrite} onClose={() => setDocsFor(null)} onChanged={load} />
      )}
      {reportFor && (
        <ReportViewModal row={reportFor} onClose={() => setReportFor(null)} />
      )}
      {approveFor && (
        <ApproveReviewModal row={approveFor} onClose={() => setApproveFor(null)} onDone={() => { setApproveFor(null); load(); }} />
      )}
      {resendFor && (
        <ResendQcModal row={resendFor} onClose={() => setResendFor(null)} onDone={() => { setResendFor(null); load(); }} />
      )}
      {replaceFor && (
        <ReplacementModal row={replaceFor} onClose={() => setReplaceFor(null)} onDone={() => { setReplaceFor(null); load(); }} />
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────
// The Excel-style register sheet (horizontal scroll, sticky header + MIR col)
// ────────────────────────────────────────────────────────────────────
function InwardSheet({ rows, canWrite, canEdit, isQC, canWaiveQc, canApproveQc, busyId, onRequestQc, onTakeReview, onContinueReview, onWaiveQc, onApproveReview, onInward, onEdit, onDelete, onDocs, onViewReport, onResend, onReplace }) {
  // ── One receipt, many items ──
  // A cash purchase brings several items in on ONE invoice and they share a single
  // MIR number, so the register was repeating the same MIR No., date, vehicle,
  // document and supplier on every line - it read like duplicated rows rather than
  // one receipt with several items.
  //
  // Rows that share a MIR number are now drawn as one block: the receipt details
  // appear once on its first line (with an "N items" count), and the lines under
  // it carry only what is actually theirs - item, qty, batch, QC, actions. Each
  // line is still its own register row with its own QC track; nothing is merged
  // or hidden, it just stops repeating itself.
  const groupInfo = useMemo(() => {
    const sizes = new Map();
    rows.forEach((r) => {
      const key = r.mirNo || r.id;
      sizes.set(key, (sizes.get(key) || 0) + 1);
    });
    const seen = new Map();
    return rows.map((r) => {
      const key = r.mirNo || r.id;
      const idx = (seen.get(key) || 0) + 1;
      seen.set(key, idx);
      return { key, size: sizes.get(key), index: idx, first: idx === 1 };
    });
  }, [rows]);

  return (
    <Card className="!p-0 overflow-hidden">
      <div className="overflow-x-auto">
        <table className="min-w-full text-[11.5px] border-separate border-spacing-0">
          <thead className="sticky top-0 z-20">
            <tr>
              <Th sticky>MIR No.</Th>
              <Th>Date</Th>
              <Th>Vehicle</Th>
              <Th>Document</Th>
              <Th>RAPS PO</Th>
              <Th>PR No.</Th>
              <Th>Item</Th>
              <Th>Qty Recd</Th>
              <Th>Supplier</Th>
              <Th>Purpose</Th>
              <Th>Batch No.</Th>
              <Th>Expiry</Th>
              <Th groupEnd>Issued To</Th>
              <Th>QC / Review</Th>
              <Th>MIV No.</Th>
              {(canEdit || isQC || canWaiveQc || canApproveQc) && <Th>Action</Th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const meta = STATUS_META[r.status] || { label: r.status, tone: 'gray' };
              const g = groupInfo[i];
              // A multi-item receipt is shaded as one block instead of striping
              // line by line, so the group reads as a single delivery.
              const zebra = i % 2 ? 'bg-brand-gray' : 'bg-white';
              const accent = rowAccent(r);
              const busy = busyId === r.id;
              // Receipt-level columns repeat for every item of the same MIR -
              // print them once, on the first line of the block.
              const headRow = g.first;
              const grouped = g.size > 1;
              return (
                <tr
                  key={r.id}
                  className={`group ${zebra} hover:bg-navy-50 transition-colors ${grouped && !headRow ? 'border-t-0' : ''}`}
                >
                  <Td sticky className={accent}>
                    {headRow ? (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-[11px] font-semibold text-navy-800">{r.mirNo}</span>
                        {grouped && (
                          <span
                            className="inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-navy-100 text-navy-700"
                            title="This receipt covers several items - each is its own line below, with its own QC."
                          >
                            {g.size} items
                          </span>
                        )}
                      </div>
                    ) : (
                      <div className="font-mono text-[10px] text-gray-400" title={`${r.mirNo} - item ${g.index} of ${g.size}`}>
                        ↳ item {g.index}/{g.size}
                      </div>
                    )}
                    <div className="mt-1 flex items-center gap-1 flex-wrap">
                      <Pill tone={meta.tone}>{meta.label}</Pill>
                      {r.lotNo != null && (
                        <span className="inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700">Lot {r.lotNo}</span>
                      )}
                      {r.qcRound > 1 && (
                        <span className="inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-700" title="Re-inspection round">Re-insp {r.qcRound}</span>
                      )}
                    </div>
                    {/* Replacement of an NCR-rejected lot - links back to the failed MIR. */}
                    {r.replacesInward && (
                      <div className="mt-1 inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800"
                        title={`Replacement for QC-failed ${r.replacesInward.mirNo}${r.replacesInward.ncrNo ? ` · NCR ${r.replacesInward.ncrNo}` : ''}${r.replacesInward.qcReportRemark ? ` - ${r.replacesInward.qcReportRemark}` : ''}`}>
                        <Repeat size={10} /> Replaces {r.replacesInward.mirNo}
                      </div>
                    )}
                    {/* Edit history is intentionally not surfaced in the register -
                        row edits stay recorded server-side but are not shown here. */}
                  </Td>
                  <Td>{headRow ? formatDate(r.inwardDate) : <GroupRepeat />}</Td>
                  <Td nowrap={false} className="max-w-[120px]">{headRow ? (r.vehicleDetails || <Dash />) : <GroupRepeat />}</Td>
                  <Td nowrap={false} className="max-w-[150px]">
                    {!headRow ? <GroupRepeat /> : <>
                    <div className="font-medium text-navy-700">{docLabel(r.docType)}</div>
                    <div className="text-[10px] text-gray-500">{r.docNumber || <Dash />}</div>
                    {r.documentDate && <div className="text-[10px] text-gray-400" title="Document date">{formatDate(r.documentDate)}</div>}
                    {r.documents?.length ? (
                      <div className="mt-0.5 space-y-0.5">
                        {r.documents.map((d, di) => (
                          <a key={di} href={fileUrl(d.url)} target="_blank" rel="noreferrer" title={d.name || d.label}
                            className="flex items-center gap-1 text-[10px] font-semibold text-navy-600 hover:text-navy-800 max-w-[150px]">
                            <Paperclip size={10} className="flex-shrink-0" /> <span className="truncate">{d.label}</span>
                          </a>
                        ))}
                        {canWrite && (
                          <button onClick={() => onDocs(r)} className="inline-flex items-center gap-1 text-[10px] text-gray-400 hover:text-navy-600">+ manage</button>
                        )}
                      </div>
                    ) : canWrite ? (
                      <button onClick={() => onDocs(r)} className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-gray-400 hover:text-navy-600">
                        <Paperclip size={10} /> add
                      </button>
                    ) : null}
                    </>}
                  </Td>
                  <Td className="font-mono text-[10px] text-navy-700">
                    {headRow ? (r.poNumber || <span className="text-gray-400">Direct</span>) : <GroupRepeat />}
                  </Td>
                  <Td nowrap={false} className="max-w-[140px] font-mono text-[10px] text-navy-700">
                    {headRow ? (r.prNumbers || <Dash />) : <GroupRepeat />}
                  </Td>
                  <Td nowrap={false} className="min-w-[160px] max-w-[220px]">
                    <div className="text-navy-800 line-clamp-2" title={r.itemDescription || ''}>{r.itemDescription || <Dash />}</div>
                    {r.product && <div className="text-[10px] text-gray-400 mt-0.5">{r.product.materialCode || r.product.sku}</div>}
                    {r.materialType && <div className="text-[10px] text-gray-500 mt-0.5">{r.materialType}</div>}
                  </Td>
                  <Td className="font-semibold text-navy-800">{r.qtyReceived != null ? `${fmtQty(r.qtyReceived)} ${r.uom || ''}` : <Dash />}</Td>
                  <Td nowrap={false} className="max-w-[150px]">{headRow ? (r.supplierName || <Dash />) : <GroupRepeat />}</Td>
                  <Td nowrap={false} className="max-w-[150px]"><span className="text-gray-600 line-clamp-2" title={r.purpose || ''}>{r.purpose || <Dash />}</span></Td>
                  <Td className="font-mono text-[10px] text-amber-800">{r.batchNo || <Dash />}</Td>
                  <Td>
                    {r.dateOfExpiry ? formatDate(r.dateOfExpiry) : <Dash />}
                    {r.manufacturingDate && <div className="text-[10px] text-gray-400" title="Manufacturing date">Mfg {formatDate(r.manufacturingDate)}</div>}
                  </Td>
                  <Td groupEnd nowrap={false} className="max-w-[180px]">
                    {r.issuedToLabel ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-navy-100 text-navy-700">
                        <Building2 size={10} />{r.issuedToLabel}
                      </span>
                    ) : r.issuedToDept ? (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-violet-50 text-violet-700">{r.issuedToDept}</span>
                    ) : <Dash />}
                    {r.indenterName && !String(r.issuedToLabel || '').includes(r.indenterName) && (
                      <div className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-gray-500" title={`Indenter: ${r.indenterName}`}>
                        <UserRound size={9} /> {r.indenterName}
                      </div>
                    )}
                  </Td>
                  {/* QC / Review */}
                  <Td nowrap={false} className="max-w-[200px]">
                    <Pill tone={r.status === 'QC_DONE' && r.qcResult ? RESULT_TONE[r.qcResult] : meta.tone}>
                      {r.status === 'QC_DONE' && r.qcResult ? `QC ${r.qcResult}` : meta.label}
                    </Pill>
                    {/* Filed but unsigned: show the result the operator recorded so
                        QC can see what it is being asked to approve, clearly marked
                        as not yet final. */}
                    {r.status === 'QC_PENDING_APPROVAL' && (
                      <div className="mt-0.5 space-y-0.5">
                        {r.qcResult && (
                          <div className="text-[10px] font-semibold text-amber-800">
                            Filed: {r.qcResult} - not final until QC approves
                          </div>
                        )}
                        <div className="text-[10px] text-amber-700 inline-flex items-center gap-1">
                          <ShieldCheck size={10} /> Stores cannot inward this lot yet
                        </div>
                      </div>
                    )}
                    {/* Sent back by QC - the operator needs to see why before
                        taking the lot up again. */}
                    {r.status === 'QC_REQUESTED' && r.qcApprovalRemark && (r.qcRound || 1) > 1 && (
                      <div className="text-[10px] text-rose-700 mt-0.5 line-clamp-2" title={r.qcApprovalRemark}>
                        ↩ Sent back: {r.qcApprovalRemark}
                      </div>
                    )}
                    {/* Signed off - who approved an operator's inspection. */}
                    {r.qcApprovedBy && (
                      <div className="text-[10px] text-emerald-700 mt-0.5 font-semibold inline-flex items-center gap-1" title={r.qcApprovalRemark || ''}>
                        <ShieldCheck size={10} /> Approved by {reviewerLabel(r.qcApprovedBy)}
                      </div>
                    )}
                    {/* Inspection waived - who cleared it and why. */}
                    {r.qcWaived && (
                      <div className="text-[10px] text-violet-700 mt-0.5 font-semibold inline-flex items-start gap-1" title={r.qcWaivedReason || ''}>
                        <ShieldCheck size={10} className="mt-px shrink-0" />
                        <span>No QC needed{r.qcWaivedBy ? ` - ${reviewerLabel(r.qcWaivedBy)}` : ''}</span>
                      </div>
                    )}
                    {r.qcWaived && r.qcWaivedReason && (
                      <div className="text-[10px] text-gray-600 mt-0.5 line-clamp-2" title={r.qcWaivedReason}>“{r.qcWaivedReason}”</div>
                    )}
                    {/* Tools & Fixtures inwarded to the unit before QC - QC still pending. */}
                    {r.qcPending && (
                      <div className="text-[10px] text-amber-700 mt-0.5 font-semibold inline-flex items-center gap-1">
                        <Wrench size={10} /> QC pending (inwarded)
                      </div>
                    )}
                    {/* Inwarded T&F whose deferred QC failed - flagged, stock not removed. */}
                    {r.inwardedAt && r.qcResult === 'FAILED' && (
                      <div className="text-[10px] text-red-700 mt-0.5 font-semibold inline-flex items-center gap-1">
                        <AlertTriangle size={10} /> QC failed (post-inward)
                      </div>
                    )}
                    {/* Non-T&F material held until its master data is added. */}
                    {r.masterDataPending && (
                      <div className="text-[10px] text-amber-700 mt-0.5 font-semibold inline-flex items-center gap-1" title="A unit head or QC must add this material's master data before it can be inwarded.">
                        <AlertTriangle size={10} /> On hold - master data pending
                      </div>
                    )}
                    {r.qcReportNo && <div className="text-[10px] text-gray-500 mt-0.5 font-mono" title="Inward Inspection No.">{r.qcReportNo}</div>}
                    {r.qtyAccepted != null && (
                      <div className="text-[10px] text-gray-500">Acc {fmtQty(r.qtyAccepted)}{r.qtyRejected ? ` · Rej ${fmtQty(r.qtyRejected)}` : ''}</div>
                    )}
                    {r.status === 'ON_HOLD' && r.qtyHeld != null && (
                      <div className="text-[10px] text-rose-600">Held {fmtQty(r.qtyHeld)}{r.uom ? ` ${r.uom}` : ''}</div>
                    )}
                    {r.status === 'ON_HOLD' && r.holdReason && (
                      <div className="text-[10px] text-rose-700 mt-0.5 line-clamp-2" title={r.holdReason}>⚠ {r.holdReason}</div>
                    )}
                    {r.qcReportRemark && (
                      <div className="text-[10px] text-gray-600 mt-0.5 line-clamp-2" title={r.qcReportRemark}>“{r.qcReportRemark}”</div>
                    )}
                    {r.qcReviewer && <div className="text-[10px] text-gray-400 mt-0.5">by {reviewerLabel(r.qcReviewer)}</div>}
                    {(r.status === 'QC_DONE' || r.status === 'QC_PENDING_APPROVAL' || r.status === 'INWARDED' || r.status === 'ON_HOLD') && r.qcResult && (
                      <button onClick={() => onViewReport(r)} className="mt-1 inline-flex items-center gap-1 text-[10px] font-semibold text-navy-600 hover:text-navy-800">
                        <FileSearch size={11} /> View report
                      </button>
                    )}
                  </Td>
                  {/* MIV numbers (auto) */}
                  <Td nowrap={false} className="max-w-[170px]">
                    <MivCell mivs={r.mivs} uom={r.uom} />
                  </Td>
                  {/* Action */}
                  {(canEdit || isQC || canWaiveQc || canApproveQc) && (
                    <Td>
                      <div className="flex flex-col gap-1 items-start">
                        {canWrite && r.status === 'DRAFT' && (
                          <>
                            {/* Hand Tools / Machinery: no QC at all - inward straight to store / unit. */}
                            {(r.isHandTools || r.isMachinery) && (
                              <ActBtn tone="green" busy={busy} onClick={() => onInward(r)}><ArrowDownToLine size={11} /> Inward (no QC)</ActBtn>
                            )}
                            {/* Tools & Fixtures fast-path: straight to the unit, QC later. */}
                            {r.isToolsAndFixtures && (
                              <ActBtn tone="green" busy={busy} onClick={() => onInward(r)}><ArrowDownToLine size={11} /> Inward to unit (QC later)</ActBtn>
                            )}
                            {/* Hand Tools / Machinery skip QC entirely; everything else can be sent to QC. */}
                            {!r.isHandTools && !r.isMachinery && (
                              <ActBtn tone="amber" busy={busy} onClick={() => onRequestQc(r)}><FlaskConical size={11} /> Request QC</ActBtn>
                            )}
                            <IconBtn title="Delete" danger onClick={() => onDelete(r)}><Trash2 size={12} /></IconBtn>
                          </>
                        )}
                        {isQC && r.status === 'QC_REQUESTED' && (
                          <ActBtn tone="blue" busy={busy} onClick={() => onTakeReview(r)}><ClipboardCheck size={11} /> Take Review</ActBtn>
                        )}
                        {isQC && r.status === 'QC_IN_REVIEW' && (
                          <ActBtn tone="blue" busy={busy} onClick={() => onContinueReview(r)}><ClipboardCheck size={11} /> Continue</ActBtn>
                        )}
                        {/* Inspection filed by an Inward QC / In-Process QC operator:
                            QC signs it off (or sends it back) before Stores sees it. */}
                        {r.status === 'QC_PENDING_APPROVAL' && (
                          canApproveQc
                            ? (
                              <ActBtn tone="amber" busy={busy} onClick={() => onApproveReview(r)}>
                                <ShieldCheck size={11} /> Approve / Send back
                              </ActBtn>
                            )
                            : <Pill tone="amber">Awaiting QC approval</Pill>
                        )}
                        {/* Waive the inspection. Open to QC, the concerned unit manager and
                            Admin while no QC outcome has been filed yet. Hand Tools /
                            Machinery never enter QC, so there is nothing to waive there. */}
                        {canWaiveQc && !r.inwardedAt && !r.isHandTools && !r.isMachinery
                          && ['DRAFT', 'QC_REQUESTED', 'QC_IN_REVIEW'].includes(r.status) && (
                          <ActBtn tone="violet" busy={busy} onClick={() => onWaiveQc(r)}>
                            <ShieldCheck size={11} /> QC Not Required
                          </ActBtn>
                        )}
                        {canWrite && (r.status === 'QC_DONE' || r.status === 'QC_NOT_REQUIRED') && r.qcResult !== 'FAILED' && !r.inwardedAt && (
                          r.masterDataPending
                            ? <Pill tone="amber">Master data pending</Pill>
                            : (
                              <ActBtn tone="green" busy={busy} onClick={() => onInward(r)}>
                                <ArrowDownToLine size={11} /> Inward{r.status === 'QC_NOT_REQUIRED' ? ' (no QC)' : ''}
                              </ActBtn>
                            )
                        )}
                        {/* The waiver is reversible - Stores can still put the lot through QC. */}
                        {canWrite && r.status === 'QC_NOT_REQUIRED' && !r.inwardedAt && (
                          <ActBtn tone="amber" busy={busy} onClick={() => onRequestQc(r)}><FlaskConical size={11} /> Send to QC anyway</ActBtn>
                        )}
                        {canWrite && r.status === 'ON_HOLD' && (
                          <ActBtn tone="amber" busy={busy} onClick={() => onResend(r)}><Send size={11} /> Resend to QC</ActBtn>
                        )}
                        {r.status === 'QC_DONE' && r.qcResult === 'FAILED' && (
                          <>
                            {!r.inwardedAt && <Pill tone="red">Rejected (NCR)</Pill>}
                            {r.ncrDocUrl && (
                              <a href={fileUrl(r.ncrDocUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[10px] font-semibold text-rose-700 hover:text-rose-900">
                                <FileWarning size={11} /> View NCR
                              </a>
                            )}
                            {!r.inwardedAt && r.replacedByInward && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700" title={`Replacement: ${r.replacedByInward.mirNo}`}>
                                <Repeat size={11} /> Replaced → {r.replacedByInward.mirNo}
                              </span>
                            )}
                            {!r.inwardedAt && !r.replacedByInward && canWrite && (
                              <ActBtn tone="green" busy={busy} onClick={() => onReplace(r)}><Repeat size={11} /> Add replacement</ActBtn>
                            )}
                            {canWrite && !r.replacedByInward && (
                              <ActBtn tone="amber" busy={busy} onClick={() => onResend(r)}><Send size={11} /> Re-inspect</ActBtn>
                            )}
                          </>
                        )}
                        {/* Deferred T&F: inwarded to the unit, QC still to be done. */}
                        {canWrite && r.status === 'INWARDED' && r.qcPending && (
                          <ActBtn tone="amber" busy={busy} onClick={() => onRequestQc(r)}><FlaskConical size={11} /> Request QC</ActBtn>
                        )}
                        {r.inwardedAt && !r.qcPending && r.qcResult !== 'FAILED' && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-green-700 font-semibold"><CheckCircle2 size={12} /> Done</span>
                        )}
                        {/* Edit metadata (vehicle / document / PO no. / item name / assign-to).
                            Available to Stores + unit managers on any not-yet-inwarded row. */}
                        {canEdit && r.status !== 'INWARDED' && (
                          <IconBtn title="Edit" onClick={() => onEdit(r)}><Pencil size={12} /></IconBtn>
                        )}
                      </div>
                    </Td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// Assign-to picker for direct / cash purchases. Stores chooses the unit or
// owner department the material is reserved for. PO rows don't use this - they
// inherit the assignment from the PR.
//
// The choice is mandatory (the server refuses an unassigned hand-entered row):
// nothing typed in by hand has a PR to inherit an owner from, and material left
// in the general pool never showed up against the unit that actually consumed it.
//
// Cash purchases may also go to Central Stores: common stock nobody owns, which
// any unit or department can draw on an MIV. Not offered for an existing PO
// typed in by hand - that still has a real owner.
const CENTRAL_STORES_LABEL = 'Central Stores';
function AssignToSelect({ units, value, onChange, className, allowCentral = false }) {
  return (
    <Select label="Assign to *" value={value} onChange={(e) => onChange(e.target.value)} className={className}>
      <option value="">- Select the unit / department -</option>
      {allowCentral && (
        <optgroup label="Stores">
          <option value="central">Central Stores (common stock - anyone can use)</option>
        </optgroup>
      )}
      {units.length > 0 && (
        <optgroup label="Units">
          {units.map((u) => <option key={u.id} value={`unit:${u.id}`}>{u.name} ({u.code})</option>)}
        </optgroup>
      )}
      <optgroup label="Departments">
        {ASSIGN_DEPTS.map((d) => <option key={d} value={`dept:${d}`}>{d}</option>)}
      </optgroup>
    </Select>
  );
}

// A blank cash-purchase item row. `key` is a stable client id for React lists.
let cashItemSeq = 0;
const newCashItem = () => ({
  key: `ci-${++cashItemSeq}`,
  // Every item is a Master Data pick. Stores used to be able to type a brand-new
  // item here and the catalogue entry was minted at inward; that is closed -
  // new materials are added by Admin / QC / a unit manager first.
  productId: '',
  productSearch: '',
  itemDescription: '',
  uom: '',
  materialType: '',
  qtyReceived: '',
  // Set when the row was created by ticking a line on a cash-purchase PR. It is
  // what lets the server settle that one line instead of the whole PR.
  purchaseRequestItemId: null,
  batchNo: '',
  manufacturingDate: '',
  dateOfExpiry: '',
});

// ────────────────────────────────────────────────────────────────────
// New / Edit inward entry
// ────────────────────────────────────────────────────────────────────
function NewInwardModal({ editRow, onClose, onSaved }) {
  const isEdit = !!editRow;
  const [pos, setPos] = useState([]);
  const [cashPrs, setCashPrs] = useState([]);
  const [cashPrId, setCashPrId] = useState('');
  const [products, setProducts] = useState([]);
  // Editing a direct row: which Master Data material it names. The description,
  // UOM and product type all follow from this - none of them is free text.
  const [editProductId, setEditProductId] = useState(editRow?.productId || '');
  const [editProductSearch, setEditProductSearch] = useState('');
  const [units, setUnits] = useState([]);
  // Direct / cash entries: where Stores assigns the material. Encoded as
  // "unit:<id>" / "dept:<name>" / "" (general pool).
  const [assignTo, setAssignTo] = useState(
    editRow?.issuedToUnitId ? `unit:${editRow.issuedToUnitId}`
      : editRow?.issuedToDept ? `dept:${editRow.issuedToDept}`
        : editRow?.issuedToLabel === CENTRAL_STORES_LABEL ? 'central' : '',
  );
  const [poId, setPoId] = useState('');
  // Multi-line PO receipt: sel[poItemId] = { qty, batchNo, dateOfExpiry }. A key's
  // presence means the line is ticked for this delivery.
  const [sel, setSel] = useState({});
  // Cash purchase: a list of items from the same supplier under one shared MIR
  // number. Each item is an existing product (linked) or a brand-new item
  // (free-text), with its own type / qty / batch / dates.
  const [items, setItems] = useState([newCashItem()]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [f, setF] = useState({
    // Receipt date. Defaults to today; Stores can back-date a receipt that
    // physically arrived earlier (the server then gives it a letter-suffixed MIR,
    // e.g. 10A, in that day's sequence). Not editable once created.
    inwardDate: editRow?.inwardDate ? String(editRow.inwardDate).slice(0, 10) : new Date().toISOString().slice(0, 10),
    vehicleDetails: editRow?.vehicleDetails || '',
    docType: editRow?.docType || 'INVOICE',
    docNumber: editRow?.docNumber || '',
    manualPoNumber: editRow?.manualPoNumber || '',
    prNumbers: editRow?.prNumbers || '',
    documentDate: editRow?.documentDate ? String(editRow.documentDate).slice(0, 10) : '',
    itemDescription: editRow?.itemDescription || '',
    uom: editRow?.uom || '',
    materialType: editRow?.materialType || '',
    supplierName: editRow?.supplierName || '',
    qtyReceived: editRow?.qtyReceived ?? '',
    batchNo: editRow?.batchNo || '',
    dateOfExpiry: editRow?.dateOfExpiry ? String(editRow.dateOfExpiry).slice(0, 10) : '',
    manufacturingDate: editRow?.manufacturingDate ? String(editRow.manufacturingDate).slice(0, 10) : '',
    purpose: editRow?.purpose || '',
  });
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));

  // The "RAPS Purchase Order" picker drives everything. Options: "Cash Purchase"
  // (poId === 'CASH'), "Existing PO - not in system" (poId === 'MANUAL_PO'), then
  // the real, system POs. No separate toggle.
  //
  // A real PO row carries a purchaseOrderId; a manual PO row only a typed
  // manualPoNumber (an existing PO not yet entered during rollout). Both manual
  // POs and cash purchases record items free-text with a Stores-chosen assign-to.
  const isManualPo = isEdit ? (!editRow.purchaseOrderId && !!editRow.manualPoNumber) : poId === 'MANUAL_PO';
  const isCash = isEdit ? (!editRow.purchaseOrderId && !editRow.manualPoNumber) : poId === 'CASH';
  const isPo = isEdit ? !!editRow.purchaseOrderId : (!!poId && poId !== 'CASH' && poId !== 'MANUAL_PO');
  // Cash + manual-PO share the same free-text, multi-item format.
  const isCashLike = isCash || isManualPo;
  // Direct/cash/manual-PO rows let Stores pick the assign-to (real PO rows derive
  // it from the PR).
  const isDirect = isCashLike;
  // From-(real)-PO receipts are per-line (a delivery carries several lines, each batched).
  const perLine = !isEdit && isPo;

  // POs for the picker - always load so the dropdown's list is ready.
  useEffect(() => {
    if (isEdit) return;
    api.get('/material-inward/active-pos').then(({ data }) => setPos(data.orders || [])).catch(() => setPos([]));
  }, [isEdit]);

  // Cash purchase PRs - load when Cash Purchase is selected.
  useEffect(() => {
    if (isEdit || !isCash) return;
    api.get('/material-inward/cash-purchase-prs').then(({ data }) => setCashPrs(data.prs || [])).catch(() => setCashPrs([]));
  }, [isCash, isEdit]);

  // Products for cash / manual-PO product linking. Also needed when editing a
  // direct row - its material is re-picked from Master Data, never re-typed.
  useEffect(() => {
    if (!isCashLike && !(isEdit && isDirect)) return;
    api.get('/products', { params: { limit: 'all' } }).then(({ data }) => setProducts(data.products || [])).catch(() => setProducts([]));
  }, [isCashLike, isEdit, isDirect]);

  // Units for the cash "assign to" picker (also needed when editing a direct row).
  useEffect(() => {
    if (!isDirect) return;
    api.get('/units').then(({ data }) => setUnits(Array.isArray(data) ? data : (data.units || []))).catch(() => setUnits([]));
  }, [isDirect]);

  const po = pos.find((p) => p.id === poId);
  // Server counts everything already entered in the MIR register (pending QC
  // included), so a delivery already logged isn't offered again.
  const remainingOf = (it) => (it.remainingQty != null
    ? it.remainingQty
    : (it.quantity || 0) - (it.enteredQty ?? it.receivedQty ?? 0));
  const toggleLine = (it) => setSel((prev) => {
    const next = { ...prev };
    if (next[it.id]) { delete next[it.id]; return next; }
    const rem = remainingOf(it);
    next[it.id] = { qty: rem > 0 ? String(rem) : '', batchNo: '', dateOfExpiry: '', manufacturingDate: '' };
    return next;
  });
  const setLine = (id, k, v) => setSel((prev) => ({ ...prev, [id]: { ...prev[id], [k]: v } }));
  const selectedCount = Object.keys(sel).length;

  // ── Cash-purchase item list (multi-item) ──
  const addItem = () => setItems((p) => [...p, newCashItem()]);
  const removeItem = (key) => setItems((p) => (p.length > 1 ? p.filter((it) => it.key !== key) : p));
  const patchItem = (key, patch) => setItems((p) => p.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  // Pick an existing product → fill description / UOM / type from the master.
  // Changing the material on a row breaks its tie to the PR line it was ticked
  // from - otherwise this row would settle (and credit) a line for a different
  // material. Clearing the link makes it a plain cash line again; re-tick the
  // right PR line to re-link it.
  const pickProductFor = (key, p) => patchItem(key, {
    productId: p.id,
    productSearch: '',
    itemDescription: p.name,
    uom: p.unit || '',
    materialType: p.category || '',
    purchaseRequestItemId: null,
  });
  // Any words in any order, ignoring case / spaces (utils/smartSearch).
  const matchProducts = (q) => (q && q.trim()
    ? products.filter((p) => matchesSearch(q, productSearchFields(p)))
    : []);

  const submit = async () => {
    setError('');
    if (!isEdit && !poId) return setError('Select a Purchase Order or Cash Purchase.');
    if (perLine) {
      if (!poId) return setError('Pick a PO.');
      const lines = Object.entries(sel);
      if (!lines.length) return setError('Tick at least one material line.');
      for (const [id, v] of lines) {
        if (!v.qty || Number(v.qty) <= 0) {
          const it = po?.items.find((x) => x.id === id);
          return setError(`Enter a received quantity for ${it?.productName || 'each ticked line'}.`);
        }
      }
    } else if (!isEdit && isCashLike) {
      // Existing PO not in the system → the typed PO number is required.
      if (isManualPo && !f.manualPoNumber.trim()) return setError('Enter the existing PO number.');
      // Nothing hand-entered carries a system PR, so Stores names it here.
      if (!f.prNumbers.trim()) return setError('Enter the PR number this material was bought against.');
      // Multi-item cash / manual-PO - every item must be complete.
      for (const it of items) {
        // Master Data pick only - no free-text items on the register.
        if (!it.productId) return setError('Pick each item from Master Data (or remove the empty row). New materials are added by Admin, QC or a unit manager.');
        if (!it.qtyReceived || Number(it.qtyReceived) <= 0) return setError(`Enter the received quantity for ${it.itemDescription || 'each item'}.`);
      }
    }
    // Form-level qty only applies when editing a DRAFT row (new entries are
    // per-line for POs and per-item for cash; past-draft rows lock the qty).
    if (isEdit && editRow.status === 'DRAFT' && (!f.qtyReceived || Number(f.qtyReceived) <= 0)) {
      return setError('Enter the received quantity.');
    }
    // Hand-entered material (cash purchase / an existing PO typed in) has no PR
    // to inherit an owner from, so Stores must name one. The server refuses an
    // unassigned row too - this just says so before the round trip.
    if (isDirect && !assignTo) {
      return setError('Choose who this material is for - pick the unit or owner department under "Assign to".');
    }
    // Same for the requisition behind it - mandatory on every hand-entered row.
    if (isDirect && !f.prNumbers.trim()) {
      return setError('Enter the PR number this material was bought against.');
    }
    // The material is a Master Data pick. A legacy row that was typed in as free
    // text has to be linked to a catalogue material before it will save.
    if (isEdit && isDirect && !editProductId) {
      return setError('Pick the material from Master Data. New materials are added by Admin, QC or a unit manager.');
    }
    // Decode the assign-to picker into the unit / dept the server resolves.
    const issuedToUnitId = assignTo.startsWith('unit:') ? assignTo.slice(5) : null;
    const issuedToDept = assignTo.startsWith('dept:') ? assignTo.slice(5) : null;
    const issuedToCentral = assignTo === 'central';
    if (issuedToCentral && isManualPo) {
      return setError('Central Stores is only for cash purchases - an existing PO must be assigned to its unit or department.');
    }
    setSaving(true);
    try {
      if (isEdit) {
        await api.patch(`/material-inward/${editRow.id}`, {
          vehicleDetails: f.vehicleDetails, docType: f.docType, docNumber: f.docNumber,
          documentDate: f.documentDate || null,
          qtyReceived: f.qtyReceived, batchNo: f.batchNo, dateOfExpiry: f.dateOfExpiry || null,
          manufacturingDate: f.manufacturingDate || null,
          purpose: f.purpose,
          // Real (system) PO rows derive their item/assign-to from the PR - locked.
          // Cash + manual-PO rows stay editable; the PO number is free to set or
          // clear (typing one turns a cash row into an existing-PO entry;
          // clearing it makes it a cash purchase again). The material itself is a
          // Master Data pick - the server stamps name / UOM / type from it, so
          // none of those three is sent.
          ...(editRow.purchaseOrderId ? {} : {
            productId: editProductId,
            supplierName: f.supplierName, issuedToUnitId, issuedToDept, issuedToCentral,
            manualPoNumber: f.manualPoNumber.trim() || null,
            prNumbers: f.prNumbers.trim(),
          }),
        });
      } else if (perLine) {
        // One delivery → many lines → one MIR row each (server assigns lots).
        await api.post('/material-inward/bulk', {
          purchaseOrderId: poId,
          inwardDate: f.inwardDate || null,
          vehicleDetails: f.vehicleDetails,
          docType: f.docType,
          docNumber: f.docNumber,
          documentDate: f.documentDate || null,
          purpose: f.purpose,
          lines: Object.entries(sel).map(([poItemId, v]) => ({
            purchaseOrderItemId: poItemId,
            qtyReceived: v.qty,
            batchNo: v.batchNo,
            dateOfExpiry: v.dateOfExpiry || null,
            manufacturingDate: v.manufacturingDate || null,
          })),
        });
      } else {
        // Cash purchase / manual PO - one or several items from the same supplier,
        // all under a single shared MIR number (one register row per item). A
        // manual-PO entry also carries the typed PO number.
        await api.post('/material-inward/cash-bulk', {
          inwardDate: f.inwardDate || null,
          vehicleDetails: f.vehicleDetails,
          // Pure cash entries default an invoice doc-type to Cash Purchase; a
          // manual PO keeps the chosen doc-type (usually an invoice / DC).
          docType: isManualPo ? f.docType : (f.docType === 'INVOICE' ? 'CASH_PURCHASE' : f.docType),
          manualPoNumber: isManualPo ? f.manualPoNumber.trim() : null,
          // Required on cash purchases too, not just manual POs.
          prNumbers: f.prNumbers.trim(),
          docNumber: f.docNumber,
          documentDate: f.documentDate || null,
          purpose: f.purpose,
          supplierName: f.supplierName,
          // Stores-chosen assignment (unit / owner dept / general pool), shared.
          issuedToUnitId,
          issuedToDept,
          issuedToCentral,
          // Link to a cash purchase PR if selected.
          cashPurchaseRequestId: isCash && cashPrId ? cashPrId : null,
          items: items.map((it) => ({
            // The server stamps name / UOM / category from the Master Data entry;
            // itemDescription rides along only so its errors can name the line.
            productId: it.productId,
            itemDescription: it.itemDescription,
            qtyReceived: it.qtyReceived,
            batchNo: it.batchNo,
            manufacturingDate: it.manufacturingDate || null,
            dateOfExpiry: it.dateOfExpiry || null,
            // Which PR line this row settles. Only the ticked lines close; the
            // rest of the PR stays open on its normal route.
            purchaseRequestItemId: it.purchaseRequestItemId || null,
          })),
        });
      }
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to save');
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={isEdit ? `Edit ${editRow.mirNo}` : 'New Inward Entry'} size="xl">
      <div className="space-y-6">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        {/* Source - one picker drives everything. First option is "Cash Purchase";
            the rest are active POs. Picking Cash shows the cash-purchase format;
            picking a PO shows its material lines. */}
        {!isEdit && (
          <FormBlock title="Source">
            <Select label="RAPS Purchase Order *" value={poId}
              onChange={(e) => { const v = e.target.value; setPoId(v); setSel({}); setCashPrId(''); set('docType', v === 'CASH' ? 'CASH_PURCHASE' : 'INVOICE'); }}>
              <option value="">Select…</option>
              <option value="CASH">Cash Purchase</option>
              <option value="MANUAL_PO">Existing PO - not in the system (enter manually)</option>
              {pos.map((p) => <option key={p.id} value={p.id}>{p.orderNumber} - {p.supplierName} {p.isUnion ? '(UNION)' : ''}</option>)}
            </Select>

            {/* From PO - info + the material lines that arrived. */}
            {isPo && po && (
              <>
                <div className="text-[11px] bg-navy-50 border border-navy-100 rounded-md p-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div><span className="text-gray-500">Supplier:</span> {po.supplierName}</div>
                  <div><span className="text-gray-500">PR:</span> {po.prNumbers || '-'}</div>
                  <div><span className="text-gray-500">Issued to:</span> {po.issuedToLabel || po.issuedToDept || '-'}</div>
                  <div><span className="text-gray-500">Indenter:</span> {po.indenterName || '-'}</div>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-[13px] font-semibold text-navy-700">Material lines received *</label>
                    <span className="text-[11px] text-navy-500">{selectedCount} of {po.items.length} ticked</span>
                  </div>
                  <div className="border border-gray-200 rounded-lg divide-y divide-gray-100 max-h-[320px] overflow-y-auto">
                    {po.items.map((it) => {
                      const checked = !!sel[it.id];
                      const v = sel[it.id] || {};
                      const rem = remainingOf(it);
                      return (
                        <div key={it.id} className={`p-2.5 ${checked ? 'bg-navy-50/50' : ''}`}>
                          <label className="flex items-start gap-2 cursor-pointer">
                            <input type="checkbox" className="mt-0.5" checked={checked} onChange={() => toggleLine(it)} />
                            <div className="min-w-0 flex-1">
                              <div className="text-[13px] font-medium text-navy-800">{it.productName}</div>
                              <div className="text-[11px] text-gray-500">
                                Ordered {fmtQty(it.quantity)} {it.productUnit} · Already entered {fmtQty(it.enteredQty ?? it.receivedQty ?? 0)} · <span className={rem > 0 ? 'text-emerald-600 font-semibold' : 'text-gray-400'}>Remaining {fmtQty(rem)}</span>
                              </div>
                              {it.issuedToLabel && (
                                <div className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-semibold text-navy-600">
                                  <Building2 size={10} /> → {it.issuedToLabel}
                                  {it.unitAllocations?.length > 1 && <span className="text-amber-600">(auto-split)</span>}
                                </div>
                              )}
                            </div>
                          </label>
                          {checked && (
                            <div className="mt-2 ml-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                              <Input label="Qty received *" type="number" min="0" step="any" value={v.qty} onChange={(e) => setLine(it.id, 'qty', e.target.value)} />
                              <Input label="Batch no." value={v.batchNo} onChange={(e) => setLine(it.id, 'batchNo', e.target.value)} />
                              <Input label="Mfg date" type="date" value={v.manufacturingDate} onChange={(e) => setLine(it.id, 'manufacturingDate', e.target.value)} />
                              <Input label="Expiry" type="date" value={v.dateOfExpiry} onChange={(e) => setLine(it.id, 'dateOfExpiry', e.target.value)} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <p className="mt-1 text-[11px] text-gray-400">Each ticked line becomes its own MIR row (lot) with its own QC track. A line can be received in batches across several deliveries - just record the part that arrived.</p>
                </div>
              </>
            )}

            {/* Cash Purchase / Manual PO - a shared supplier + one or more items,
                all under a single MIR number. Each item is an existing product or a
                new item. A manual PO additionally records the typed PO number. */}
            {isCashLike && (
              <div className="space-y-4 pt-1">
                {/* Cash Purchase PR selector - shown only for pure cash purchases. */}
                {isCash && (
                  <div className="space-y-2">
                    <Select
                      label="Against a Cash Purchase PR (optional)"
                      value={cashPrId}
                      onChange={(e) => {
                        const v = e.target.value;
                        setCashPrId(v);
                        if (v) {
                          const pr = cashPrs.find((p) => p.id === v);
                          if (pr?.unit?.id) setAssignTo(`unit:${pr.unit.id}`);
                          // The PR number is a required field on a manual entry -
                          // fill it from the PR that was just linked.
                          if (pr?.requestNumber) set('prNumbers', pr.requestNumber);
                        }
                      }}
                    >
                      <option value="">- No linked PR (unplanned cash purchase) -</option>
                      {cashPrs.map((pr) => (
                        <option key={pr.id} value={pr.id}>
                          {pr.requestNumber} - {pr.manager?.name}{pr.unit ? ` (${pr.unit.code || pr.unit.name})` : ''} - {pr.items?.length} item{pr.items?.length !== 1 ? 's' : ''}
                        </option>
                      ))}
                    </Select>
                    {cashPrId && (() => {
                      const pr = cashPrs.find((p) => p.id === cashPrId);
                      if (!pr) return null;
                      const lines = (pr.items || []).filter((it) => !it.isCancelled);
                      const cashLines = lines.filter((it) => it.isCashLine);
                      const otherLines = lines.filter((it) => !it.isCashLine);
                      const isTicked = (it) => items.some((row) => row.purchaseRequestItemId === it.id);

                      // Ticking a line adds it as a receipt row, pre-filled from the
                      // PR. Unticking removes that row again.
                      const toggleLine = (it) => {
                        setItems((rows) => {
                          if (rows.some((r) => r.purchaseRequestItemId === it.id)) {
                            const left = rows.filter((r) => r.purchaseRequestItemId !== it.id);
                            return left.length ? left : [newCashItem()];
                          }
                          const row = {
                            ...newCashItem(),
                            productId: it.productId || '',
                            itemDescription: it.productName,
                            uom: it.productUnit || '',
                            materialType: it.materialType || '',
                            qtyReceived: String(it.adminApprovedQty ?? it.requestedQty ?? ''),
                            purchaseRequestItemId: it.id,
                          };
                          // Drop only a genuinely blank starter row - a row the
                          // user has already begun filling in must survive.
                          const kept = rows.filter((r) => r.productId || r.purchaseRequestItemId
                            || (r.itemDescription || '').trim() || String(r.qtyReceived || '').trim());
                          return [...kept, row];
                        });
                      };

                      return (
                        <div className="text-[11px] bg-orange-50 border border-orange-200 rounded-md p-2 space-y-2">
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            <div><span className="text-gray-500">PR #:</span> <span className="font-medium">{pr.requestNumber}</span></div>
                            <div><span className="text-gray-500">Requester:</span> {pr.manager?.name}</div>
                            {pr.unit && <div><span className="text-gray-500">Unit:</span> {pr.unit.name}</div>}
                          </div>

                          <div>
                            <div className="text-gray-700 font-semibold mb-1">
                              Tick the lines you are receiving now
                            </div>
                            {cashLines.length === 0 ? (
                              <p className="text-amber-800">
                                No line on this PR is marked for cash purchase yet. Purchase has to mark which
                                lines are being bought over the counter first.
                              </p>
                            ) : (
                              <table className="w-full text-[11px]">
                                <thead><tr className="border-b border-orange-200">
                                  <th className="py-0.5 w-6"></th>
                                  <th className="text-left py-0.5 font-medium text-gray-600">Item</th>
                                  <th className="text-left py-0.5 font-medium text-gray-600">Qty</th>
                                  <th className="text-left py-0.5 font-medium text-gray-600">State</th>
                                </tr></thead>
                                <tbody>
                                  {cashLines.map((it) => (
                                    <tr key={it.id} className="border-b border-orange-100 last:border-0">
                                      <td className="py-1">
                                        <input
                                          type="checkbox"
                                          disabled={it.isReceived}
                                          checked={isTicked(it)}
                                          onChange={() => toggleLine(it)}
                                        />
                                      </td>
                                      <td className="py-1 pr-2">{it.productName}</td>
                                      <td className="py-1">{it.adminApprovedQty ?? it.requestedQty} {it.productUnit}</td>
                                      <td className="py-1">
                                        {it.isReceived
                                          ? <span className="text-green-700 font-semibold">already received</span>
                                          : <span className="text-orange-700">to receive</span>}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            )}
                          </div>

                          {/* The whole point: say out loud what is NOT being closed. */}
                          {otherLines.length > 0 && (
                            <p className="text-gray-600 border-t border-orange-200 pt-1.5">
                              The other <strong>{otherLines.length} line{otherLines.length === 1 ? '' : 's'}</strong> on
                              this PR ({otherLines.slice(0, 3).map((o) => o.productName).join(', ')}
                              {otherLines.length > 3 ? `, +${otherLines.length - 3} more` : ''}) are not part of this
                              cash purchase. They stay open on the normal quotation / PO route and are untouched by
                              this entry.
                            </p>
                          )}
                        </div>
                      );
                    })()}
                    {cashPrs.length === 0 && (
                      <p className="text-[11px] text-gray-400">No pending cash purchase PRs found.</p>
                    )}
                  </div>
                )}
                {isManualPo && (
                  <div className="space-y-2">
                    <Input label="Purchase Order number *" value={f.manualPoNumber}
                      onChange={(e) => set('manualPoNumber', e.target.value)}
                      placeholder="Existing PO number (e.g. RAPS/PO/…)" />
                    <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-2 py-1.5">
                      For a PO that isn’t in the system yet. Type its PO and PR number and record the received items below - the rest of the inward (QC, inward into stock) works exactly as a normal entry.
                    </p>
                  </div>
                )}

                {/* Required on every hand-entered receipt. Nothing typed in here
                    comes from a system PR, so the register would otherwise carry
                    no trace of what authorised the purchase. Linking a Cash
                    Purchase PR above fills this in. */}
                <div className="space-y-1">
                  <Input label="PR number(s) *" value={f.prNumbers}
                    onChange={(e) => set('prNumbers', e.target.value)}
                    placeholder="e.g. RAPS/PR/2026-27/48" />
                  <p className="text-[11px] text-gray-400">
                    Required - the requisition this material was bought against. Separate several with commas.
                  </p>
                </div>
                <Input label="Supplier / Customer" value={f.supplierName} onChange={(e) => set('supplierName', e.target.value)} placeholder="Who supplied it" />

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-[13px] font-semibold text-navy-700">Items *</label>
                    <span className="text-[11px] text-navy-500">{items.length} item{items.length > 1 ? 's' : ''} · one shared MIR no.</span>
                  </div>

                  <div className="space-y-3">
                    {items.map((it, idx) => {
                      const prod = products.find((p) => p.id === it.productId);
                      const matches = matchProducts(it.productSearch);
                      return (
                        <div key={it.key} className="border border-gray-200 rounded-lg p-3 space-y-3 bg-gray-50/60">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-navy-600">Material *</span>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="text-[11px] font-semibold text-navy-400">Item {idx + 1}</span>
                              {items.length > 1 && (
                                <button type="button" onClick={() => removeItem(it.key)} className="text-gray-400 hover:text-rose-600" title="Remove item"><Trash2 size={14} /></button>
                              )}
                            </div>
                          </div>

                          {/* Always a Master Data pick - description, UOM and type
                              come from the catalogue entry, never typed here. */}
                          {(
                            prod ? (
                              <div className="flex items-center justify-between gap-2 px-3 py-2 bg-navy-50 border border-navy-200 rounded-lg">
                                <span className="text-sm text-navy-800">
                                  <strong>{prod.name}</strong> <span className="text-xs text-gray-400">{prod.materialCode || prod.sku}</span>
                                  <span className="text-xs text-gray-500"> · {prod.currentStock} {prod.unit} in stock</span>
                                </span>
                                <button type="button" onClick={() => patchItem(it.key, { productId: '', itemDescription: '', uom: '', materialType: '' })}
                                  className="text-xs text-navy-600 hover:text-navy-800 font-semibold shrink-0">Change</button>
                              </div>
                            ) : (
                              <div>
                                <div className="relative">
                                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                                  <input value={it.productSearch} onChange={(e) => patchItem(it.key, { productSearch: e.target.value })} placeholder="Search product…"
                                    className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-navy-500" />
                                </div>
                                {it.productSearch && (
                                  <div className="mt-1 max-h-36 overflow-y-auto border rounded-md bg-white">
                                    {matches.slice(0, 30).map((p) => (
                                      <div key={p.id} onClick={() => pickProductFor(it.key, p)}
                                        className="flex justify-between px-3 py-1.5 text-sm cursor-pointer hover:bg-navy-50 border-b border-gray-100 last:border-0">
                                        <span>{p.name} <span className="text-xs text-gray-400">{p.materialCode || p.sku}</span></span>
                                        <span className="text-xs text-gray-500">{p.currentStock} {p.unit}</span>
                                      </div>
                                    ))}
                                    {!matches.length && (
                                      <div className="px-3 py-2 text-xs text-gray-400">
                                        No matching material in Master Data. Only materials already in Master Data
                                        can be received - ask Admin, QC or a unit manager to add it first.
                                      </div>
                                    )}
                                  </div>
                                )}
                                <p className="mt-1 text-[11px] text-gray-400">Stock is added to this product on inward. Description, UOM and product type come from its Master Data entry.</p>
                              </div>
                            )
                          )}

                          {/* Receipt details - per item. Product type is shown for
                              reference only; it belongs to the Master Data entry. */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            <Input label="Product type" value={it.materialType || (prod?.category ?? '')} readOnly disabled />
                            <Input label="Qty received *" type="number" min="0" step="any" value={it.qtyReceived} onChange={(e) => patchItem(it.key, { qtyReceived: e.target.value })} />
                            <Input label="Batch no." value={it.batchNo} onChange={(e) => patchItem(it.key, { batchNo: e.target.value })} />
                            <Input label="Mfg date" type="date" value={it.manufacturingDate} onChange={(e) => patchItem(it.key, { manufacturingDate: e.target.value })} />
                            <Input label="Expiry" type="date" value={it.dateOfExpiry} onChange={(e) => patchItem(it.key, { dateOfExpiry: e.target.value })} />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <button type="button" onClick={addItem} className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-navy-600 hover:text-navy-800">
                    <Plus size={14} /> Add another item
                  </button>
                </div>

                <AssignToSelect units={units} value={assignTo} onChange={setAssignTo} allowCentral={isCash} />
                <p className="-mt-1 text-[11px] text-gray-400">Required - pick the unit or department this purchase is for; stock is reserved to it on inward. For a cash purchase Stores keeps as common stock, pick Central Stores - any unit or department can then draw it. A PO receipt inherits this from the requisition, but a cash purchase or an existing PO typed in here has nothing to inherit, so it has to be named. Every item above is recorded under one shared MIR number.</p>
              </div>
            )}
          </FormBlock>
        )}

        {/* Receipt details - the shared vehicle / document header. When editing a
            single row, its qty / batch / dates show here too. New entries record
            those per-line (PO) or per-item (cash) above. */}
        <FormBlock title="Receipt details">
          <div className="space-y-3">
            {/* New entries pick the receipt date (defaults today; back-dating gives
                a letter-suffixed MIR). The date is fixed once created - not shown on edit. */}
            {!isEdit && (
              <div className="space-y-1">
                <Input label="Inward / receipt date *" type="date" value={f.inwardDate} onChange={(e) => set('inwardDate', e.target.value)} />
                <p className="text-[11px] text-gray-400">Defaults to today. Pick an earlier date for material received before - it’ll get a letter-suffixed MIR (e.g. 10A) in that day’s sequence.</p>
              </div>
            )}
            <Input label="Vehicle details" value={f.vehicleDetails} onChange={(e) => set('vehicleDetails', e.target.value)} placeholder="e.g. AP 31 CD 1234" />
            <Select label="Document type" value={f.docType} onChange={(e) => set('docType', e.target.value)}>
              {DOC_TYPES.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </Select>
            <Input label="Document number" value={f.docNumber} onChange={(e) => set('docNumber', e.target.value)} placeholder="Invoice / DC / GP no." />
            <Input label="Document date" type="date" value={f.documentDate} onChange={(e) => set('documentDate', e.target.value)} />
            {/* Item identity / PO ref / assignment - editable when the row isn't a
                real (system) PO. Available on edit for any not-yet-inwarded row. */}
            {isEdit && isDirect && (
              <>
                <div className="space-y-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <Input label="PO number (existing PO, not in system)" value={f.manualPoNumber} onChange={(e) => set('manualPoNumber', e.target.value)} placeholder="Leave blank for a cash purchase" />
                    <Input label="PR number(s) *" value={f.prNumbers} onChange={(e) => set('prNumbers', e.target.value)} placeholder="e.g. RAPS/PR/2026-27/48" />
                  </div>
                  <p className="text-[11px] text-gray-400">Type a PO number to log this as an existing PO (one not yet in the system). Leave it blank to keep it a cash purchase. The PR number is required either way.</p>
                </div>
                {/* Material - a Master Data pick, not free text. Its name, UOM and
                    product type are taken from the catalogue entry on save. */}
                <div className="space-y-1">
                  <span className="block text-[13px] font-semibold text-navy-700">Material *</span>
                  {(() => {
                    const chosen = products.find((p) => p.id === editProductId);
                    if (chosen) {
                      return (
                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-navy-50 border border-navy-200 rounded-lg">
                          <span className="text-sm text-navy-800">
                            <strong>{chosen.name}</strong> <span className="text-xs text-gray-400">{chosen.materialCode || chosen.sku}</span>
                            {chosen.category && <span className="text-xs text-gray-500"> · {chosen.category}</span>}
                          </span>
                          <button type="button" onClick={() => { setEditProductId(''); setEditProductSearch(''); }}
                            className="text-xs text-navy-600 hover:text-navy-800 font-semibold shrink-0">Change</button>
                        </div>
                      );
                    }
                    const matches = matchProducts(editProductSearch);
                    return (
                      <div>
                        {editRow.itemDescription && (
                          <p className="mb-1 text-[11px] text-amber-700">
                            Currently recorded as “{editRow.itemDescription}” with no Master Data link - pick the material it refers to.
                          </p>
                        )}
                        <div className="relative">
                          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                          <input value={editProductSearch} onChange={(e) => setEditProductSearch(e.target.value)} placeholder="Search Master Data…"
                            className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-navy-500" />
                        </div>
                        {editProductSearch && (
                          <div className="mt-1 max-h-36 overflow-y-auto border rounded-md bg-white">
                            {matches.slice(0, 30).map((p) => (
                              <div key={p.id} onClick={() => { setEditProductId(p.id); setEditProductSearch(''); }}
                                className="flex justify-between px-3 py-1.5 text-sm cursor-pointer hover:bg-navy-50 border-b border-gray-100 last:border-0">
                                <span>{p.name} <span className="text-xs text-gray-400">{p.materialCode || p.sku}</span></span>
                                <span className="text-xs text-gray-500">{p.currentStock} {p.unit}</span>
                              </div>
                            ))}
                            {!matches.length && (
                              <div className="px-3 py-2 text-xs text-gray-400">
                                No matching material in Master Data. Ask Admin, QC or a unit manager to add it first.
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
                <Input label="Supplier / Customer" value={f.supplierName} onChange={(e) => set('supplierName', e.target.value)} placeholder="Who supplied it" />
                <div className="space-y-1">
                  <AssignToSelect units={units} value={assignTo} onChange={setAssignTo} allowCentral={isCash && !f.manualPoNumber.trim()} />
                  <p className="text-[11px] text-gray-400">Required - stock is reserved to whoever is named here on inward. An older entry left in the general pool has to be assigned before this row will save.</p>
                </div>
              </>
            )}
            {/* Stock fields stay editable only while the row is a draft - a QC'd or
                in-flight lot can't be silently re-quantified. */}
            {isEdit && editRow.status === 'DRAFT' && (
              <>
                <Input label="Qty received *" type="number" min="0" step="any" value={f.qtyReceived} onChange={(e) => set('qtyReceived', e.target.value)} />
                <Input label="Batch number" value={f.batchNo} onChange={(e) => set('batchNo', e.target.value)} />
                <Input label="Manufacturing date" type="date" value={f.manufacturingDate} onChange={(e) => set('manufacturingDate', e.target.value)} />
                <Input label="Expiry date" type="date" value={f.dateOfExpiry} onChange={(e) => set('dateOfExpiry', e.target.value)} />
              </>
            )}
            <Textarea label="Purpose" rows={2} value={f.purpose} onChange={(e) => set('purpose', e.target.value)} placeholder="What it is for (optional)" />
          </div>
        </FormBlock>

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>
            {saving ? 'Saving…'
              : isEdit ? 'Update'
              : perLine ? `Create ${selectedCount || ''} ${selectedCount === 1 ? 'Entry' : 'Entries'}`.trim()
              : `Create ${items.length} ${items.length === 1 ? 'Entry' : 'Entries'}`}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ── Documents (invoice / DC / test report / COA …) ──
// Stores uploads the supporting papers; QC and everyone else can view them.
function DocsModal({ row, canWrite, onClose, onChanged }) {
  const [docs, setDocs] = useState(Array.isArray(row.documents) ? row.documents : []);
  const [files, setFiles] = useState([]);
  const [label, setLabel] = useState('Material Report');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const upload = async () => {
    if (!files.length) return;
    setBusy(true); setError('');
    try {
      const fd = new FormData();
      files.forEach((f) => fd.append('documents', f));
      fd.append('label', label);
      const { data } = await api.post(`/material-inward/${row.id}/documents`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      setDocs(Array.isArray(data.documents) ? data.documents : []);
      setFiles([]);
      onChanged?.();
    } catch (err) { setError(err.response?.data?.error || 'Upload failed'); }
    finally { setBusy(false); }
  };
  const remove = async (idx) => {
    if (!window.confirm('Remove this document?')) return;
    setBusy(true); setError('');
    try {
      const { data } = await api.delete(`/material-inward/${row.id}/documents/${idx}`);
      setDocs(Array.isArray(data.documents) ? data.documents : []);
      onChanged?.();
    } catch (err) { setError(err.response?.data?.error || 'Failed'); }
    finally { setBusy(false); }
  };

  return (
    <Modal isOpen onClose={onClose} title={`Documents - ${row.mirNo}`} size="md">
      <div className="space-y-3">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}
        <DocList docs={docs} canWrite={canWrite} onRemove={remove} />
        {canWrite && (
          <div className="border-t pt-3 space-y-2">
            <Select label="Document type" value={label} onChange={(e) => setLabel(e.target.value)}>
              <option>Material Report</option>
              <option>Test Report / COA / COC</option>
              <option>Delivery Challan</option>
              <option>NCR</option>
              <option>Gate Pass</option>
              <option>Other</option>
            </Select>
            <input
              type="file" multiple accept="application/pdf,image/png,image/jpeg"
              onChange={(e) => {
                const list = Array.from(e.target.files || []).filter((f) => checkFileSize(f));
                setFiles(list);
              }}
              className="w-full text-sm file:mr-2 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-navy-700 file:text-white hover:file:bg-navy-800"
            />
            <div className="flex justify-end">
              <Button onClick={upload} disabled={busy || !files.length}><Upload size={14} className="mr-1" />{busy ? 'Uploading…' : `Upload ${files.length || ''}`}</Button>
            </div>
          </div>
        )}
        <div className="flex justify-end pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}

function DocList({ docs, canWrite, onRemove }) {
  if (!docs.length) return <p className="text-xs text-gray-400">No documents uploaded yet.</p>;
  return (
    <div className="space-y-1.5">
      {docs.map((d, i) => (
        <div key={i} className="flex items-center justify-between gap-2 px-2 py-1.5 bg-gray-50 border border-gray-200 rounded-md">
          <a href={fileUrl(d.url)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs text-navy-700 hover:text-navy-900 min-w-0">
            <FileText size={13} className="flex-shrink-0" />
            <span className="font-semibold">{d.label}</span>
            <span className="text-gray-400 truncate">· {d.name}</span>
          </a>
          {canWrite && onRemove && (
            <button onClick={() => onRemove(i)} className="text-gray-400 hover:text-rose-600 flex-shrink-0" title="Remove"><Trash2 size={13} /></button>
          )}
        </div>
      ))}
    </div>
  );
}

// Reference documents (PO / PR / supplier assessment / T&C) - view-only links
// that open in a new tab. Surfaced to Stores on request + to QC on review.
function RefDocsList({ docs }) {
  if (!docs.length) return <p className="text-xs text-gray-400">No reference documents available.</p>;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
      {docs.map((d, i) => (
        <a key={i} href={fileUrl(d.url)} target="_blank" rel="noreferrer"
          className="inline-flex items-center gap-1.5 px-2 py-1.5 bg-navy-50 border border-navy-100 rounded-md text-xs text-navy-700 hover:bg-navy-100 min-w-0">
          <ExternalLink size={13} className="flex-shrink-0" />
          <span className="truncate">{d.label}</span>
        </a>
      ))}
    </div>
  );
}

// Compact read-only label/value used in the auto-filled request/review headers.
function ReadKV({ label, value, span = false }) {
  return (
    <div className={span ? 'col-span-2 sm:col-span-4' : ''}>
      <span className="text-gray-500">{label}:</span> <span className="font-medium text-navy-800">{value || '-'}</span>
    </div>
  );
}

// ── Request QC - Stores reviews the auto-filled inspection request, ticks the
// receipt condition + enclosed documents, attaches material reports, and sends it.
// Invoices are no longer uploaded (breach risk) - only the invoice NUMBER is kept ──
const DOC_TYPE_CHECKS = ['Test Report', 'COC', 'COA', '3rd Party / Customer Clearance'];

// Rows 12–16 are the only ones Stores fills - rows 0–11 (ION + PR/PO/quote
// details) are auto-generated / locked, fetched from earlier actions.
const IIR_EDITABLE_KEYS = new Set(['dcNo', 'gatePassNo', 'gatePassType', 'probableReturnDate', 'materialReceiptDate']);

function RequestQcModal({ row, onClose, onDone }) {
  const [form, setForm] = useState(() => ({ ...iirRequestDefaults(row), ...(row.qcRequest || {}) }));
  const [docsRequired, setDocsRequired] = useState(() => {
    const r = row.qcRequest?.docsRequired;
    if (Array.isArray(r)) return r;
    if (row.qcDocRequirement) return row.qcDocRequirement.split(',').map((s) => s.trim()).filter(Boolean);
    return [];
  });
  const [reports, setReports] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));
  const toggleDocReq = (d) => setDocsRequired((p) => (p.includes(d) ? p.filter((x) => x !== d) : [...p, d]));
  const refDocs = refDocsFor(row);

  // A system PO derives the locked rows; a manual / existing-PO entry lets Stores
  // type the qty-as-per-PR and qty-ordered (rows 03 & 08).
  const qtyEditable = !row.purchaseOrderId;

  // Pull the auto / locked rows (ION + 1–11) from the PR / PO / quotation chain.
  useEffect(() => {
    api.get(`/material-inward/${row.id}/iir-auto`)
      .then(({ data }) => {
        const iir = { ...(data.iir || {}) };
        // For a manual entry these two are Stores-entered - don't let the (empty)
        // auto values clobber what Stores typed.
        if (qtyEditable) { delete iir.qtyAsPerPR; delete iir.qtyOrdered; }
        setForm((p) => ({ ...p, ...iir }));
      })
      .catch(() => {});
  }, [row.id, qtyEditable]);

  const submit = async () => {
    setSaving(true); setError('');
    try {
      // 1) Upload material reports so they ride along with the request. Invoices are
      //    no longer uploaded - Stores records only the invoice number (docNumber).
      const files = [];
      const labels = [];
      reports.forEach((f) => { files.push(f); labels.push('Material Report'); });
      if (files.length) {
        const fd = new FormData();
        files.forEach((f) => fd.append('documents', f));
        fd.append('labels', JSON.stringify(labels));
        await api.post(`/material-inward/${row.id}/documents`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      }
      // 2) Send the request. Only the editable rows + the documents-required list
      //    go up; the ION and rows 1–11 are (re)generated server-side.
      await api.post(`/material-inward/${row.id}/request-qc`, {
        qcRequestNote: form.storesRemark || null,
        docsRequired,
        qcRequest: {
          dcNo: form.dcNo, gatePassNo: form.gatePassNo, gatePassType: form.gatePassType,
          probableReturnDate: form.probableReturnDate, materialReceiptDate: form.materialReceiptDate,
          storesRemark: form.storesRemark,
          // Stores-entered for a manual entry; ignored server-side for a system PO.
          qtyAsPerPR: form.qtyAsPerPR, qtyOrdered: form.qtyOrdered,
        },
      });
      onDone();
    } catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };

  return (
    <Modal isOpen onClose={onClose} title="Inward Inspection Request Form - RAPS/IIR Rev 01" size="xl">
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        {row.replacesInward && <ReplacementOriginBanner orig={row.replacesInward} />}

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="text-[11px] text-gray-500">
            {row.mirNo}{row.lotNo != null ? ` · Lot ${row.lotNo}` : ''} · rows 1–11 are auto-filled from the PR / PO / quotation
            {qtyEditable ? ' (qty as-per-PR & qty ordered are yours to fill for this manual entry)' : ' (locked)'}. Fill rows 12–16 + the documents below, then send to QA/QC.
          </p>
          <DownloadPdfButton document={<InwardInspectionRequestPdf row={row} form={form} />} fileName={`IIR-Request-${row.mirNo}.pdf`} label="View / Print form" />
        </div>

        <FormBlock title="Inspection ION No. & Date">
          <Input value={form.ionNoDate || ''} disabled placeholder="Auto-generated when sent to QC" />
        </FormBlock>

        {/* The 16 numbered rows. Rows 1–11 are locked (disabled); 12–16 editable. */}
        {IIR_REQUEST_SECTIONS.map((sec) => (
          <FormBlock key={sec.title} title={sec.title}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {sec.rows.map((r) => {
                const editable = IIR_EDITABLE_KEYS.has(r.key)
                  || (qtyEditable && (r.key === 'qtyAsPerPR' || r.key === 'qtyOrdered'));
                return (
                  <Input
                    key={r.key}
                    label={`${r.no}. ${r.label}${editable ? '' : '  🔒'}`}
                    value={form[r.key] || ''}
                    disabled={!editable}
                    onChange={editable ? (e) => set(r.key, e.target.value) : undefined}
                    placeholder={editable ? '' : '- from previous -'}
                  />
                );
              })}
            </div>
          </FormBlock>
        ))}

        {/* Reference docs QC will view (PO / PR / supplier assessment / T&C) */}
        {refDocs.length > 0 && (
          <FormBlock title="Reference documents (QC will view these)">
            <RefDocsList docs={refDocs} />
          </FormBlock>
        )}

        {/* Attach the invoice + any material reports */}
        <FormBlock title="Attachments">
          {row.documents?.length > 0 && (
            <div>
              <p className="text-[11px] font-semibold text-navy-600 mb-1">Already attached</p>
              <DocList docs={row.documents} />
            </div>
          )}
          <p className="text-[11px] text-gray-500">
            Invoices are no longer uploaded - record the invoice number in the document
            field on the entry. Attach material reports below if any.
          </p>
          <div>
            <label className="block text-[13px] font-semibold text-navy-700 mb-1">Material reports (if any) - PDF / image</label>
            <input type="file" multiple accept="application/pdf,image/png,image/jpeg"
              onChange={(e) => setReports(Array.from(e.target.files || []).filter((f) => checkFileSize(f)))}
              className="w-full text-sm file:mr-2 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-navy-700 file:text-white hover:file:bg-navy-800" />
            {reports.length > 0 && <p className="text-[11px] text-gray-500 mt-1">{reports.length} file(s) selected</p>}
          </div>
        </FormBlock>

        {/* Instructions to QC + stores remark */}
        <FormBlock title="Instructions to QC">
          <div>
            <label className="block text-[13px] font-semibold text-navy-700 mb-1.5">Documents required (for QC to verify)</label>
            <div className="flex flex-wrap gap-2">
              {DOC_TYPE_CHECKS.map((d) => {
                const on = docsRequired.includes(d);
                return (
                  <button key={d} type="button" onClick={() => toggleDocReq(d)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${on ? 'bg-navy-700 text-white border-navy-700 shadow-sm' : 'bg-white text-navy-700 border-navy-200 hover:bg-navy-50'}`}>
                    {on && <CheckCircle2 size={12} className="inline mr-1 -mt-0.5" />}{d}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 text-[11px] text-gray-400">Tap the documents QC must verify - these pre-tick the “Documents verified” checklist on the QC inspection report.</p>
          </div>
          <Textarea label="Remark / note to QC" rows={2} value={form.storesRemark} onChange={(e) => set('storesRemark', e.target.value)} placeholder="Anything QC should know before reviewing…" />
        </FormBlock>

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>{saving ? 'Sending…' : 'Send to QC'}</Button>
        </div>
      </div>
    </Modal>
  );
}

// Map the inward row's material type → the QC report's category vocabulary so the
// "Material category" select comes pre-filled (still editable).
const reportCategoryFor = (row) => {
  const s = (row.materialType || row.product?.category || '').toLowerCase();
  if (!s) return '';
  if (/raw/.test(s)) return 'Raw materials';
  if (/consumable/.test(s)) return 'Consumables';
  if (/tool|fixture|fastner|fastener/.test(s)) return 'Tooling & Fixtures';
  if (/fim|free issue|customer/.test(s)) return 'FIM';
  return '';
};

// ── QC review - the full IIR report, pre-filled from the PO/inward data.
// QC just reviews/adjusts, sets the result + remark, and finishes.
function ReviewModal({ row, onClose, onDone }) {
  const { user } = useAuth();
  const reviewerRole = user?.role;
  const rep = row.qcReport || {};
  const today = new Date().toISOString().slice(0, 10);
  const [f, setF] = useState({
    reportDate: rep.reportDate ? String(rep.reportDate).slice(0, 10) : today,
    inspectionLocation: rep.inspectionLocation || 'At RAPS Inward Store',
    reportReferenceNo: rep.reportReferenceNo || row.docNumber || '',
    materialDescription: rep.materialDescription || row.itemDescription || '',
    // Auto-filled from the row's product type (editable).
    materialCategory: rep.materialCategory || reportCategoryFor(row),
    packingCondition: rep.packingCondition || 'Sealed',
    packingDamageNotes: rep.packingDamageNotes || '',
    // Auto-filled from the received lot's manufacturing date (editable).
    dateOfManufacturing: rep.dateOfManufacturing
      ? String(rep.dateOfManufacturing).slice(0, 10)
      : (row.manufacturingDate ? String(row.manufacturingDate).slice(0, 10) : ''),
    tappedHolesCondition: rep.tappedHolesCondition || '',
    dimInspectionSupplier: rep.dimInspectionSupplier || false,
    dimInspectionRaps: rep.dimInspectionRaps || false,
    // Qty ordered comes from the PO line; qty-as-per-PR is auto-filled below for a
    // system PO (from the PR), else left for Stores/QC to enter.
    qtyAsPerPR: rep.qtyAsPerPR ?? '',
    qtyOrdered: rep.qtyOrdered ?? row.orderedQty ?? '',
    rejectionReason: rep.rejectionReason || '',
  });

  // Auto-fill "Qty as per PR" and "Qty ordered" (only what QC hasn't set): a system
  // PO derives them from the PR/PO chain; a manual entry carries the values Stores
  // typed on the request form.
  useEffect(() => {
    const fill = (prRaw, ordRaw) => {
      const prNum = parseFloat(prRaw);
      const ordNum = parseFloat(ordRaw);
      setF((p) => ({
        ...p,
        qtyAsPerPR: (p.qtyAsPerPR === '' && !Number.isNaN(prNum)) ? prNum : p.qtyAsPerPR,
        qtyOrdered: (p.qtyOrdered === '' && !Number.isNaN(ordNum)) ? ordNum : p.qtyOrdered,
      }));
    };
    if (row.purchaseOrderId) {
      api.get(`/material-inward/${row.id}/iir-auto`)
        .then(({ data }) => fill((data.iir || {}).qtyAsPerPR, (data.iir || {}).qtyOrdered))
        .catch(() => {});
    } else if (row.qcRequest) {
      fill(row.qcRequest.qtyAsPerPR, row.qcRequest.qtyOrdered);
    }
  }, [row.id, row.purchaseOrderId]);
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));
  // An Inward QC / In-Process QC operator files the inspection; QC signs it off.
  // Mirror of needsApproval in materialInward.routes.js finish-review.
  const needsQcApproval = QC_OPERATOR_ROLES.includes(reviewerRole);
  // Pre-tick from QC's own prior save, else from the documents Stores asked QC
  // to verify on the request form (qcRequest.docsRequired / qcDocRequirement).
  const storesDocs = Array.isArray(row.qcRequest?.docsRequired) && row.qcRequest.docsRequired.length
    ? row.qcRequest.docsRequired
    : (row.qcDocRequirement ? row.qcDocRequirement.split(',').map((s) => s.trim()).filter(Boolean) : []);
  const [documentTypes, setDocumentTypes] = useState(
    Array.isArray(rep.documentTypes) && rep.documentTypes.length
      ? rep.documentTypes
      : storesDocs.filter((d) => DOC_TYPE_CHECKS.includes(d)),
  );
  const toggleDoc = (d) => setDocumentTypes((p) => (p.includes(d) ? p.filter((x) => x !== d) : [...p, d]));

  const [result, setResult] = useState(row.qcResult || 'PASSED');
  const [qtyAccepted, setQtyAccepted] = useState(row.qtyAccepted ?? row.qtyReceived ?? '');
  const [qtyRejected, setQtyRejected] = useState(row.qtyRejected ?? '');
  const [qtyHeld, setQtyHeld] = useState(row.qtyHeld ?? '');
  const [holdReason, setHoldReason] = useState(row.holdReason || '');
  // Inward Inspection No. is auto-generated server-side on finish (kept across
  // re-reviews). Shown read-only - QC never types it.
  const reportNo = row.qcReportNo || '';
  const [remark, setRemark] = useState(row.qcReportRemark || '');
  // NCR - raised when QC rejects the lot (FAILED). Notifies the unit managers,
  // admins + purchase; Stores then records replacement material against this MIR.
  const [ncrNo, setNcrNo] = useState(row.ncrNo || '');
  const [ncrFile, setNcrFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const onHold = result === 'ON_HOLD';
  const isFail = result === 'FAILED';
  const isDeferred = !!row.inwardedAt; // deferred T&F QC - NCR/replacement N/A
  const orig = row.replacesInward; // set when THIS row is itself a replacement

  const submit = async () => {
    setError('');
    if (!remark.trim()) return setError('A report remark is required.');
    if (onHold && !holdReason.trim()) return setError('A hold reason is required to place the lot on hold.');
    if (isFail && !isDeferred && !ncrFile && !row.ncrDocUrl) {
      return setError('Upload the NCR document to reject this lot.');
    }
    setSaving(true);
    try {
      // NCR rejection: attach the NCR (number + PDF) before filing the FAILED
      // outcome, so the failure notification + replacement flow carry it.
      if (isFail && !isDeferred && (ncrFile || ncrNo.trim())) {
        const fd = new FormData();
        if (ncrFile) fd.append('ncrDoc', ncrFile);
        if (ncrNo.trim()) fd.append('ncrNo', ncrNo.trim());
        await api.post(`/material-inward/${row.id}/ncr`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      }
      await api.post(`/material-inward/${row.id}/finish-review`, {
        qcResult: result, qtyAccepted, qtyRejected, qtyHeld, holdReason,
        qcReportNo: reportNo, qcReportRemark: remark,
        qcReport: { ...f, documentTypes },
      });
      onDone();
    } catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };

  const Read = ({ label, value }) => (
    <div><span className="text-gray-500">{label}:</span> <span className="font-medium text-navy-800">{value || '-'}</span></div>
  );

  return (
    <Modal isOpen onClose={onClose} title={`Inward Inspection Report (RAPS/IIR Rev 01) - ${row.mirNo}`} size="full">
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        {orig && <ReplacementOriginBanner orig={orig} />}

        {/* Auto-filled context (from PO / inward) + the docs Stores sent */}
        <div className="text-[11px] bg-navy-50 border border-navy-100 rounded-md p-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Read label="PO" value={row.poNumber} />
          <Read label="PR" value={row.prNumbers} />
          <Read label="Supplier" value={row.supplierName} />
          <Read label="Issued to" value={row.issuedToLabel || row.issuedToDept} />
          <Read label="Indenter" value={row.indenterName} />
          <Read label="Received" value={`${fmtQty(row.qtyReceived)} ${row.uom || ''}`} />
          <Read label="Ordered" value={row.orderedQty != null ? fmtQty(row.orderedQty) : '-'} />
          <Read label="Batch" value={row.batchNo} />
          <Read label="Expiry" value={row.dateOfExpiry ? formatDate(row.dateOfExpiry) : '-'} />
        </div>
        {row.documents?.length > 0 && (
          <div>
            <p className="text-[11px] font-semibold text-navy-600 mb-1">Documents from Stores (invoice / reports)</p>
            <DocList docs={row.documents} />
          </div>
        )}
        {refDocsFor(row).length > 0 && (
          <div>
            <p className="text-[11px] font-semibold text-navy-600 mb-1">Reference documents (PO / PR / supplier / T&amp;C)</p>
            <RefDocsList docs={refDocsFor(row)} />
          </div>
        )}
        {row.qcRequest && (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-semibold text-navy-600">Stores inspection request form:</span>
            <DownloadPdfButton document={<InwardInspectionRequestPdf row={row} />} fileName={`IIR-Request-${row.mirNo}.pdf`} label="View request form" />
          </div>
        )}
        {row.qcRequestNote && <p className="text-xs text-gray-600"><span className="text-gray-500">Stores note:</span> {row.qcRequestNote}</p>}
        {row.qcDocRequirement && <p className="text-xs text-gray-600"><span className="text-gray-500">Docs required:</span> {row.qcDocRequirement}</p>}

        {/* Report - pre-filled, editable */}
        <FormBlock title="Inspection report">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input label="Report date" type="date" value={f.reportDate} onChange={(e) => set('reportDate', e.target.value)} />
            <Input label="Inspection location" value={f.inspectionLocation} onChange={(e) => set('inspectionLocation', e.target.value)} />
            <Input label="Report reference no." value={f.reportReferenceNo} onChange={(e) => set('reportReferenceNo', e.target.value)} />
            <Input label="Material description" value={f.materialDescription} onChange={(e) => set('materialDescription', e.target.value)} className="sm:col-span-2" />
            <Select label="Material category" value={f.materialCategory} onChange={(e) => set('materialCategory', e.target.value)}>
              <option value="">-</option>
              <option>Raw materials</option>
              <option>Consumables</option>
              <option>Tooling & Fixtures</option>
              <option>FIM</option>
            </Select>
          </div>
          <div>
            <p className="text-[13px] font-semibold text-navy-700 mb-1">Documents verified</p>
            <div className="flex flex-wrap gap-3">
              {DOC_TYPE_CHECKS.map((d) => (
                <label key={d} className="inline-flex items-center gap-1.5 text-xs text-navy-700">
                  <input type="checkbox" checked={documentTypes.includes(d)} onChange={() => toggleDoc(d)} /> {d}
                </label>
              ))}
            </div>
          </div>
          <div>
            <p className="text-[13px] font-semibold text-navy-700 mb-1">Dimensional inspection</p>
            <div className="flex flex-wrap gap-4">
              <label className="inline-flex items-center gap-1.5 text-xs text-navy-700">
                <input type="checkbox" checked={!!f.dimInspectionSupplier} onChange={(e) => set('dimInspectionSupplier', e.target.checked)} /> At Supplier Place
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs text-navy-700">
                <input type="checkbox" checked={!!f.dimInspectionRaps} onChange={(e) => set('dimInspectionRaps', e.target.checked)} /> At RAPS inward
              </label>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Select label="Packing condition" value={f.packingCondition} onChange={(e) => set('packingCondition', e.target.value)}>
              <option>Sealed</option>
              <option>Broken</option>
            </Select>
            <Input label="Packing / damage notes" value={f.packingDamageNotes} onChange={(e) => set('packingDamageNotes', e.target.value)} className="sm:col-span-2" />
            <Input label="Date of manufacturing" type="date" value={f.dateOfManufacturing} onChange={(e) => set('dateOfManufacturing', e.target.value)} />
            <Input label="Tapped holes / weld lugs condition" value={f.tappedHolesCondition} onChange={(e) => set('tappedHolesCondition', e.target.value)} className="sm:col-span-2" />
          </div>
        </FormBlock>

        <FormBlock title="Quantity & result">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Input label="Qty as per PR" type="number" min="0" step="any" value={f.qtyAsPerPR} onChange={(e) => set('qtyAsPerPR', e.target.value)} />
            <Input label="Qty ordered" type="number" min="0" step="any" value={f.qtyOrdered} onChange={(e) => set('qtyOrdered', e.target.value)} />
            {!onHold && <Input label="Qty accepted" type="number" min="0" step="any" value={qtyAccepted} onChange={(e) => setQtyAccepted(e.target.value)} />}
            {!onHold && <Input label="Qty rejected" type="number" min="0" step="any" value={qtyRejected} onChange={(e) => setQtyRejected(e.target.value)} />}
            {onHold && <Input label="Qty held" type="number" min="0" step="any" value={qtyHeld} onChange={(e) => setQtyHeld(e.target.value)} />}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Select label="Result *" value={result} onChange={(e) => setResult(e.target.value)}>
              <option value="PASSED">Passed</option>
              <option value="PARTIAL">Partial (some accepted)</option>
              <option value="FAILED">Failed (all rejected)</option>
              <option value="ON_HOLD">On Hold (re-inspect later)</option>
            </Select>
            <Input label="Inward Inspection No. (auto)" value={reportNo} disabled className="sm:col-span-2" placeholder="Auto-generated on finish" />
          </div>
          {onHold && (
            <Input label="Hold reason *" value={holdReason} onChange={(e) => setHoldReason(e.target.value)} placeholder="Why is this lot held? (pending COA / retest / clarification…)" />
          )}
          {(result === 'FAILED' || result === 'PARTIAL') && (
            <Input label="Reason for rejection / non-conformity" value={f.rejectionReason} onChange={(e) => set('rejectionReason', e.target.value)} />
          )}
          {isFail && !isDeferred && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 space-y-2">
              <p className="text-[12px] font-bold text-rose-700 inline-flex items-center gap-1.5">
                <FileWarning size={14} /> Non-Conformance Report (NCR)
              </p>
              <p className="text-[11px] text-rose-600">
                Rejecting this lot raises an NCR - the unit manager(s), admins and the purchase
                team are notified, and Stores records the replacement material against this MIR.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input label="NCR no. (optional)" value={ncrNo} onChange={(e) => setNcrNo(e.target.value)} placeholder="e.g. RAPS/NCR/25/007" />
                <div>
                  <label className="block text-[13px] font-semibold text-navy-700 mb-1">NCR document (PDF / image) *</label>
                  <input type="file" accept="application/pdf,image/png,image/jpeg"
                    onChange={(e) => { const fl = e.target.files?.[0] || null; if (fl && !checkFileSize(fl)) { e.target.value = ''; return; } setNcrFile(fl); }}
                    className="w-full text-sm file:mr-2 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-rose-600 file:text-white hover:file:bg-rose-700" />
                  {ncrFile ? <p className="text-[11px] text-gray-600 mt-1 truncate">{ncrFile.name}</p>
                    : row.ncrDocUrl ? <p className="text-[11px] text-gray-600 mt-1">Existing: <a className="text-navy-700 underline" href={fileUrl(row.ncrDocUrl)} target="_blank" rel="noreferrer">{row.ncrDocName || 'NCR'}</a></p>
                    : null}
                </div>
              </div>
            </div>
          )}
          {onHold && (
            <p className="text-[11px] text-rose-600">On hold won't add stock. Once the issue is sorted, Stores can resend the lot to QC for re-inspection.</p>
          )}
          <Textarea label="Report remark *" rows={3} value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Inspection findings / report details…" />
        </FormBlock>

        {/* An operator's outcome is not final - say so before they file it, so the
            lot sitting unapproved is never a surprise. */}
        {needsQcApproval && !onHold && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800 flex items-start gap-2">
            <ShieldCheck size={13} className="mt-px shrink-0" />
            <span>
              Your inspection goes to <strong>Quality Control for approval</strong> once filed. Stores is not
              notified and cannot inward the lot until QC approves it. QC can also send it back for re-inspection.
            </span>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>
            {saving ? 'Saving…' : onHold ? 'Place on Hold' : (needsQcApproval ? 'Submit for QC Approval' : 'Finish Review')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function FormBlock({ title, children }) {
  return (
    <div className="space-y-3">
      <p className="text-[11px] uppercase tracking-wider font-bold text-navy-600 border-b border-gray-100 pb-1">{title}</p>
      {children}
    </div>
  );
}

// ── Final inward confirm ──
function InwardConfirmModal({ row, onClose, onDone }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const qty = row.qtyAccepted != null ? row.qtyAccepted : row.qtyReceived;
  const submit = async () => {
    setSaving(true); setError('');
    try { await api.post(`/material-inward/${row.id}/inward`); onDone(); }
    catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Inward into stock - ${row.mirNo}`} size="md">
      <div className="space-y-3">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}
        <div className="text-sm text-gray-700 space-y-2">
          <p><strong>{row.itemDescription}</strong></p>
          <p className="text-xs text-gray-500">
            Adding <strong className="text-navy-800">{fmtQty(qty)} {row.uom || ''}</strong> to stock
            {row.batchNo ? <> · Batch <span className="font-mono">{row.batchNo}</span></> : ''}
            {row.issuedToLabel ? <> · for {row.issuedToLabel}</> : ''}.
          </p>
          {!row.issuedToUnitId && row.unitAllocations?.length > 1 && (
            <div className="text-[11px] bg-navy-50 border border-navy-100 rounded p-2 space-y-0.5">
              <p className="font-semibold text-navy-700">Auto-split across units (by PR allocation):</p>
              {splitPreview(row.unitAllocations, qty).map((s) => (
                <div key={s.unitId} className="flex justify-between">
                  <span className="text-gray-600">{s.unitName} ({s.unitCode})</span>
                  <span className="font-semibold text-navy-800">{fmtQty(s.qty)} {row.uom || ''}</span>
                </div>
              ))}
            </div>
          )}
          {!row.product && <p className="text-[11px] text-amber-600">No linked product - this will mark the row inwarded without a stock movement.</p>}
          {(row.isHandTools || row.isMachinery) && (
            <p className="text-[11px] bg-emerald-50 border border-emerald-200 text-emerald-800 rounded p-2">
              <strong>{row.isMachinery ? 'Machinery' : 'Hand Tools'}:</strong> no QC required - this is inwarded straight into the store (or
              assigned to the unit) without a QC or master-data check.
            </p>
          )}
          {row.qcWaived && (
            <p className="text-[11px] bg-violet-50 border border-violet-200 text-violet-800 rounded p-2">
              <strong>QC not required:</strong> {reviewerLabel(row.qcWaivedBy) || 'QC / the unit manager'} waived the
              inspection{row.qcWaivedReason ? <> - “{row.qcWaivedReason}”</> : ''}. The full received quantity is
              taken into stock.
            </p>
          )}
          {row.isToolsAndFixtures && !row.qcResult && !row.qcWaived && (
            <p className="text-[11px] bg-amber-50 border border-amber-200 text-amber-800 rounded p-2">
              <strong>Tools &amp; Fixtures fast-path:</strong> this goes straight to the unit without QC or a
              master-data check. QC can be done later on the inwarded lot.
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>{saving ? 'Recording…' : 'Confirm Inward'}</Button>
        </div>
      </div>
    </Modal>
  );
}

// ── Mark a lot "QC not required" ──
// The inspection waiver. QC, the concerned unit manager, or an Admin decides this
// material needs no inspection; the lot skips QC and goes straight to the inward
// step. A meaningful reason is mandatory (validated client- and server-side) -
// this is a documented bypass, so the register has to record why.
function WaiveQcModal({ row, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // reasonError() treats empty as "not yet typed", so the required check is ours.
  const localError = reason.trim()
    ? reasonError(reason, { minLength: 12, minWords: 2, fieldLabel: 'reason' })
    : 'Please enter a reason.';

  const submit = async () => {
    if (localError) { setError(localError); return; }
    setSaving(true); setError('');
    try { await api.post(`/material-inward/${row.id}/qc-not-required`, { reason: reason.trim() }); onDone(); }
    catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };

  return (
    <Modal isOpen onClose={onClose} title={`QC Not Required - ${row.mirNo}`} size="md">
      <div className="space-y-3">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        <div className="rounded-lg border border-violet-200 bg-violet-50 p-3 space-y-1">
          <p className="text-[12px] font-bold text-violet-800 inline-flex items-center gap-1.5">
            <ShieldCheck size={14} /> Skip inspection for this material
          </p>
          <p className="text-[11px] text-violet-700">
            <strong>{row.itemDescription || row.mirNo}</strong>
            {row.qtyReceived != null ? ` · ${fmtQty(row.qtyReceived)}${row.uom ? ` ${row.uom}` : ''}` : ''}
            {row.supplierName ? ` · ${row.supplierName}` : ''}
            {row.issuedToLabel ? ` · for ${row.issuedToLabel}` : ''}
          </p>
          <p className="text-[11px] text-violet-700">
            No inspection will be carried out. The lot moves straight to the inward step for
            Stores to take into stock - no QC report, no accepted / rejected quantities.
          </p>
        </div>

        <Textarea
          label="Why is QC not required? *"
          rows={3}
          value={reason}
          onChange={(e) => { setReason(e.target.value); if (error) setError(''); }}
          placeholder="e.g. Standard off-the-shelf consumable, repeat order from an approved supplier - no incoming inspection specified."
        />
        <p className="text-[11px] text-gray-500">
          Recorded against {row.mirNo} with your name and kept in the lot's QC history. Stores can still
          send the material to QC afterwards if this turns out to be needed.
        </p>

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving || !!localError}>
            {saving ? 'Saving…' : 'Confirm - QC Not Required'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ── MIV numbers a received lot was issued out on ──
// A well-used lot can carry a dozen MIVs, and one line each turned the register
// row into a column of numbers that pushed every other field off the screen. So:
// a one-line summary (how many, how much went out), the two most recent as chips,
// and the rest one click away. The row stays two lines tall no matter how many
// MIVs there are, and nothing is hidden - "+N more" expands in place.
const MIV_PREVIEW = 2;

function MivCell({ mivs, uom }) {
  const [open, setOpen] = useState(false);
  if (!mivs?.length) return <Dash />;

  const shown = open ? mivs : mivs.slice(0, MIV_PREVIEW);
  const hidden = mivs.length - shown.length;
  const totalQty = mivs.reduce((t, m) => t + (Number(m.qty) || 0), 0);

  return (
    <div className="space-y-1">
      {mivs.length > 1 && (
        <div className="text-[10px] font-semibold text-emerald-800" title="Material issue vouchers raised against this lot">
          {mivs.length} MIVs{totalQty > 0 ? ` · ${fmtQty(totalQty)}${uom ? ` ${uom}` : ''} issued` : ''}
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        {shown.map((m, k) => (
          <span
            key={k}
            className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-mono text-emerald-700 ring-1 ring-emerald-100"
            title={[m.unit, m.qty != null ? `${fmtQty(m.qty)}${uom ? ` ${uom}` : ''}` : null].filter(Boolean).join(' · ')}
          >
            {m.mivNo}
            {m.qty != null && <span className="text-emerald-600/70">{fmtQty(m.qty)}</span>}
          </span>
        ))}
        {(hidden > 0 || open) && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="rounded px-1.5 py-0.5 text-[10px] font-semibold text-navy-600 ring-1 ring-navy-200 hover:bg-navy-50"
          >
            {open ? 'Show less' : `+${hidden} more`}
          </button>
        )}
      </div>
    </div>
  );
}

// ── QC signs off (or sends back) an inspection filed by an Inward QC /
//    In-Process QC operator. Shows the filed outcome in full so the decision is
//    made on what was actually recorded, not from memory. Approving releases the
//    lot to Stores; sending it back returns it to the QC queue for a fresh round.
function ApproveReviewModal({ row, onClose, onDone }) {
  const [mode, setMode] = useState(null); // null | 'approve' | 'reject'
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // A send-back must say what was wrong - the operator has to know what to redo.
  const rejectError = remark.trim()
    ? reasonError(remark, { minLength: 12, minWords: 2, fieldLabel: 'reason' })
    : 'Please enter a reason.';

  const submit = async (which) => {
    if (which === 'reject' && rejectError) { setMode('reject'); setError(rejectError); return; }
    setSaving(true); setError('');
    try {
      if (which === 'approve') {
        await api.post(`/material-inward/${row.id}/approve-review`, { remark: remark.trim() || null });
      } else {
        await api.post(`/material-inward/${row.id}/reject-review`, { reason: remark.trim() });
      }
      onDone();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed');
      setSaving(false);
    }
  };

  const Field = ({ label, value }) => (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-gray-500 font-semibold">{label}</div>
      <div className="text-[12px] text-navy-900">{value ?? '-'}</div>
    </div>
  );

  return (
    <Modal isOpen onClose={onClose} title={`Approve inspection - ${row.mirNo}`} size="md">
      <div className="space-y-3">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2">
          <p className="text-[12px] font-bold text-amber-900 inline-flex items-center gap-1.5">
            <ShieldCheck size={14} /> Inspection filed - your signature releases it
          </p>
          <p className="text-[11px] text-amber-800">
            <strong>{row.itemDescription || row.mirNo}</strong>
            {row.qtyReceived != null ? ` · ${fmtQty(row.qtyReceived)}${row.uom ? ` ${row.uom}` : ''}` : ''}
            {row.supplierName ? ` · ${row.supplierName}` : ''}
          </p>
          <div className="grid grid-cols-2 gap-2 pt-1">
            <Field label="Result" value={row.qcResult} />
            <Field label="Inspection No." value={row.qcReportNo} />
            <Field label="Accepted" value={row.qtyAccepted != null ? fmtQty(row.qtyAccepted) : null} />
            <Field label="Rejected" value={row.qtyRejected != null ? fmtQty(row.qtyRejected) : null} />
            <Field label="Inspected by" value={row.qcReviewer ? reviewerLabel(row.qcReviewer) : null} />
            <Field label="Finished" value={row.qcFinishedAt ? formatDateTime(row.qcFinishedAt) : null} />
          </div>
          {row.qcReportRemark && (
            <div className="pt-1">
              <div className="text-[10px] uppercase tracking-wide text-gray-500 font-semibold">Report remark</div>
              <div className="text-[11px] text-navy-900">“{row.qcReportRemark}”</div>
            </div>
          )}
        </div>

        <Textarea
          label={mode === 'reject' ? 'Why is this being sent back? *' : 'Approval remark (optional)'}
          rows={3}
          value={remark}
          onChange={(e) => { setRemark(e.target.value); if (error) setError(''); }}
          placeholder={mode === 'reject'
            ? 'e.g. Dimensional check not recorded against the drawing - re-inspect and attach the measurement sheet.'
            : 'Optional note kept with the approval.'}
        />

        <div className="rounded-lg border border-gray-200 bg-gray-50 p-2.5 text-[11px] text-gray-600 space-y-1">
          <p><strong>Approve</strong> - the result becomes final, Stores is notified and can inward the lot{row.qcResult === 'FAILED' ? '; the NCR escalation goes out to Admin, Purchase and the unit' : ''}.</p>
          <p><strong>Send back</strong> - the round is archived in the lot's QC history and the lot returns to the QC queue for a fresh inspection.</p>
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button
            variant="secondary"
            onClick={() => (mode === 'reject' ? submit('reject') : (setMode('reject'), setError('')))}
            disabled={saving}
            className="!text-rose-700 !border-rose-300 hover:!bg-rose-50"
          >
            {mode === 'reject' ? (saving ? 'Sending…' : 'Confirm send back') : 'Send back'}
          </Button>
          <Button onClick={() => submit('approve')} disabled={saving || mode === 'reject'}>
            {saving ? 'Approving…' : 'Approve inspection'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ── Resend a held / failed lot to QC for re-inspection ──
function ResendQcModal({ row, onClose, onDone }) {
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    setSaving(true); setError('');
    try { await api.post(`/material-inward/${row.id}/resend-qc`, { note: note.trim() || null }); onDone(); }
    catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Resend to QC - ${row.mirNo}`} size="md">
      <div className="space-y-3">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}
        <div className="text-sm text-gray-700 space-y-1">
          <p>Send <strong>{row.itemDescription || row.mirNo}</strong> back to QC for re-inspection.</p>
          {row.status === 'ON_HOLD' && row.holdReason && (
            <p className="text-xs text-rose-700">Held: “{row.holdReason}”</p>
          )}
          {row.status === 'QC_DONE' && row.qcResult === 'FAILED' && (
            <p className="text-xs text-rose-700">Previously failed - re-inspecting after rework / clarification.</p>
          )}
        </div>
        <p className="text-[11px] text-gray-500">The finished round ({row.qcRound || 1}) is kept in history; QC files a fresh outcome for the next round.</p>
        <Textarea label="Note to QC (optional)" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What was addressed / what to re-check…" />
        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>{saving ? 'Sending…' : 'Resend to QC'}</Button>
        </div>
      </div>
    </Modal>
  );
}

// Banner shown on a replacement lot (and in its QC review) - surfaces the
// NCR-rejected original it stands in for, with the NCR document + failed report.
function ReplacementOriginBanner({ orig }) {
  const rep = orig.qcReport || {};
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-1.5">
      <p className="text-[12px] font-bold text-amber-800 inline-flex items-center gap-1.5">
        <Repeat size={14} /> Replacement for QC-failed {orig.mirNo}
      </p>
      <p className="text-[11px] text-amber-700">
        {orig.itemDescription || 'This material'} failed QC{orig.qcReportNo ? ` (report ${orig.qcReportNo})` : ''}
        {orig.ncrNo ? ` · NCR ${orig.ncrNo}` : ''}. This lot re-runs the full inspection.
      </p>
      {(rep.rejectionReason || orig.qcReportRemark) && (
        <p className="text-[11px] text-rose-700">
          <span className="text-gray-500">Why it failed:</span> {rep.rejectionReason || orig.qcReportRemark}
        </p>
      )}
      {orig.ncrDocUrl && (
        <a href={fileUrl(orig.ncrDocUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 hover:text-rose-900">
          <FileWarning size={12} /> View NCR ({orig.ncrDocName || 'document'})
        </a>
      )}
    </div>
  );
}

// ── Record replacement material for an NCR-rejected lot ──
// Creates a NEW inward MIR mapped back to the failed one (PO / PR / supplier /
// item / issued-to all carried over). Stores enters only the new receipt details;
// the replacement then flows through the normal QC cycle, still pointing at the
// failed lot's NCR + reference documents.
function ReplacementModal({ row, onClose, onDone }) {
  const today = new Date().toISOString().slice(0, 10);
  const [f, setF] = useState({
    inwardDate: today, vehicleDetails: '', docNumber: '', documentDate: '',
    qtyReceived: row.qtyReceived ?? '', batchNo: '', dateOfExpiry: '', manufacturingDate: '',
  });
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Banner data: this row IS the failed original being replaced.
  const orig = {
    mirNo: row.mirNo, itemDescription: row.itemDescription, qcReportNo: row.qcReportNo,
    qcReportRemark: row.qcReportRemark, qcReport: row.qcReport, ncrNo: row.ncrNo,
    ncrDocUrl: row.ncrDocUrl, ncrDocName: row.ncrDocName,
  };

  const submit = async () => {
    setError('');
    if (!f.qtyReceived || Number(f.qtyReceived) <= 0) return setError('Enter the replacement quantity received.');
    setSaving(true);
    try {
      await api.post(`/material-inward/${row.id}/replacement`, {
        inwardDate: f.inwardDate || null,
        vehicleDetails: f.vehicleDetails || null,
        docNumber: f.docNumber || null,
        documentDate: f.documentDate || null,
        qtyReceived: f.qtyReceived,
        batchNo: f.batchNo || null,
        dateOfExpiry: f.dateOfExpiry || null,
        manufacturingDate: f.manufacturingDate || null,
      });
      onDone();
    } catch (err) { setError(err.response?.data?.error || 'Failed'); setSaving(false); }
  };

  return (
    <Modal isOpen onClose={onClose} title={`Replacement inward for ${row.mirNo}`} size="lg">
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        {error && <div className="p-2 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}
        <ReplacementOriginBanner orig={orig} />
        <div className="text-[11px] bg-navy-50 border border-navy-100 rounded-md p-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div><span className="text-gray-500">Item:</span> <span className="font-medium text-navy-800">{row.itemDescription || '-'}</span></div>
          <div><span className="text-gray-500">PO:</span> <span className="font-medium text-navy-800">{row.poNumber || 'Direct / Cash'}</span></div>
          <div><span className="text-gray-500">Supplier:</span> <span className="font-medium text-navy-800">{row.supplierName || '-'}</span></div>
          <div><span className="text-gray-500">Issued to:</span> <span className="font-medium text-navy-800">{row.issuedToLabel || row.issuedToDept || '-'}</span></div>
        </div>
        <p className="text-[11px] text-gray-500">
          PO / PR / supplier / item / issued-to are carried over from the failed MIR.
          Enter the new receipt details - the replacement gets its own MIR (mapped to {row.mirNo}) and goes through QC again.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Input label="Receipt date" type="date" value={f.inwardDate} onChange={(e) => set('inwardDate', e.target.value)} />
          <Input label="Invoice / DC / GP number" value={f.docNumber} onChange={(e) => set('docNumber', e.target.value)} placeholder="Document number (no PDF)" />
          <Input label="Document date" type="date" value={f.documentDate} onChange={(e) => set('documentDate', e.target.value)} />
          <Input label={`Qty received (${row.uom || 'qty'}) *`} type="number" min="0" step="any" value={f.qtyReceived} onChange={(e) => set('qtyReceived', e.target.value)} />
          <Input label="Batch no." value={f.batchNo} onChange={(e) => set('batchNo', e.target.value)} />
          <Input label="Vehicle details" value={f.vehicleDetails} onChange={(e) => set('vehicleDetails', e.target.value)} />
          <Input label="Mfg date" type="date" value={f.manufacturingDate} onChange={(e) => set('manufacturingDate', e.target.value)} />
          <Input label="Expiry date" type="date" value={f.dateOfExpiry} onChange={(e) => set('dateOfExpiry', e.target.value)} />
        </div>
        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>{saving ? 'Recording…' : 'Create replacement inward'}</Button>
        </div>
      </div>
    </Modal>
  );
}

// ── View the filled inspection report (read-only, same format) ──
// Shows the IIR fields QC filled and offers a print-ready PDF that merges the
// reference PDFs (PO / supplier assessment / T&C / uploaded reports).
function ReportViewModal({ row, onClose }) {
  const rep = row.qcReport || {};
  const refDocs = refDocsFor(row);
  const pdfAttachments = [
    ...refDocs.map((d) => fileUrl(d.url)),
    ...((row.documents || []).map((d) => fileUrl(d.url))),
    ...(row.ncrDocUrl ? [fileUrl(row.ncrDocUrl)] : []),
  ].filter((u) => /\.pdf(\?|$)/i.test(u));

  return (
    <Modal isOpen onClose={onClose} title={`Inward Inspection Report (RAPS/IIR Rev 01) - ${row.mirNo}`} size="full">
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <p className="text-sm font-semibold text-navy-800">{row.qcReportNo || row.mirNo}</p>
            <p className="text-[11px] text-gray-500">
              Result: <span className={`font-semibold ${row.qcResult === 'FAILED' ? 'text-rose-600' : row.qcResult === 'PARTIAL' ? 'text-amber-600' : 'text-emerald-600'}`}>{row.qcResult || '-'}</span>
              {row.qcReviewer ? ` · by ${reviewerLabel(row.qcReviewer)}` : ''}{row.qcFinishedAt ? ` · ${formatDate(row.qcFinishedAt)}` : ''}
            </p>
          </div>
          <DownloadPdfButton
            document={<InwardInspectionReportPdf row={row} />}
            fileName={`IIR-${row.mirNo}.pdf`}
            label="View / Print PDF"
            appendPdfs={pdfAttachments}
          />
        </div>

        {row.replacesInward && <ReplacementOriginBanner orig={row.replacesInward} />}

        <FormBlock title="Identification">
          <div className="text-[11px] bg-navy-50 border border-navy-100 rounded-md p-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
            <ReadKV label="MIR No." value={row.mirNo} />
            <ReadKV label="Lot" value={row.lotNo != null ? `Lot ${row.lotNo}` : '-'} />
            <ReadKV label="Report No." value={row.qcReportNo} />
            <ReadKV label="Report date" value={rep.reportDate ? formatDate(rep.reportDate) : '-'} />
            <ReadKV label="PO" value={row.poNumber || 'Direct / Cash'} />
            <ReadKV label="PR" value={row.prNumbers} />
            <ReadKV label="Supplier" value={row.supplierName} />
            <ReadKV label="Issued to" value={row.issuedToLabel || row.issuedToDept} />
            <ReadKV label="Indenter" value={row.indenterName} />
            <ReadKV label="Inspection location" value={rep.inspectionLocation} />
            <ReadKV label="Ref. no." value={rep.reportReferenceNo} />
          </div>
        </FormBlock>

        <FormBlock title="Material & inspection">
          <div className="text-[11px] bg-gray-50 border border-gray-200 rounded-md p-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
            <ReadKV label="Description" value={rep.materialDescription || row.itemDescription} span />
            <ReadKV label="Category" value={rep.materialCategory} />
            <ReadKV label="Batch" value={row.batchNo} />
            <ReadKV label="Date of mfg." value={rep.dateOfManufacturing ? formatDate(rep.dateOfManufacturing) : '-'} />
            <ReadKV label="Expiry" value={row.dateOfExpiry ? formatDate(row.dateOfExpiry) : '-'} />
            <ReadKV label="Packing" value={rep.packingCondition} />
            <ReadKV label="Packing notes" value={rep.packingDamageNotes} />
            <ReadKV label="Tapped holes / weld lugs" value={rep.tappedHolesCondition} span />
            <ReadKV label="Documents verified" value={(rep.documentTypes || []).join(', ')} span />
          </div>
        </FormBlock>

        <FormBlock title="Quantity & result">
          <div className="text-[11px] bg-gray-50 border border-gray-200 rounded-md p-2 grid grid-cols-2 sm:grid-cols-5 gap-2">
            <ReadKV label="As per PR" value={`${fmtQty(rep.qtyAsPerPR)} ${row.uom || ''}`} />
            <ReadKV label="Ordered" value={`${fmtQty(rep.qtyOrdered != null ? rep.qtyOrdered : row.orderedQty)} ${row.uom || ''}`} />
            <ReadKV label="Received" value={`${fmtQty(row.qtyReceived)} ${row.uom || ''}`} />
            <ReadKV label="Accepted" value={`${fmtQty(row.qtyAccepted)} ${row.uom || ''}`} />
            <ReadKV label="Rejected" value={`${fmtQty(row.qtyRejected)} ${row.uom || ''}`} />
          </div>
          {(row.qcResult === 'FAILED' || row.qcResult === 'PARTIAL') && rep.rejectionReason && (
            <p className="text-xs text-rose-700"><span className="text-gray-500">Reason for rejection:</span> {rep.rejectionReason}</p>
          )}
          {row.qcResult === 'FAILED' && (row.ncrNo || row.ncrDocUrl) && (
            <p className="text-xs text-rose-700 inline-flex items-center gap-2 flex-wrap">
              <span><span className="text-gray-500">NCR:</span> {row.ncrNo || '-'}</span>
              {row.ncrDocUrl && <a href={fileUrl(row.ncrDocUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold underline"><FileWarning size={12} /> {row.ncrDocName || 'View NCR'}</a>}
              {row.replacedByInward && <span className="text-emerald-700">· Replaced → {row.replacedByInward.mirNo}</span>}
            </p>
          )}
          {row.qcReportRemark && (
            <div>
              <p className="text-[13px] font-semibold text-navy-700 mb-1">Report remark</p>
              <p className="text-sm text-gray-700 whitespace-pre-wrap bg-white border border-gray-200 rounded-md p-2">{row.qcReportRemark}</p>
            </div>
          )}
        </FormBlock>

        {(row.documents?.length > 0 || refDocs.length > 0) && (
          <FormBlock title="Attached & reference documents">
            {row.documents?.length > 0 && <DocList docs={row.documents} />}
            {refDocs.length > 0 && <div className="mt-2"><RefDocsList docs={refDocs} /></div>}
          </FormBlock>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t">
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}

// ── Sheet primitives ──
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

// Placeholder for a receipt-level value already printed on the first line of a
// multi-item MIR - repeating the same invoice / vehicle / supplier down every
// line is what made the register look like duplicated rows.
const GroupRepeat = () => (
  <span className="text-gray-200 select-none" title="Same as the line above - one receipt, several items">⋯</span>
);

const PILL_TONES = {
  gray:  'bg-gray-100 text-gray-600 ring-gray-200',
  amber: 'bg-amber-50 text-amber-700 ring-amber-200',
  blue:  'bg-blue-50 text-blue-700 ring-blue-200',
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  red:   'bg-rose-50 text-rose-700 ring-rose-200',
  violet: 'bg-violet-50 text-violet-700 ring-violet-200',
};
const Pill = ({ tone = 'gray', children }) => (
  <span className={`inline-flex items-center text-[9px] font-semibold px-1.5 py-0.5 rounded-full ring-1 ${PILL_TONES[tone]}`}>{children}</span>
);

const ACT_TONES = {
  amber: 'bg-amber-500 hover:bg-amber-600',
  blue:  'bg-blue-600 hover:bg-blue-700',
  green: 'bg-emerald-600 hover:bg-emerald-700',
  violet: 'bg-violet-600 hover:bg-violet-700',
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

// ─── Inward FIM / Customer Property ─────────────────────────────────────
// Records customer-supplied material (FIM) and accepts it into Products.
// Created ProductBatches are tagged FIM and linked back to the originating
// inward gate pass so we can trace each batch back to the customer.
function FromGatePassMode({ canEdit }) {
  const [view, setView] = useState('accepted'); // 'pending' | 'accepted'
  const [gatePasses, setGatePasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);
  const [showRecord, setShowRecord] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);

  const load = () => {
    setLoading(true);
    const status = view === 'pending' ? 'PENDING_ACCEPTANCE' : 'ACCEPTED';
    api.get('/gatepasses', { params: { direction: 'INWARD', status, limit: 100 } })
      .then(({ data }) => setGatePasses(data.gatePasses || []))
      .catch(() => setGatePasses([]))
      .finally(() => setLoading(false));
  };

  useEffect(load, [localRefresh, view]);

  if (selected) {
    return (
      <AcceptInwardForm
        gatePass={selected}
        canEdit={canEdit && view === 'pending'}
        onCancel={() => setSelected(null)}
        onComplete={() => { setSelected(null); load(); }}
      />
    );
  }

  const viewBtn = (key, label) => (
    <button
      onClick={() => setView(key)}
      className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
        view === key
          ? 'bg-navy-700 text-white border-navy-700'
          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div>
      <div className="flex items-center justify-between mb-3 gap-3 flex-wrap">
        <h3 className="text-lg font-semibold text-gray-800">
          {view === 'pending' ? 'FIM Awaiting Acceptance' : 'Accepted FIM Inward'}
        </h3>
        <div className="flex items-center gap-2">
          {viewBtn('accepted', 'Accepted')}
          {viewBtn('pending', 'Pending')}
          {canEdit && (
            <Button onClick={() => setShowRecord(true)}>
              <Plus size={14} /> Record Inward (FIM)
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-gray-500 mb-3">
        Items recorded here are added to stock immediately - no separate acceptance step. They show up under
        the FIM Status tab straight away.
      </p>
      {loading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : gatePasses.length === 0 ? (
        <Card className="text-center text-gray-500 py-8">
          {view === 'pending'
            ? 'No legacy inward entries awaiting acceptance. New ones are inwarded automatically on submission.'
            : 'No accepted FIM gate passes yet. Click “Record Inward (FIM)” when customer material arrives.'}
        </Card>
      ) : (
        <>
          {view === 'pending' && (
            <div className="mb-3 text-xs text-amber-700">
              The entries below were created before auto-acceptance was enabled and still need to be processed.
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {gatePasses.map(g => {
              const pending = (g.items || []).filter(i => (i.inwardedQty || 0) < (i.quantity || 0));
              const inwardedCount = (g.items || []).length - pending.length;
              return (
                <Card key={g.id} className="cursor-pointer hover:border-navy-400 hover:shadow-md transition-all border border-gray-200"
                  onClick={() => setSelected(g)}>
                  <div className="flex items-start justify-between mb-2">
                    <h4 className="font-semibold text-navy-700">{g.fimNumber || g.passNumber}</h4>
                    <Badge color={view === 'pending' ? 'yellow' : 'green'}>
                      {view === 'pending' ? 'Pending Acceptance' : 'Accepted'}
                    </Badge>
                  </div>
                  <div className="text-xs text-gray-600 space-y-1">
                    {g.fimNumber && <div className="font-mono text-[11px] text-gray-500">{g.passNumber}</div>}
                    <div><span className="text-gray-500">Customer:</span> {g.customerName || '-'}</div>
                    <div><span className="text-gray-500">Customer GP:</span> {g.customerGatePassNo || '-'}{g.customerGatePassDate ? ` (${formatDate(g.customerGatePassDate)})` : ''}</div>
                    <div>
                      <span className="text-gray-500">Items {view === 'pending' ? 'pending' : 'accepted'}:</span>{' '}
                      {view === 'pending' ? pending.length : inwardedCount} of {g.items?.length || 0}
                    </div>
                    {(g.testReports || []).length > 0 && (
                      <div className="inline-flex items-center gap-1 text-[11px] text-navy-700 font-medium">
                        <FlaskConical size={11} />
                        {g.testReports.length} test report{g.testReports.length === 1 ? '' : 's'} - open to view
                      </div>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        </>
      )}

      {showRecord && canEdit && (
        <RecordInwardModal
          onClose={() => setShowRecord(false)}
          onCreated={() => { setShowRecord(false); setView('accepted'); setLocalRefresh(k => k + 1); }}
        />
      )}
    </div>
  );
}

// ─── Record Inward Modal ────────────────────────────────────────────────
// Captures customer FIM details and posts an INWARD gate pass (inwardKind
// STORES). STORES inward auto-accepts into the product list immediately.
// `_key` is a client-only row identity so an in-flight test-report upload still
// lands on the right row after rows are added/removed. It never goes to the API.
let inwardRowSeq = 0;
const blankInwardItem = () => ({
  _key: `row-${++inwardRowSeq}`,
  description: '', quantity: '', unit: 'pcs',
  dispatchedTo: '', itemPurpose: '', probableReturnDate: '',
  itemPassType: 'RETURNABLE', gatePassDetails: '', transportation: '',
  contactPersonDetails: '', remarks: '',
  // Customer test reports / material certificates for this line ([{url,name,mimeType}]).
  testReports: [],
});

function RecordInwardModal({ onClose, onCreated }) {
  const [passNumber, setPassNumber] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerGatePassNo, setCustomerGatePassNo] = useState('');
  const [customerGatePassDate, setCustomerGatePassDate] = useState('');
  const [customerGpDocType, setCustomerGpDocType] = useState('ORIGINAL');
  const [customerGpPdf, setCustomerGpPdf] = useState(null);
  const [vehicleNo, setVehicleNo] = useState('');
  const [driverName, setDriverName] = useState('');
  const [gpRequisitionNo, setGpRequisitionNo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [items, setItems] = useState([blankInwardItem()]);
  // Test reports that cover the consignment as a whole (one cert for every line).
  const [entryReports, setEntryReports] = useState([]);
  const [entryUpload, setEntryUpload] = useState({ uploading: false, error: '' });
  // Per-row upload state, keyed by the row's `_key`: { [_key]: { uploading, error } }.
  const [itemUpload, setItemUpload] = useState({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const updateItem = (idx, k, v) => {
    const copy = [...items];
    copy[idx] = { ...copy[idx], [k]: v };
    setItems(copy);
  };
  const addItem = () => setItems([...items, blankInwardItem()]);
  const removeItem = (idx) => {
    if (items.length === 1) return;
    const dropped = items[idx];
    setItems(items.filter((_, i) => i !== idx));
    // Drop the row's upload state too, so a stale "uploading" flag can't block submit.
    setItemUpload((s) => {
      const { [dropped._key]: _removed, ...rest } = s;
      return rest;
    });
  };

  // Extension + size guard before we start a (potentially slow) upload.
  const validateReportFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return { ok: false, error: '' };
    for (const f of files) {
      if (!TR_EXT_RE.test(f.name)) return { ok: false, error: 'Allowed: PDF, JPG, PNG, DWG, DOC, XLS, ZIP' };
      if (f.size > TR_MAX_MB * 1024 * 1024) return { ok: false, error: `Max ${TR_MAX_MB} MB per file` };
    }
    return { ok: true, files };
  };

  // Files are stored server-side first; the returned {url,name,mimeType} refs
  // then travel with the FIM entry payload on submit.
  const uploadReports = async (files) => {
    const fd = new FormData();
    files.forEach((f) => fd.append('files', f));
    const { data } = await api.post('/gatepasses/upload-test-report', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return data.files || (data.url ? [{ url: data.url, name: data.name }] : []);
  };

  const addEntryReports = async (fileList) => {
    const v = validateReportFiles(fileList);
    if (!v.ok) { if (v.error) setEntryUpload({ uploading: false, error: v.error }); return; }
    setEntryUpload({ uploading: true, error: '' });
    try {
      const uploaded = await uploadReports(v.files);
      setEntryReports((prev) => [...prev, ...uploaded]);
      setEntryUpload({ uploading: false, error: '' });
    } catch (err) {
      setEntryUpload({ uploading: false, error: err.response?.data?.error || 'Upload failed' });
    }
  };
  const removeEntryReport = (fi) => setEntryReports((prev) => prev.filter((_, i) => i !== fi));

  const addItemReports = async (rowKey, fileList) => {
    const v = validateReportFiles(fileList);
    if (!v.ok) { if (v.error) setItemUpload((s) => ({ ...s, [rowKey]: { uploading: false, error: v.error } })); return; }
    setItemUpload((s) => ({ ...s, [rowKey]: { uploading: true, error: '' } }));
    try {
      const uploaded = await uploadReports(v.files);
      // Resolve the row by key, not index - rows may have moved while uploading.
      setItems((prev) => prev.map((row) => (row._key === rowKey
        ? { ...row, testReports: [...(row.testReports || []), ...uploaded] }
        : row)));
      setItemUpload((s) => ({ ...s, [rowKey]: { uploading: false, error: '' } }));
    } catch (err) {
      setItemUpload((s) => ({ ...s, [rowKey]: { uploading: false, error: err.response?.data?.error || 'Upload failed' } }));
    }
  };
  const removeItemReport = (rowKey, fi) => setItems((prev) => prev.map((row) => (row._key === rowKey
    ? { ...row, testReports: (row.testReports || []).filter((_, i) => i !== fi) }
    : row)));

  const submit = async () => {
    setError('');
    if (!passNumber.trim()) return setError('Gate pass number is required');
    if (!customerName.trim()) return setError('Customer name is required');
    if (!customerGatePassNo.trim()) return setError("Customer's gate pass number is required");
    if (items.some(i => !i.description.trim())) return setError('Each item needs a name/description');
    if (items.some(i => !i.quantity || Number(i.quantity) <= 0)) return setError('Each item needs a positive quantity');
    if (items.some(i => i.itemPassType === 'RETURNABLE' && !i.probableReturnDate)) {
      return setError('Returnable items need a probable date of return');
    }
    if (entryUpload.uploading || Object.values(itemUpload).some(u => u?.uploading)) {
      return setError('Wait for the test report upload to finish');
    }

    setSaving(true);
    try {
      const reportRefs = (list) => (list || []).map(r => ({ url: r.url, name: r.name, mimeType: r.mimeType || null }));
      const itemsPayload = items.map(i => ({
        description: i.description.trim(),
        quantity: Number(i.quantity),
        unit: i.unit || 'pcs',
        dispatchedTo: i.dispatchedTo?.trim() || null,
        itemPurpose: i.itemPurpose?.trim() || null,
        probableReturnDate: i.probableReturnDate || null,
        itemPassType: i.itemPassType || null,
        gatePassDetails: i.gatePassDetails?.trim() || null,
        transportation: i.transportation?.trim() || null,
        contactPersonDetails: i.contactPersonDetails?.trim() || null,
        remarks: i.remarks?.trim() || null,
        testReports: reportRefs(i.testReports),
      }));
      const entryReportsPayload = reportRefs(entryReports);

      // Use multipart when a PDF is attached so the server can store the file alongside the GP record.
      if (customerGpPdf) {
        const fd = new FormData();
        fd.append('direction', 'INWARD');
        fd.append('inwardKind', 'STORES');
        fd.append('passNumber', passNumber.trim());
        if (remarks.trim()) fd.append('remarks', remarks.trim());
        fd.append('customerName', customerName.trim());
        fd.append('customerGatePassNo', customerGatePassNo.trim());
        if (customerGatePassDate) fd.append('customerGatePassDate', customerGatePassDate);
        fd.append('customerGpDocType', customerGpDocType);
        if (vehicleNo.trim()) fd.append('vehicleNo', vehicleNo.trim());
        if (driverName.trim()) fd.append('driverName', driverName.trim());
        if (gpRequisitionNo.trim()) fd.append('gpRequisitionNo', gpRequisitionNo.trim());
        fd.append('customerGpPdf', customerGpPdf);
        fd.append('items', JSON.stringify(itemsPayload));
        // Already-uploaded test report references - the server parses this JSON.
        fd.append('testReports', JSON.stringify(entryReportsPayload));
        await api.post('/gatepasses', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      } else {
        await api.post('/gatepasses', {
          direction: 'INWARD',
          inwardKind: 'STORES',
          passNumber: passNumber.trim(),
          remarks: remarks.trim() || undefined,
          customerName: customerName.trim(),
          customerGatePassNo: customerGatePassNo.trim(),
          customerGatePassDate: customerGatePassDate || null,
          customerGpDocType,
          vehicleNo: vehicleNo.trim() || null,
          driverName: driverName.trim() || null,
          gpRequisitionNo: gpRequisitionNo.trim() || null,
          items: itemsPayload,
          testReports: entryReportsPayload,
        });
      }
      onCreated();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to record inward entry');
    }
    setSaving(false);
  };

  const cellInput = "w-full px-2 py-1.5 border border-gray-300 rounded text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700";

  return (
    <Modal isOpen onClose={onClose} title="FIM / Customer Property Register Entry" size="full">
      <div className="space-y-5">
        {error && <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

        <p className="text-xs text-gray-500">
          Enter the Gate Pass No. below; the FIM No. (RAPS/FIM/&lt;FY&gt;/&lt;count&gt;) and Date are auto-generated on submit. Returned Date and Return-by Vehicle/Driver are filled later when the material is sent back.
        </p>

        {/* Register header - applies to every row in this entry */}
        <div className="p-3 bg-blue-50 border border-blue-200 rounded space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Input label="Gate Pass No. *" value={passNumber} onChange={e => setPassNumber(e.target.value)} placeholder="Enter the gate pass number" />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">FIM No.</label>
              <div className="px-3 py-2 border border-dashed border-gray-300 rounded-md text-sm text-gray-500 bg-white">
                Auto: RAPS/FIM/&lt;FY&gt;/&lt;next&gt;
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Date</label>
              <div className="px-3 py-2 border border-dashed border-gray-300 rounded-md text-sm text-gray-500 bg-white">
                {new Date().toLocaleDateString()}
              </div>
            </div>
            <Input label="Customer *" value={customerName} onChange={e => setCustomerName(e.target.value)} placeholder="e.g. ABC Pvt. Ltd." />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Input label="Gate Pass Requisition No." value={gpRequisitionNo} onChange={e => setGpRequisitionNo(e.target.value)} placeholder="Internal reference (if any)" />
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Input label="Vehicle No." value={vehicleNo} onChange={e => setVehicleNo(e.target.value)} placeholder="e.g. AP 31 CD 1234" />
            <Input label="Driver name / sign" value={driverName} onChange={e => setDriverName(e.target.value)} placeholder="Driver name" />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Invoice / DC / Gate Pass Type *</label>
              <select
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700"
                value={customerGpDocType}
                onChange={e => setCustomerGpDocType(e.target.value)}
              >
                <option value="ORIGINAL">Original</option>
                <option value="DUPLICATE">Duplicate</option>
              </select>
            </div>
            <Input type="date" label="Customer's GP date" value={customerGatePassDate} onChange={e => setCustomerGatePassDate(e.target.value)} />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Input label="Invoice / DC / Gate Pass Details *" value={customerGatePassNo} onChange={e => setCustomerGatePassNo(e.target.value)} placeholder="Customer's GP / DC / Invoice number" />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Upload GP / DC / Invoice PDF (optional)</label>
              <input
                type="file"
                accept="application/pdf"
                onChange={e => {
                  const f = e.target.files?.[0] || null;
                  if (f && !checkFileSize(f)) { e.target.value = ''; return; }
                  setCustomerGpPdf(f);
                }}
                className="w-full text-sm file:mr-2 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-navy-700 file:text-white hover:file:bg-navy-800"
              />
              {customerGpPdf && (
                <div className="mt-1 text-xs text-gray-500 truncate" title={customerGpPdf.name}>
                  {customerGpPdf.name}
                </div>
              )}
            </div>
          </div>

          {/* Test reports covering the whole consignment. Per-item reports go in
              the "Test Reports" column of the items table below. */}
          <div className="border border-blue-200 bg-white rounded p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-gray-700">
                Test reports / material certificates <span className="text-gray-400 font-normal">(for the whole entry - optional)</span>
              </span>
              <label className="inline-flex items-center gap-1 cursor-pointer text-xs font-medium text-navy-700 hover:underline">
                <Upload size={12} />
                {entryUpload.uploading ? 'Uploading…' : (entryReports.length ? 'Add more' : 'Attach files')}
                <input
                  type="file"
                  multiple
                  accept={TR_ACCEPT}
                  className="hidden"
                  disabled={entryUpload.uploading}
                  onChange={(e) => { addEntryReports(e.target.files); e.target.value = ''; }}
                />
              </label>
            </div>
            {entryReports.length > 0 && (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {entryReports.map((f, fi) => (
                  <span key={f.url || fi} className="inline-flex items-center gap-1 text-xs">
                    <a href={fileUrl(f.url)} target="_blank" rel="noreferrer"
                      className="inline-flex items-center gap-1 text-navy-700 hover:underline truncate max-w-[220px]" title={f.name}>
                      <Paperclip size={10} /> {f.name || 'file'}
                    </a>
                    <button type="button" onClick={() => removeEntryReport(fi)}
                      className="text-gray-400 hover:text-red-600" title="Remove"><X size={11} /></button>
                  </span>
                ))}
              </div>
            )}
            {entryUpload.error && <div className="text-[11px] text-red-600">{entryUpload.error}</div>}
            <div className="text-[11px] text-gray-400">
              Any format (PDF, image, DWG, DOC, XLS, ZIP), up to {TR_MAX_MB} MB each. Visible to everyone on the FIM register and the product's FIM tab.
            </div>
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-3">
            <h4 className="font-medium text-gray-800">Items</h4>
            <Button variant="secondary" size="sm" onClick={addItem}><Plus size={14} /> Add row</Button>
          </div>

          <div className="border border-gray-200 rounded-md overflow-x-auto">
            <table className="w-full text-sm" style={{ minWidth: 1400 }}>
              <colgroup>
                <col style={{ width: '36px' }} />
                <col style={{ width: '220px' }} />
                <col style={{ width: '80px' }} />
                <col style={{ width: '80px' }} />
                <col style={{ width: '160px' }} />
                <col style={{ width: '140px' }} />
                <col style={{ width: '170px' }} />
                <col style={{ width: '130px' }} />
                <col style={{ width: '180px' }} />
                <col style={{ width: '200px' }} />
                <col style={{ width: '40px' }} />
              </colgroup>
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr className="text-left">
                  <th className="px-3 py-2.5 text-center font-medium">#</th>
                  <th className="px-3 py-2.5 font-medium">Item Description</th>
                  <th className="px-3 py-2.5 text-center font-medium">Quantity</th>
                  <th className="px-3 py-2.5 text-center font-medium">UOM</th>
                  <th className="px-3 py-2.5 font-medium">Purpose</th>
                  <th className="px-3 py-2.5 font-medium">Probable Return Date</th>
                  <th className="px-3 py-2.5 font-medium">Issued to Dept / Person</th>
                  <th className="px-3 py-2.5 font-medium">Pass Type</th>
                  <th className="px-3 py-2.5 font-medium">Remarks</th>
                  <th className="px-3 py-2.5 font-medium">Test Reports</th>
                  <th className="px-2 py-2.5"></th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => (
                  <tr key={it._key} className="border-t border-gray-100 align-top">
                    <td className="px-3 py-2 text-center text-gray-500">{idx + 1}</td>
                    <td className="px-2 py-2">
                      <input className={cellInput}
                        value={it.description} onChange={e => updateItem(idx, 'description', e.target.value)} />
                    </td>
                    <td className="px-2 py-2">
                      <input type="number" min="0" step="any" className={`${cellInput} text-right`}
                        value={it.quantity} onChange={e => updateItem(idx, 'quantity', e.target.value)} />
                    </td>
                    <td className="px-2 py-2">
                      <select className={`${cellInput} text-center`}
                        value={it.unit} onChange={e => updateItem(idx, 'unit', e.target.value)}>
                        {UOM_OPTIONS.map((u) => <option key={u} value={u}>{u}</option>)}
                      </select>
                    </td>
                    <td className="px-2 py-2">
                      <input className={cellInput}
                        value={it.itemPurpose} onChange={e => updateItem(idx, 'itemPurpose', e.target.value)} />
                    </td>
                    <td className="px-2 py-2">
                      <input type="date" className={cellInput}
                        value={it.probableReturnDate} onChange={e => updateItem(idx, 'probableReturnDate', e.target.value)}
                        disabled={it.itemPassType !== 'RETURNABLE'} />
                    </td>
                    <td className="px-2 py-2">
                      <input className={cellInput}
                        placeholder="Dept / person"
                        value={it.dispatchedTo} onChange={e => updateItem(idx, 'dispatchedTo', e.target.value)} />
                    </td>
                    <td className="px-2 py-2">
                      <select className={cellInput}
                        value={it.itemPassType} onChange={e => updateItem(idx, 'itemPassType', e.target.value)}>
                        <option value="RETURNABLE">Returnable</option>
                        <option value="NON_RETURNABLE">Non-Returnable</option>
                      </select>
                    </td>
                    <td className="px-2 py-2">
                      <input className={cellInput}
                        value={it.remarks} onChange={e => updateItem(idx, 'remarks', e.target.value)} />
                    </td>
                    <td className="px-2 py-2">
                      <label className="inline-flex items-center gap-1 cursor-pointer text-xs font-medium text-navy-700 hover:underline">
                        <Upload size={11} />
                        {itemUpload[it._key]?.uploading
                          ? 'Uploading…'
                          : ((it.testReports || []).length ? 'Add more' : 'Attach')}
                        <input
                          type="file"
                          multiple
                          accept={TR_ACCEPT}
                          className="hidden"
                          disabled={itemUpload[it._key]?.uploading}
                          onChange={e => { addItemReports(it._key, e.target.files); e.target.value = ''; }}
                        />
                      </label>
                      {(it.testReports || []).length > 0 && (
                        <div className="mt-1 space-y-0.5">
                          {it.testReports.map((f, fi) => (
                            <div key={f.url || fi} className="flex items-center gap-1">
                              <a href={fileUrl(f.url)} target="_blank" rel="noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] text-navy-700 hover:underline truncate max-w-[150px]" title={f.name}>
                                <Paperclip size={9} /> {f.name || 'file'}
                              </a>
                              <button type="button" onClick={() => removeItemReport(it._key, fi)}
                                className="text-gray-400 hover:text-red-600 shrink-0" title="Remove"><X size={10} /></button>
                            </div>
                          ))}
                        </div>
                      )}
                      {itemUpload[it._key]?.error && (
                        <div className="text-[10px] text-red-600 mt-0.5">{itemUpload[it._key].error}</div>
                      )}
                    </td>
                    <td className="px-2 py-2 text-center">
                      <button onClick={() => removeItem(idx)} className="text-red-500 hover:text-red-700 disabled:opacity-30"
                        disabled={items.length === 1} title="Remove row">
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-400 mt-1.5">
            Returned Date and Return-by Vehicle / Driver columns appear in the FIM register once the material is sent back via Delivery Challan.
          </p>
        </div>

        <Textarea label="Entry-level remarks (optional)" value={remarks} onChange={e => setRemarks(e.target.value)} rows={2} />

        <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>
            <Send size={14} /> {saving ? 'Submitting…' : 'Record Inward'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function AcceptInwardForm({ gatePass, onCancel, onComplete, canEdit }) {
  const items = (gatePass.items || []).filter(i => (i.inwardedQty || 0) < (i.quantity || 0));
  // Customer test reports - entry-level ones carry no line id; the rest hang off
  // their line. Shown for every entry, whether it still needs acceptance or not.
  const entryTestReports = (gatePass.testReports || []).filter(r => !r.gatePassItemId);
  const itemsWithReports = (gatePass.items || []).filter(i => (i.testReports || []).length > 0);
  const [products, setProducts] = useState([]);
  const [rows, setRows] = useState(
    items.map(i => ({
      itemId: i.id,
      description: i.description,
      quantity: i.quantity,
      inwardedQty: i.inwardedQty || 0,
      unit: i.unit || 'pcs',
      probableReturnDate: i.probableReturnDate,
      itemPassType: i.itemPassType,
      // Form state
      mode: 'new', // 'new' | 'existing'
      productId: '',
      newName: i.description,
      newMaterialType: 'Others',
      acceptQty: (i.quantity || 0) - (i.inwardedQty || 0),
      batchNumber: '',
    }))
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/products', { params: { limit: 'all' } })
      .then(({ data }) => setProducts(data.products || []))
      .catch(() => setProducts([]));
  }, []);

  const update = (idx, field, value) => {
    const copy = [...rows];
    copy[idx] = { ...copy[idx], [field]: value };
    setRows(copy);
  };

  const submit = async () => {
    setError('');
    for (const r of rows) {
      const qty = parseFloat(r.acceptQty);
      const remaining = r.quantity - r.inwardedQty;
      if (!qty || qty <= 0) return setError(`Enter accept qty for ${r.description}`);
      if (qty > remaining + 1e-9) return setError(`${r.description}: cannot accept ${qty} (only ${remaining} pending)`);
      if (r.mode === 'existing' && !r.productId) return setError(`${r.description}: select a product or switch to "New product"`);
      if (r.mode === 'new' && !r.newName.trim()) return setError(`${r.description}: new product name is required`);
    }

    setSaving(true);
    try {
      await api.put(`/gatepasses/${gatePass.id}/accept-inward`, {
        items: rows.map(r => ({
          itemId: r.itemId,
          quantity: parseFloat(r.acceptQty),
          batchNumber: r.batchNumber || undefined,
          productId: r.mode === 'existing' ? r.productId : undefined,
          newProduct: r.mode === 'new' ? {
            name: r.newName.trim(),
            materialType: r.newMaterialType,
            unit: r.unit || 'pcs',
          } : undefined,
        })),
      });
      onComplete();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to accept inward gate pass');
    }
    setSaving(false);
  };

  const cellInput = "w-full px-2 py-1.5 border border-gray-300 rounded text-sm focus:outline-none focus:ring-1 focus:ring-navy-700 focus:border-navy-700";

  return (
    <Card>
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="font-semibold text-navy-700">{gatePass.fimNumber || gatePass.passNumber}</h3>
          <p className="text-xs text-gray-500">
            Customer: <strong>{gatePass.customerName}</strong> · Customer GP <strong>{gatePass.customerGatePassNo}</strong>
            {gatePass.customerGatePassDate ? ` (${formatDate(gatePass.customerGatePassDate)})` : ''}
            {' · '}
            Type: <strong>{gatePass.passType === 'NON_RETURNABLE' ? 'Non-Returnable' : 'Returnable'}</strong>
          </p>
        </div>
        <Button variant="secondary" onClick={onCancel}>Back to list</Button>
      </div>

      <div className="mb-3 p-3 bg-blue-50 border border-blue-200 rounded text-xs text-blue-900">
        <strong>FIM (Free Issue Material):</strong> these items belong to the customer. Each accepted item creates (or adds to) a Product
        and marks the resulting batch as <em>FIM</em>, linked to this gate pass so the product can be traced back to the customer.
      </div>

      {/* Customer test reports recorded with this FIM entry - read-only for everyone. */}
      {(entryTestReports.length > 0 || itemsWithReports.length > 0 || gatePass.customerGpPdfUrl) && (
        <div className="mb-3 p-3 border border-gray-200 rounded bg-gray-50 text-xs space-y-2">
          <div className="font-medium text-gray-700 flex items-center gap-1.5">
            <FlaskConical size={13} className="text-navy-700" /> Test reports & documents
          </div>
          {gatePass.customerGpPdfUrl && (
            <a href={fileUrl(gatePass.customerGpPdfUrl)} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1 text-navy-700 hover:underline">
              <FileText size={11} /> Customer GP / DC / Invoice document
            </a>
          )}
          <TestReportLinks items={entryTestReports} label="Whole entry:" />
          {itemsWithReports.map(i => (
            <div key={i.id} className="flex flex-wrap items-start gap-x-2 gap-y-1">
              <span className="text-gray-500 shrink-0">{i.description}:</span>
              <TestReportLinks items={i.testReports} />
            </div>
          ))}
          {entryTestReports.length === 0 && itemsWithReports.length === 0 && (
            <div className="text-gray-400">No test reports were attached to this entry.</div>
          )}
        </div>
      )}

      {error && <div className="p-3 mb-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded">{error}</div>}

      <div className="space-y-4">
        {rows.map((r, idx) => (
          <div key={r.itemId} className="border border-gray-200 rounded p-3 bg-gray-50">
            <div className="flex items-center justify-between mb-2">
              <div>
                <span className="font-medium text-gray-800">{r.description}</span>
                <span className="ml-2 text-xs text-gray-500">
                  on gatepass: {r.quantity} {r.unit} · pending: {(r.quantity - r.inwardedQty).toFixed(2)} {r.unit}
                </span>
              </div>
              <Badge color={r.itemPassType === 'NON_RETURNABLE' ? 'orange' : 'blue'}>
                {r.itemPassType === 'NON_RETURNABLE' ? 'Non-Returnable' : 'Returnable'}
              </Badge>
            </div>

            <div className="flex gap-3 text-xs mb-2">
              <label className="inline-flex items-center gap-1.5">
                <input type="radio" checked={r.mode === 'new'} onChange={() => update(idx, 'mode', 'new')} />
                Create new product
              </label>
              <label className="inline-flex items-center gap-1.5">
                <input type="radio" checked={r.mode === 'existing'} onChange={() => update(idx, 'mode', 'existing')} />
                Add to existing product
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-sm">
              {r.mode === 'new' ? (
                <>
                  <div className="md:col-span-2">
                    <label className="block text-xs text-gray-500 mb-1">Product name *</label>
                    <input className={cellInput}
                      value={r.newName} onChange={(e) => update(idx, 'newName', e.target.value)} />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Material type</label>
                    <select className={cellInput}
                      value={r.newMaterialType} onChange={(e) => update(idx, 'newMaterialType', e.target.value)}>
                      {MATERIAL_TYPE_OPTIONS.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </div>
                </>
              ) : (
                <div className="md:col-span-3">
                  <label className="block text-xs text-gray-500 mb-1">Pick product *</label>
                  <select className={cellInput}
                    value={r.productId} onChange={(e) => update(idx, 'productId', e.target.value)}>
                    <option value="">- Select existing product -</option>
                    {products.map(p => (
                      <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs text-gray-500 mb-1">Accept qty * ({r.unit})</label>
                <input type="number" min="0" step="any" className={cellInput}
                  value={r.acceptQty} onChange={(e) => update(idx, 'acceptQty', e.target.value)} />
              </div>

              <div className="md:col-span-4">
                <label className="block text-xs text-gray-500 mb-1">Batch number (optional)</label>
                <input className={cellInput}
                  value={r.batchNumber} onChange={(e) => update(idx, 'batchNumber', e.target.value)} />
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="flex justify-end gap-3 mt-4">
        <Button variant="secondary" onClick={onCancel}>Back to list</Button>
        {canEdit && (
          <Button onClick={submit} disabled={saving || rows.length === 0}>
            {saving ? 'Saving…' : 'Accept & Inward FIM'}
          </Button>
        )}
      </div>
    </Card>
  );
}
