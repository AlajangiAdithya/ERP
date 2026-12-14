import { useState, useEffect } from 'react';
import { Plus, X, ClipboardList, Truck, CheckCircle, ArrowLeftRight } from 'lucide-react';
import PageHero from '../components/shared/PageHero';
import api from '../api/axios';
import { matchesSearch, productSearchFields } from '../utils/smartSearch';
import { useAutoRefresh } from '../context/NotificationContext';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import Modal from '../components/ui/Modal';
import Input from '../components/ui/Input';
import SearchBar from '../components/shared/SearchBar';
import DateRangeFilter from '../components/shared/DateRangeFilter';
import DownloadPdfButton from '../components/pdf/DownloadPdfButton';
import MaterialIssuePdf from '../components/pdf/MaterialIssuePdf';
import MivWorkflowGuide, { mivAudienceFor } from '../components/shared/MivWorkflowGuide';
import WorkOrderPicker from '../components/shared/WorkOrderPicker';
import { formatDateTime } from '../utils/formatters';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { stockViewFor, canRaiseTransfer } from '../utils/stockOwnership';

export default function MyRequests() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [showDetail, setShowDetail] = useState(null);
  const [products, setProducts] = useState([]);
  const [productSearch, setProductSearch] = useState('');
  // Picker filters - both on by default, so the whole list shows to start with.
  const [showInStock, setShowInStock] = useState(true);
  const [showOutOfStock, setShowOutOfStock] = useState(true);
  const [cartItems, setCartItems] = useState([]);
  const [notes, setNotes] = useState('');
  const [remarks, setRemarks] = useState('');
  const [saving, setSaving] = useState(false);
  // Work orders assigned to this user's unit - offered as a dropdown so an MIV
  // can be tied to the WO it's issued against ("" = No work order).
  const [workOrders, setWorkOrders] = useState([]);
  const [workOrderId, setWorkOrderId] = useState('');
  // Offsite-only: gate passes the central store dispatched to this unit, awaiting
  // (or already given) the manager's receipt acknowledgement.
  const [offsiteGps, setOffsiteGps] = useState([]);
  const [acking, setAcking] = useState(null);
  const refreshKey = useAutoRefresh();

  const fetchRequests = () => {
    setLoading(true);
    api.get('/requests', { params: { limit: 50, fromDate: fromDate || undefined, toDate: toDate || undefined } })
      .then(({ data }) => setRequests(data.requests))
      .finally(() => setLoading(false));
  };

  const fetchOffsiteGps = () => {
    api.get('/requests/offsite/gatepasses')
      .then(({ data }) => setOffsiteGps(data || []))
      .catch(() => setOffsiteGps([]));
  };

  useEffect(() => { fetchRequests(); fetchOffsiteGps(); }, [fromDate, toDate, refreshKey]);

  // Distinct MIV numbers carried on a gate pass (for the GP ↔ MIV mapping column).
  const gpMivNumbers = (gp) => [...new Set((gp.items || []).flatMap(it =>
    (it.mivLinks || []).map(l => l.requestItem?.request?.requestNumber).filter(Boolean)))];

  const ackGatePass = async (gpId) => {
    if (!confirm('Confirm your unit received the materials on this gate pass?')) return;
    setAcking(gpId);
    try {
      await api.put(`/requests/offsite/gatepass/${gpId}/ack`);
      fetchOffsiteGps();
      fetchRequests();
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to acknowledge');
    }
    setAcking(null);
  };

  const loadWorkOrders = () => {
    api.get('/work-orders/assignable')
      .then(({ data }) => setWorkOrders(data.workOrders || []))
      .catch(() => setWorkOrders([]));
  };

  const openCreate = () => {
    api.get('/products', { params: { limit: 'all', includeUnitStock: 'true' } }).then(({ data }) => setProducts(data.products));
    loadWorkOrders();
    setEditingId(null);
    setCartItems([]);
    setNotes('');
    setRemarks('');
    setWorkOrderId('');
    setShowCreate(true);
  };

  const openEdit = (request) => {
    api.get('/products', { params: { limit: 'all', includeUnitStock: 'true' } }).then(({ data }) => setProducts(data.products));
    loadWorkOrders();
    setEditingId(request.id);
    setCartItems((request.items || []).map(item => ({
      productId: item.productId,
      product: item.product,
      quantity: item.quantity,
      purpose: item.purpose || '',
    })));
    setNotes(request.notes || '');
    setRemarks(request.remarks || '');
    setWorkOrderId(request.isRnd ? 'RND' : (request.workOrderId || ''));
    setShowDetail(null);
    setShowCreate(true);
  };

  const addToCart = (product) => {
    if (cartItems.find(i => i.productId === product.id)) return;
    setCartItems([...cartItems, { productId: product.id, product, quantity: '', purpose: '' }]);
  };

  const removeFromCart = (productId) => {
    setCartItems(cartItems.filter(i => i.productId !== productId));
  };

  const updateQty = (productId, qty) => {
    // Kept as typed so decimals work ("2.5", and "2." mid-typing) - materials
    // are issued in kg / litre / metre, not just whole pieces. Read with
    // Number() wherever it is compared or sent.
    setCartItems(cartItems.map(i => i.productId === productId ? { ...i, quantity: qty } : i));
  };

  const updatePurpose = (productId, purpose) => {
    setCartItems(cartItems.map(i => i.productId === productId ? { ...i, purpose } : i));
  };

  const submitRequest = async () => {
    if (cartItems.length === 0) return alert('Add at least one product');
    const badQty = cartItems.find(i => !(Number(i.quantity) > 0));
    if (badQty) return alert(`Enter a quantity above 0 for ${badQty.product?.name || 'each item'}`);
    setSaving(true);
    try {
      const payload = {
        notes: notes || undefined,
        remarks: remarks || undefined,
        // "RND" is the sentinel for the R&D dropdown choice - it clears the WO link.
        workOrderId: workOrderId === 'RND' ? null : (workOrderId || null),
        isRnd: workOrderId === 'RND',
        items: cartItems.map(i => ({
          productId: i.productId,
          quantity: Number(i.quantity),
          purpose: i.purpose || undefined,
        })),
      };
      if (editingId) {
        await api.put(`/requests/${editingId}/edit`, payload);
      } else {
        await api.post('/requests', payload);
      }
      setShowCreate(false);
      setEditingId(null);
      fetchRequests();
    } catch (err) {
      alert(err.response?.data?.error || `Failed to ${editingId ? 'update' : 'create'} request`);
    }
    setSaving(false);
  };

  const cancelRequest = async (requestId) => {
    if (!confirm('Cancel this request?')) return;
    try {
      await api.put(`/requests/${requestId}/cancel`);
      setShowDetail(null);
      fetchRequests();
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to cancel');
    }
  };

  const isInStock = (p) => (Number(p.currentStock) || 0) > 0;
  // Any words in any order, ignoring case / spaces (utils/smartSearch).
  const filteredProducts = products.filter((p) => {
    if (isInStock(p) ? !showInStock : !showOutOfStock) return false;
    return matchesSearch(productSearch, productSearchFields(p));
  });

  // Stock reserved to another unit / department cannot be issued on this user's
  // MIV - the server refuses it. Work out the same split here so the form says
  // so before submit and points at the transfer that unlocks it. Read off the
  // freshly loaded product list (a cart line restored from an existing MIV
  // carries no per-owner stock of its own).
  const stockOf = (productId) => stockViewFor(products.find(p => p.id === productId), user);
  const blockOf = (item) => {
    const view = stockOf(item.productId);
    const qty = Number(item.quantity) || 0;
    if (qty <= view.availableToYou || view.holders.length === 0) return null;
    return { ...view, shortBy: Math.round((qty - view.availableToYou) * 1000) / 1000 };
  };
  const hasBlockedItem = products.length > 0 && cartItems.some(blockOf);
  const mayRaiseTransfer = canRaiseTransfer(user);

  const requestTransfer = (item, holder, shortBy) => {
    const qty = Math.min(shortBy, holder.quantity);
    navigate(`/inventory-transfers?from=${encodeURIComponent(holder.ownerToken)}&product=${item.productId}&qty=${qty}`);
  };

  const statusColor = (s) => ({
    PENDING: 'yellow', APPROVED: 'green', PARTIAL: 'orange', COLLECTED: 'blue', REJECTED: 'red', CANCELLED: 'gray'
  }[s] || 'gray');

  // Org-wide overseers get every MIV from GET /requests instead of just their own
  // (they are excluded from REQUESTER_ROLES server-side). They can still only
  // edit / cancel / collect the ones they raised, so label the extra rows.
  const seesAllMivs = ['PLANNING', 'ACCOUNTING', 'FINANCE', 'ADMIN'].includes(user?.role);

  return (
    <div className="space-y-6">
      <PageHero
        title={seesAllMivs ? 'MIV Requests' : 'My Requests'}
        subtitle={seesAllMivs
          ? 'Every Material Issue Voucher across the org. Raise your own with New Request - you can only edit or collect the ones you raised.'
          : 'Material Issue Voucher requests for your store withdrawals.'}
        eyebrow="MIV"
        icon={ClipboardList}
        actions={<Button onClick={openCreate}><Plus size={16} /> New Request</Button>}
      />

      {/* The flow differs by who is looking: an offsite unit's material travels on
          a gate pass, Logistics also carries other people's, and Accounts/Finance
          draw from a department bucket rather than a unit's. Each gets its own
          version. Offsite units keep it open; everyone else's is a quieter
          reference they can fold away. */}
      <MivWorkflowGuide
        audience={mivAudienceFor(user)}
        defaultOpen={!!user?.unit?.isOffsite}
      />

      <DateRangeFilter fromDate={fromDate} toDate={toDate} onFromChange={setFromDate} onToChange={setToDate} />

      <Card>
        {loading ? (
          <div className="flex justify-center py-8">
            <div className="w-8 h-8 border-4 border-navy-700 border-t-transparent rounded-full animate-spin" />
          </div>
        ) : requests.length === 0 ? (
          <div className="text-center py-8 text-gray-400">
            <p>No requests yet. Create your first product request!</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b">
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Request #</th>
                  {seesAllMivs && <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Raised by</th>}
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Items</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Status</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Notes</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Date</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Actions</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((r, i) => (
                  <tr key={r.id} className={`border-b border-gray-100 transition-colors ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'} hover:bg-navy-50`}>
                    <td className="px-3 py-2 font-medium text-navy-700 cursor-pointer" onClick={() => setShowDetail(r)}>{r.requestNumber}</td>
                    {seesAllMivs && (
                      <td className="px-3 py-2 text-gray-600">
                        {r.managerId === user?.id ? 'You' : (r.manager?.name || '-')}
                        {r.unit?.code ? <span className="text-xs text-gray-400"> · {r.unit.code}</span> : null}
                      </td>
                    )}
                    <td className="px-3 py-2 text-gray-600">{r.items?.length} item(s)</td>
                    <td className="px-3 py-2"><Badge color={statusColor(r.status)}>{r.status}</Badge></td>
                    <td className="px-3 py-2 text-gray-600 max-w-48 truncate">{r.notes || '-'}</td>
                    <td className="px-3 py-2 text-gray-500 text-xs">{formatDateTime(r.createdAt)}</td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <Button size="sm" variant="secondary" onClick={() => setShowDetail(r)}>View</Button>
                        <DownloadPdfButton
                          document={<MaterialIssuePdf data={r} />}
                          fileName={`MIV-${r.issueNo || r.requestNumber}.pdf`}
                          label="MIV PDF"
                        />
                        {r.status === 'PENDING' && r.managerId === user?.id && (
                          <>
                            <Button size="sm" variant="secondary" onClick={() => openEdit(r)}>Edit</Button>
                            <Button size="sm" variant="danger" onClick={() => cancelRequest(r.id)}>Cancel</Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Offsite: gate passes dispatched to this unit - acknowledge receipt */}
      {offsiteGps.length > 0 && (
        <Card>
          <div className="flex items-center gap-2 mb-3">
            <Truck size={18} className="text-navy-700" />
            <h3 className="font-semibold text-navy-800">Incoming Material - Gate Passes</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b">
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">GP No.</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Against MIV(s)</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Items</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Vehicle</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Dispatched</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Status</th>
                  <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Action</th>
                </tr>
              </thead>
              <tbody>
                {offsiteGps.map((gp, i) => (
                  <tr key={gp.id} className={`border-b border-gray-100 ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'} hover:bg-navy-50`}>
                    <td className="px-3 py-2 font-medium text-navy-700">{gp.passNumber}</td>
                    <td className="px-3 py-2 text-xs text-gray-600">{gpMivNumbers(gp).join(', ') || '-'}</td>
                    <td className="px-3 py-2 text-gray-600">
                      {(gp.items || []).map(it => `${it.description} ×${it.quantity}`).join('; ')}
                    </td>
                    <td className="px-3 py-2 text-gray-600">{gp.vehicleNo || '-'}</td>
                    <td className="px-3 py-2 text-gray-500 text-xs">{gp.dispatchedAt ? formatDateTime(gp.dispatchedAt) : '-'}</td>
                    <td className="px-3 py-2">
                      <Badge color={gp.status === 'CLOSED' ? 'blue' : gp.status === 'IN_TRANSIT' ? 'orange' : 'gray'}>
                        {gp.status === 'CLOSED' ? 'RECEIVED' : gp.status === 'IN_TRANSIT' ? 'IN TRANSIT' : gp.status === 'PENDING_LOGISTICS' ? 'PREPARING' : gp.status}
                      </Badge>
                    </td>
                    <td className="px-3 py-2">
                      {gp.status === 'IN_TRANSIT' ? (
                        <Button size="sm" onClick={() => ackGatePass(gp.id)} disabled={acking === gp.id}>
                          <CheckCircle size={14} /> {acking === gp.id ? 'Saving…' : 'Acknowledge'}
                        </Button>
                      ) : gp.status === 'CLOSED' ? (
                        <span className="text-xs text-gray-500">{gp.reachedDate ? formatDateTime(gp.reachedDate) : 'Received'}</span>
                      ) : (
                        <span className="text-xs text-gray-400">-</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Create Request Modal */}
      <Modal isOpen={showCreate} onClose={() => { setShowCreate(false); setEditingId(null); }} title={editingId ? 'Edit Product Request' : 'New Product Request'} size="lg">
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Work Order</label>
            <WorkOrderPicker
              workOrders={workOrders}
              value={workOrderId}
              onChange={setWorkOrderId}
              specialOptions={[{ value: 'RND', label: 'R & D', hint: '- Product research (not a work order)' }]}
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Search Products</label>
            <SearchBar value={productSearch} onChange={setProductSearch} placeholder="Search by name or material code..." />
            <div className="flex flex-wrap items-center gap-4 mt-2 text-sm">
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-gray-700">
                <input type="checkbox" className="h-4 w-4 accent-navy-700" checked={showInStock} onChange={(e) => setShowInStock(e.target.checked)} />
                Show in-stock items
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-gray-700">
                <input type="checkbox" className="h-4 w-4 accent-navy-700" checked={showOutOfStock} onChange={(e) => setShowOutOfStock(e.target.checked)} />
                Show out-of-stock items
              </label>
              <span className="text-xs text-gray-400">{filteredProducts.length} shown</span>
            </div>
          </div>

          {/* Product list */}
          <div className="max-h-48 overflow-y-auto border rounded-md">
            {filteredProducts.map(p => {
              const view = stockViewFor(p, user);
              return (
              <div key={p.id} className="flex items-center justify-between px-3 py-2 hover:bg-gray-50 border-b border-gray-100 last:border-0">
                <div>
                  <span className="text-sm font-medium text-gray-700">{p.name}</span>
                  {!isInStock(p) && (
                    <span className="ml-2 text-[10px] font-semibold uppercase text-red-700 bg-red-50 border border-red-200 rounded px-1.5 py-0.5">Out of stock</span>
                  )}
                  <span className="text-xs text-gray-400 ml-2">({view.availableToYou} {p.unit} available to you)</span>
                  {view.holders.length > 0 && (
                    <span className="text-xs text-amber-700 ml-2">
                      Held by {view.holders.map(h => `${h.short}: ${h.quantity}`).join(', ')} - needs transfer
                    </span>
                  )}
                </div>
                <Button size="sm" variant="secondary" onClick={() => addToCart(p)} disabled={cartItems.find(i => i.productId === p.id)}>
                  {cartItems.find(i => i.productId === p.id) ? 'Added' : 'Add'}
                </Button>
              </div>
              );
            })}
            {filteredProducts.length === 0 && (
              <p className="px-3 py-4 text-center text-gray-400 text-sm">
                {!showInStock && !showOutOfStock ? 'Tick "Show in-stock" or "Show out-of-stock" to see materials.' : 'No products found'}
              </p>
            )}
          </div>

          {/* Cart */}
          {cartItems.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold text-gray-700 mb-2">Selected Items ({cartItems.length})</h4>
              <div className="space-y-2">
                {cartItems.map(item => {
                  const block = products.length > 0 ? blockOf(item) : null;
                  return (
                  <div key={item.productId} className={`rounded-md p-2 space-y-2 ${block ? 'bg-amber-50 border border-amber-300' : 'bg-gray-50'}`}>
                    <div className="flex items-center gap-3">
                      <div className="flex-1">
                        <span className="text-sm font-medium">{item.product.name}</span>
                        <span className="text-xs text-gray-400 ml-1">({stockOf(item.productId).availableToYou} {item.product.unit} available to you)</span>
                      </div>
                      <Input
                        type="number" min={0} step="any" value={item.quantity}
                        onChange={(e) => updateQty(item.productId, e.target.value)}
                        className="w-20 text-center"
                      />
                      <span className="text-xs text-gray-500">{item.product.unit}</span>
                      <button onClick={() => removeFromCart(item.productId)} className="text-gray-400 hover:text-red-500">
                        <X size={16} />
                      </button>
                    </div>
                    <input
                      type="text"
                      value={item.purpose || ''}
                      onChange={(e) => updatePurpose(item.productId, e.target.value)}
                      placeholder="Purpose (optional)"
                      className="w-full px-2 py-1 border border-gray-200 rounded text-xs focus:ring-1 focus:ring-navy-500 focus:border-navy-500"
                    />
                    {block && (
                      <div className="text-xs text-amber-900 space-y-1.5">
                        <p>
                          <span className="font-semibold">Inventory transfer needed.</span>{' '}
                          Only {block.availableToYou} {item.product.unit} is available to you - {block.shortBy} {item.product.unit} short.{' '}
                          {block.holders.map(h => `${h.label} holds ${h.quantity} ${item.product.unit}`).join(', ')}.{' '}
                          {mayRaiseTransfer
                            ? 'Request a transfer from them, then raise this MIV once it is approved.'
                            : 'This stock is reserved to them - ask your unit manager to request a transfer before this MIV can be raised.'}
                        </p>
                        {mayRaiseTransfer && (
                          <div className="flex flex-wrap gap-2">
                            {block.holders.map(h => (
                              <Button key={h.ownerToken} size="sm" variant="secondary" onClick={() => requestTransfer(item, h, block.shortBy)}>
                                <ArrowLeftRight size={14} /> Request transfer from {h.short}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <Input
              label="Remarks"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Any remarks..."
            />
            <p className="text-[11px] text-gray-500 mt-1">
              MIV reference number is auto-generated on submit - no manual entry needed.
            </p>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Notes (optional)</label>
            <textarea
              value={notes} onChange={(e) => setNotes(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-2 focus:ring-navy-500 focus:border-navy-500"
              rows={2} placeholder="Reason for request..."
            />
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="secondary" onClick={() => { setShowCreate(false); setEditingId(null); }}>Cancel</Button>
            <Button
              onClick={submitRequest}
              disabled={saving || cartItems.length === 0 || hasBlockedItem}
              title={hasBlockedItem ? 'Some items are held by another unit - request an inventory transfer first' : undefined}
            >
              {saving
                ? (editingId ? 'Saving...' : 'Submitting...')
                : `${editingId ? 'Save Changes' : 'Submit Request'} (${cartItems.length} items)`}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Request Detail Modal */}
      <Modal isOpen={!!showDetail} onClose={() => setShowDetail(null)} title={`Request ${showDetail?.requestNumber}`} size="lg">
        {showDetail && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div><span className="text-gray-500">Status:</span> <Badge color={statusColor(showDetail.status)}>{showDetail.status}</Badge></div>
              <div><span className="text-gray-500">Unit:</span> <span className="font-medium">{showDetail.unit?.name}</span></div>
              {showDetail.isRnd
                ? <div><span className="text-gray-500">Work Order:</span> <span className="font-medium">R &amp; D (Product research)</span></div>
                : showDetail.workOrder && <div><span className="text-gray-500">Work Order:</span> <span className="font-medium">{showDetail.workOrder.workOrderNumber}</span></div>}
              {!showDetail.isRnd && showDetail.workOrder?.supplyOrderNo && <div><span className="text-gray-500">Supply Order No:</span> <span className="font-medium">{showDetail.workOrder.supplyOrderNo}</span></div>}
              {!showDetail.isRnd && showDetail.workOrder && <div><span className="text-gray-500">WO Assigned Unit:</span> <span className="font-medium">{showDetail.workOrder.assignedUnit?.name || showDetail.workOrder.assignedUnitName || 'Unassigned'}</span></div>}
              <div><span className="text-gray-500">Created:</span> <span>{formatDateTime(showDetail.createdAt)}</span></div>
              {showDetail.referenceNo && <div><span className="text-gray-500">Reference No:</span> <span className="font-medium">{showDetail.referenceNo}</span></div>}
              {showDetail.mirNo && <div><span className="text-gray-500">MIR No:</span> <span className="font-medium">{showDetail.mirNo}</span></div>}
              {showDetail.issueNo && <div><span className="text-gray-500">Issue No:</span> <span className="font-medium">{showDetail.issueNo}</span></div>}
              {showDetail.issueDate && <div><span className="text-gray-500">Issue Date:</span> <span>{formatDateTime(showDetail.issueDate)}</span></div>}
              {showDetail.clearedAt && <div><span className="text-gray-500">Cleared:</span> <span>{formatDateTime(showDetail.clearedAt)}</span></div>}
              {showDetail.collectedAt && <div><span className="text-gray-500">Collected:</span> <span>{formatDateTime(showDetail.collectedAt)}</span></div>}
              {/* Recorded by Stores at clearance. */}
              {showDetail.purchaseRequest && (
                <div>
                  <span className="text-gray-500">Issued against PR:</span>{' '}
                  <span className="font-mono font-semibold text-green-800">{showDetail.purchaseRequest.requestNumber}</span>
                </div>
              )}
            </div>

            {showDetail.notes && (
              <div className="bg-gray-50 rounded-md p-3 text-sm">
                <span className="text-gray-500">Your Notes:</span> <span>{showDetail.notes}</span>
              </div>
            )}
            {showDetail.remarks && (
              <div className="bg-gray-50 rounded-md p-3 text-sm">
                <span className="text-gray-500">Remarks:</span> <span>{showDetail.remarks}</span>
              </div>
            )}
            {showDetail.clearanceNotes && (
              <div className="bg-blue-50 rounded-md p-3 text-sm">
                <span className="text-blue-600">Clearance Notes:</span> <span>{showDetail.clearanceNotes}</span>
              </div>
            )}

            <div>
              <h4 className="text-sm font-semibold text-gray-700 mb-2">Items</h4>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Product</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Purpose</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Requested</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Issued</th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">FIFO Batch No.</th>
                  </tr>
                </thead>
                <tbody>
                  {showDetail.items?.map((item, i) => (
                    <tr key={item.id} className={`border-b border-gray-100 transition-colors ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'} hover:bg-navy-50`}>
                      <td className="px-3 py-2 text-gray-700">{item.product?.name}</td>
                      <td className="px-3 py-2 text-gray-500 text-xs">{item.purpose || '-'}</td>
                      <td className="px-3 py-2 text-gray-600">{item.quantity} {item.product?.unit}</td>
                      <td className="px-3 py-2 text-gray-600">
                        {item.qtyIssued != null ? `${item.qtyIssued} ${item.product?.unit}` : '-'}
                      </td>
                      <td className="px-3 py-2 text-xs font-mono text-amber-800">{item.materialBatchNo || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {showDetail.unit?.isOffsite && (
              <div>
                <h4 className="text-sm font-semibold text-gray-700 mb-2">Dispatch Tracking</h4>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Product</th>
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Approved</th>
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">Dispatched</th>
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-500">On Gate Pass(es)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {showDetail.items?.map((item, i) => {
                      const approved = item.approvedQty ?? item.quantity;
                      return (
                        <tr key={item.id} className={`border-b border-gray-100 ${i % 2 === 1 ? 'bg-brand-gray' : 'bg-white'}`}>
                          <td className="px-3 py-2 text-gray-700">{item.product?.name}</td>
                          <td className="px-3 py-2 text-gray-600">{approved} {item.product?.unit}</td>
                          <td className="px-3 py-2 text-gray-600">{item.dispatchedQty || 0} {item.product?.unit}</td>
                          <td className="px-3 py-2 text-xs">
                            {(item.gatePassLinks || []).length === 0 ? <span className="text-gray-400">-</span> : (
                              <div className="space-y-0.5">
                                {item.gatePassLinks.map(l => (
                                  <div key={l.id} className="text-gray-600">
                                    <span className="font-medium text-navy-700">{l.gatePassItem?.gatePass?.passNumber}</span>
                                    <span className="text-gray-400"> ×{l.quantity} · </span>
                                    <span>{l.gatePassItem?.gatePass?.status === 'CLOSED' ? 'received' : l.gatePassItem?.gatePass?.status === 'IN_TRANSIT' ? 'in transit' : 'preparing'}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <DownloadPdfButton
                document={<MaterialIssuePdf data={showDetail} />}
                fileName={`MIV-${showDetail.issueNo || showDetail.requestNumber}.pdf`}
                label="Download MIV PDF"
              />
              {showDetail.status === 'PENDING' && showDetail.managerId === user?.id && (
                <>
                  <Button variant="secondary" onClick={() => openEdit(showDetail)}>Edit Request</Button>
                  <Button variant="danger" onClick={() => cancelRequest(showDetail.id)}>Cancel Request</Button>
                </>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
