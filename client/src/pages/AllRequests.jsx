import { useState, useEffect } from 'react';
import api from '../api/axios';
import { useAutoRefresh } from '../context/NotificationContext';
import Card from '../components/ui/Card';
import Badge from '../components/ui/Badge';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Modal from '../components/ui/Modal';
import Pagination from '../components/shared/Pagination';
import DateRangeFilter from '../components/shared/DateRangeFilter';
import DownloadPdfButton from '../components/pdf/DownloadPdfButton';
import MaterialIssuePdf from '../components/pdf/MaterialIssuePdf';
import { formatDateTime } from '../utils/formatters';
import { ScrollText } from 'lucide-react';
import PageHero from '../components/shared/PageHero';
import MivWorkflowGuide, { mivAudienceFor } from '../components/shared/MivWorkflowGuide';
import { useAuth } from '../context/AuthContext';

export default function AllRequests() {
  const { user } = useAuth();
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');
  const [showDetail, setShowDetail] = useState(null);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [reload, setReload] = useState(0);
  // Offsite admin-approval working state: per-line approved qty + busy flag.
  const [approveQtys, setApproveQtys] = useState({});
  const [busy, setBusy] = useState(false);
  const refreshKey = useAutoRefresh();

  useEffect(() => {
    setLoading(true);
    api.get('/requests', { params: { status: statusFilter || undefined, page, limit: 20, fromDate: fromDate || undefined, toDate: toDate || undefined } })
      .then(({ data }) => { setRequests(data.requests); setTotalPages(data.totalPages); })
      .finally(() => setLoading(false));
  }, [page, statusFilter, fromDate, toDate, refreshKey, reload]);

  // Seed editable approved quantities whenever an offsite PENDING MIV is opened.
  useEffect(() => {
    if (showDetail?.unit?.isOffsite && showDetail.status === 'PENDING') {
      const seed = {};
      (showDetail.items || []).forEach((it) => { seed[it.id] = it.quantity; });
      setApproveQtys(seed);
    }
  }, [showDetail]);

  // Only ADMIN can act; SAFETY/PLANNING view this page read-only.
  const isOffsitePending = user?.role === 'ADMIN' && showDetail?.unit?.isOffsite && showDetail.status === 'PENDING';

  const approveOffsite = async () => {
    setBusy(true);
    try {
      const items = (showDetail.items || []).map((it) => ({ id: it.id, approvedQty: Number(approveQtys[it.id] ?? it.quantity) }));
      await api.put(`/requests/${showDetail.id}/admin-approve`, { items });
      setShowDetail(null);
      setReload((x) => x + 1);
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to approve');
    }
    setBusy(false);
  };

  const rejectOffsite = async () => {
    const reason = prompt('Reason for rejecting this MIV?');
    if (reason === null) return;
    setBusy(true);
    try {
      await api.put(`/requests/${showDetail.id}/reject`, { clearanceNotes: reason || 'Rejected' });
      setShowDetail(null);
      setReload((x) => x + 1);
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to reject');
    }
    setBusy(false);
  };

  const statusColor = (s) => ({
    PENDING: 'yellow', APPROVED: 'green', PARTIAL: 'orange', COLLECTED: 'blue', REJECTED: 'red', CANCELLED: 'gray'
  }[s] || 'gray');

  const statuses = ['', 'PENDING', 'COLLECTED', 'REJECTED', 'CANCELLED'];

  return (
    <div className="space-y-6">
      <PageHero
        title="All MIV Requests"
        subtitle="Every MIV request across the plant - filter by status and date range."
        eyebrow="Stores Oversight"
        icon={ScrollText}
      />

      {/* Admin gets the approval flow (offsite MIVs stop here and nowhere else);
          Accounts / Finance / Planning get the watch-only version. Folded away by
          default so it never sits on top of the queue. */}
      <MivWorkflowGuide audience={mivAudienceFor(user, 'OVERSIGHT')} defaultOpen={false} />

      <div className="flex flex-wrap items-end gap-4">
        <div className="flex gap-1 p-1 bg-gray-100 rounded-lg w-fit">
          {statuses.map(s => (
            <button key={s} onClick={() => { setStatusFilter(s); setPage(1); }}
              className={`px-4 py-1.5 text-sm rounded-md transition-colors ${
                statusFilter === s ? 'bg-white text-navy-700 font-medium shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >{s || 'ALL'}</button>
          ))}
        </div>
        <DateRangeFilter fromDate={fromDate} toDate={toDate} onFromChange={(v) => { setFromDate(v); setPage(1); }} onToChange={(v) => { setToDate(v); setPage(1); }} />
      </div>

      <Card>
        {loading ? (
          <div className="flex justify-center py-8">
            <div className="w-8 h-8 border-4 border-navy-700 border-t-transparent rounded-full animate-spin" />
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Request #</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Manager</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Unit</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Items</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Status</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Against PR</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Created</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Cleared</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Collected</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">MIV</th>
                  </tr>
                </thead>
                <tbody>
                  {requests.length === 0 ? (
                    <tr><td colSpan={10} className="px-3 py-4 text-center text-gray-400">No requests found</td></tr>
                  ) : requests.map((r, i) => (
                    <tr key={r.id} className={`border-b border-gray-100 transition-colors ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'} hover:bg-navy-50 cursor-pointer`} onClick={() => setShowDetail(r)} PrimordialIndex={i}>
                      <td className="px-3 py-2 font-medium text-navy-700">{r.requestNumber}</td>
                      <td className="px-3 py-2 text-gray-600">{r.manager?.name}</td>
                      <td className="px-3 py-2"><Badge color="blue">{r.unit?.code}</Badge></td>
                      <td className="px-3 py-2 text-gray-600">{r.items?.length}</td>
                      <td className="px-3 py-2"><Badge color={statusColor(r.status)}>{r.status}</Badge></td>
                      <td className="px-3 py-2 text-xs font-mono">
                        {r.purchaseRequest
                          ? <span className="text-green-800 font-semibold">{r.purchaseRequest.requestNumber}</span>
                          : <span className="text-gray-400">-</span>}
                      </td>
                      <td className="px-3 py-2 text-gray-500 text-xs">{formatDateTime(r.createdAt)}</td>
                      <td className="px-3 py-2 text-gray-500 text-xs">{r.clearedAt ? formatDateTime(r.clearedAt) : '-'}</td>
                      <td className="px-3 py-2 text-gray-500 text-xs">{r.collectedAt ? formatDateTime(r.collectedAt) : '-'}</td>
                      <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                        <DownloadPdfButton
                          document={<MaterialIssuePdf data={r} />}
                          fileName={`MIV-${r.issueNo || r.requestNumber}.pdf`}
                          label="MIV PDF"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
          </>
        )}
      </Card>

      <Modal isOpen={!!showDetail} onClose={() => setShowDetail(null)} title={`Request ${showDetail?.requestNumber}`} size="lg">
        {showDetail && (
          <div className="space-y-4">
            <div className="flex justify-end">
              <DownloadPdfButton
                document={<MaterialIssuePdf data={showDetail} />}
                fileName={`MIV-${showDetail.issueNo || showDetail.requestNumber}.pdf`}
                label="Download MIV PDF"
              />
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div><span className="text-gray-500">Manager:</span> <span className="font-medium">{showDetail.manager?.name}</span></div>
              <div><span className="text-gray-500">Unit:</span> <Badge color="blue">{showDetail.unit?.name}</Badge></div>
              <div><span className="text-gray-500">Status:</span> <Badge color={statusColor(showDetail.status)}>{showDetail.status}</Badge></div>
              <div><span className="text-gray-500">Created:</span> <span>{formatDateTime(showDetail.createdAt)}</span></div>
              {showDetail.clearedAt && <div><span className="text-gray-500">Cleared:</span> <span>{formatDateTime(showDetail.clearedAt)}</span></div>}
              {showDetail.collectedAt && <div><span className="text-gray-500">Collected:</span> <span>{formatDateTime(showDetail.collectedAt)}</span></div>}
              {showDetail.workOrder?.workOrderNumber && (
                <div><span className="text-gray-500">Work Order:</span> <span className="font-mono text-xs">{showDetail.workOrder.workOrderNumber}</span></div>
              )}
              {/* Recorded by Stores at clearance. */}
              <div>
                <span className="text-gray-500">Issued against PR:</span>{' '}
                {showDetail.purchaseRequest
                  ? <span className="font-mono font-semibold text-green-800">{showDetail.purchaseRequest.requestNumber}</span>
                  : <span className="text-gray-400 text-xs">Not recorded</span>}
              </div>
            </div>
            {showDetail.notes && <div className="bg-gray-50 rounded-md p-3 text-sm"><span className="text-gray-500">Notes:</span> {showDetail.notes}</div>}
            {showDetail.clearanceNotes && <div className="bg-blue-50 rounded-md p-3 text-sm"><span className="text-blue-600">Clearance:</span> {showDetail.clearanceNotes}</div>}
            {isOffsitePending && (
              <div className="bg-amber-50 border border-amber-200 rounded-md p-3 text-sm text-amber-800">
                Offsite MIV - review and adjust the approved quantities, then approve. Stores will dispatch the material on a gate pass.
              </div>
            )}
            <table className="w-full text-sm">
              <thead><tr className="border-b">
                <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Product</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Requested</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">{isOffsitePending ? 'Approve Qty' : 'Approved'}</th>
              </tr></thead>
              <tbody>
                {showDetail.items?.map((item, i) => (
                  <tr key={item.id} className={`border-b border-gray-100 transition-colors ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'} hover:bg-navy-50`}>
                    <td className="px-3 py-2 text-gray-700">{item.product?.name}</td>
                    <td className="px-3 py-2">{item.quantity} {item.product?.unit}</td>
                    <td className="px-3 py-2">
                      {isOffsitePending ? (
                        <div className="flex items-center gap-2">
                          <Input
                            type="number" min={0} step="any" className="w-24 text-center"
                            value={approveQtys[item.id] ?? item.quantity}
                            onChange={(e) => setApproveQtys((m) => ({ ...m, [item.id]: e.target.value }))}
                          />
                          <span className="text-xs text-gray-500">{item.product?.unit}</span>
                        </div>
                      ) : (
                        item.approvedQty != null ? `${item.approvedQty} ${item.product?.unit}` : '-'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {isOffsitePending && (
              <div className="flex justify-end gap-3 pt-2">
                <Button variant="danger" onClick={rejectOffsite} disabled={busy}>Reject</Button>
                <Button onClick={approveOffsite} disabled={busy}>{busy ? 'Saving…' : 'Approve for Dispatch'}</Button>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
