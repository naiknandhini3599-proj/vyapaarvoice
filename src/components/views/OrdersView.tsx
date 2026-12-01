import React, { useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Clock,
  Download,
  Loader2,
  MapPin,
  MessageCircle,
  Package,
  PackageCheck,
  Phone,
  Printer,
  RefreshCw,
  Search,
  ShoppingBag,
  Truck,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BusinessWorkspaceSnapshot,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
} from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson, resolveApiAssetUrl } from '../../lib/api.ts';
import { downloadOrderSlipPdf, printTargetOnly } from '../../utils/pdfPrint.ts';
import { resolveProductPrimaryImage } from '../../../shared/productImageCatalog.ts';

interface OrdersViewProps {
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

const STATUS_META: Record<
  StorefrontOrderStatus,
  { label: string; textClass: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  pending: { label: 'Pending Confirmation', textClass: 'text-amber-800', Icon: Clock },
  accepted: { label: 'Accepted', textClass: 'text-orange-700', Icon: CheckCircle2 },
  preparing: { label: 'Preparing / Packing', textClass: 'text-amber-900', Icon: Package },
  ready: { label: 'Ready', textClass: 'text-emerald-700', Icon: PackageCheck },
  out_for_delivery: { label: 'Out for Delivery', textClass: 'text-orange-800', Icon: Truck },
  delivered: { label: 'Delivered', textClass: 'text-emerald-800', Icon: CheckCircle2 },
  completed: { label: 'Completed', textClass: 'text-emerald-800', Icon: CheckCircle2 },
  rejected: { label: 'Rejected', textClass: 'text-red-700', Icon: XCircle },
  cancelled: { label: 'Cancelled', textClass: 'text-stone-600', Icon: XCircle },
};

function normalizeWaPhone(phone?: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function isSafeImgUrl(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('/')) return true;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const OrdersView: React.FC<OrdersViewProps> = ({
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [filter, setFilter] = useState<'all' | 'pending' | 'active' | 'out_for_delivery' | 'completed' | 'closed'>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [noteByOrderId, setNoteByOrderId] = useState<Record<string, string>>({});
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const updatingIdsRef = useRef(new Set<string>());
  const refreshLockRef = useRef(false);

  const orders = snapshot.orders || [];

  const productMaps = useMemo(() => {
    const byId = new Map(snapshot.products.map((p) => [p.id, p]));
    const byName = new Map(snapshot.products.map((p) => [p.name.toLowerCase(), p]));
    return { byId, byName };
  }, [snapshot.products]);

  const counts = useMemo(() => {
    return {
      all: orders.length,
      pending: orders.filter((o) => o.status === 'pending').length,
      active: orders.filter((o) => ['accepted', 'preparing', 'ready'].includes(o.status)).length,
      out_for_delivery: orders.filter((o) => o.status === 'out_for_delivery').length,
      completed: orders.filter((o) => o.status === 'completed' || o.status === 'delivered').length,
      closed: orders.filter((o) => ['rejected', 'cancelled'].includes(o.status)).length,
    };
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return orders.filter((o) => {
      if (filter === 'pending' && o.status !== 'pending') return false;
      if (filter === 'active' && !['accepted', 'preparing', 'ready'].includes(o.status)) return false;
      if (filter === 'out_for_delivery' && o.status !== 'out_for_delivery') return false;
      if (filter === 'completed' && o.status !== 'completed' && o.status !== 'delivered') return false;
      if (filter === 'closed' && !['rejected', 'cancelled'].includes(o.status)) return false;
      if (!q) return true;
      return (
        o.orderCode.toLowerCase().includes(q) ||
        o.customerName.toLowerCase().includes(q) ||
        o.customerPhone.toLowerCase().includes(q)
      );
    });
  }, [orders, filter, searchTerm]);

  const handleRefreshOrders = async () => {
    if (refreshing || refreshLockRef.current) return;
    refreshLockRef.current = true;
    setRefreshing(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/workspace', {
        headers: { ...apiHeaders },
      });
      if (json.snapshot) {
        onSnapshotUpdate(json.snapshot);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh orders.');
    } finally {
      refreshLockRef.current = false;
      setRefreshing(false);
    }
  };

  const handleUpdateStatus = async (order: StorefrontOrderRecord, nextStatus: StorefrontOrderStatus) => {
    if (updatingIdsRef.current.has(order.id)) return;
    updatingIdsRef.current.add(order.id);
    setBusyId(order.id);
    setError(null);
    setStatusMsg(null);
    const note = (noteByOrderId[order.id] || '').trim() || undefined;
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(
        `/api/orders/${order.id}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({ status: nextStatus, note }),
        }
      );
      if (!json.snapshot) throw new Error('Order update did not return updated workspace.');
      onSnapshotUpdate(json.snapshot);
      setNoteByOrderId((prev) => {
        const copy = { ...prev };
        delete copy[order.id];
        return copy;
      });
      if (nextStatus === 'out_for_delivery') {
        setStatusMsg(
          `Order ${order.orderCode} is now Out for Delivery! Customer tracking status has been updated.`
        );
      } else if (nextStatus === 'delivered') {
        setStatusMsg(
          `Order ${order.orderCode} marked as Delivered! Sale invoice and payment recorded automatically without double-deducting inventory.`
        );
      } else if (nextStatus === 'completed') {
        setStatusMsg(
          `Order ${order.orderCode} completed! Sale invoice and payment recorded automatically without double-deducting inventory.`
        );
      } else if (nextStatus === 'rejected' || nextStatus === 'cancelled') {
        setStatusMsg(`Order ${order.orderCode} marked ${nextStatus}. Reserved stock has been restored.`);
      } else {
        setStatusMsg(`Order ${order.orderCode} updated to ${STATUS_META[nextStatus].label}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update order status.');
    } finally {
      updatingIdsRef.current.delete(order.id);
      setBusyId((prev) => (prev === order.id ? null : prev));
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
      )}
      {statusMsg && (
        <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 font-medium">
          {statusMsg}
        </div>
      )}

      <div className="vv-surface-3d rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-4">
          <div className="flex items-center gap-2.5">
            <ClipboardList className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-[#291D14]">{t.nav.orders || 'Online Orders'}</h2>
              <p className="text-xs text-[#6E4E37]">
                Manage storefront orders placed via your QR Digital Card. Stock is reserved when ordered and restored if rejected or cancelled.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefreshOrders()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-orange-600 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh Queue</span>
          </button>
        </div>

        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2 text-xs">
            {(
              [
                { key: 'all', label: `All (${counts.all})` },
                { key: 'pending', label: `Pending (${counts.pending})` },
                { key: 'active', label: `In Progress (${counts.active})` },
                { key: 'out_for_delivery', label: `Out for Delivery (${counts.out_for_delivery})` },
                { key: 'completed', label: `Delivered / Completed (${counts.completed})` },
                { key: 'closed', label: `Rejected / Cancelled (${counts.closed})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={`px-3.5 py-2 min-h-[38px] rounded-xl font-semibold border transition-colors whitespace-nowrap shrink-0 ${
                  filter === tab.key
                    ? 'vv-amber-glow text-white border-transparent'
                    : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F] hover:bg-amber-100/70'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="relative w-full md:w-64 shrink-0">
            <Search className="w-3.5 h-3.5 text-[#8A6743] absolute left-3 top-3" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search code, customer, phone..."
              aria-label="Search orders"
              className="w-full pl-8 pr-8 py-2 min-h-[38px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                aria-label="Clear order search"
                className="absolute right-2 top-2 p-1 text-[#8A6743] hover:text-[#291D14] rounded-md"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {filteredOrders.length === 0 ? (
          <div className="py-12 text-center space-y-2.5 border border-dashed border-amber-300 rounded-2xl vv-surface-butter">
            <ShoppingBag className="w-8 h-8 text-orange-600 mx-auto" />
            <p className="text-sm font-semibold text-[#291D14]">No orders match this filter</p>
            <p className="text-xs text-[#6E4E37]">
              Share your Digital Business Card QR code so customers can place pickup or delivery orders directly from your catalogue.
            </p>
            {(filter !== 'all' || searchTerm) && (
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setSearchTerm('');
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300 text-[#9A3412] rounded-xl hover:bg-amber-50"
              >
                <X className="w-3.5 h-3.5" />
                <span>Show All Orders</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {filteredOrders.map((order) => {
              const isBusy = busyId === order.id;
              const statusMeta = STATUS_META[order.status] || STATUS_META.pending;
              const StatusIcon = statusMeta.Icon;
              const waDigits = normalizeWaPhone(order.customerPhone);
              const historyOpen = Boolean(expandedHistory[order.id]);

              return (
                <div
                  key={order.id}
                  id={`vv-order-slip-${order.id}`}
                  className="vv-print-white p-5 bg-[#FFFDF5] border border-amber-300/85 rounded-2xl space-y-4"
                >
                  <div className="hidden print:flex items-start justify-between gap-4 border-b border-stone-300 pb-3 mb-2">
                    <div>
                      <div className="text-base font-bold text-stone-900">{snapshot.business.name}</div>
                      {(snapshot.business.address || snapshot.business.location) && (
                        <div className="text-xs text-stone-600">
                          {snapshot.business.address || snapshot.business.location}
                        </div>
                      )}
                      {snapshot.business.phone && (
                        <div className="text-xs text-stone-600">Phone: {snapshot.business.phone}</div>
                      )}
                    </div>
                    <div className="text-right">
                      <div className="text-xs font-bold uppercase text-orange-700">Online Order Slip</div>
                      <div className="text-xs text-stone-500">Printed: {new Date().toLocaleDateString('en-IN')}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-amber-200/70 pb-3">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="font-mono font-bold text-base text-[#291D14]">{order.orderCode}</span>
                        <span className={`inline-flex items-center gap-1 text-xs font-bold ${statusMeta.textClass}`}>
                          <StatusIcon className="w-3.5 h-3.5" />
                          <span>{statusMeta.label}</span>
                        </span>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#7C2D12]">
                          {order.fulfillmentType === 'delivery' ? (
                            <Truck className="w-3.5 h-3.5" />
                          ) : (
                            <ShoppingBag className="w-3.5 h-3.5" />
                          )}
                          <span>{order.fulfillmentType === 'delivery' ? 'Home Delivery' : 'Store Pickup'}</span>
                        </span>
                      </div>

                      <div className="text-xs text-[#4A321F] flex flex-wrap items-center gap-x-4 gap-y-1">
                        <span className="font-semibold text-[#291D14]">{order.customerName}</span>
                        <a
                          href={`tel:${order.customerPhone}`}
                          className="inline-flex items-center gap-1 text-orange-700 font-semibold hover:underline"
                        >
                          <Phone className="w-3 h-3" />
                          <span>{order.customerPhone}</span>
                        </a>
                        {waDigits && (
                          <a
                            href={`https://wa.me/${waDigits}?text=${encodeURIComponent(
                              `Hello ${order.customerName}, update on your order ${order.orderCode} from ${snapshot.business.name}: ${statusMeta.label}.`
                            )}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="no-print inline-flex items-center gap-1 text-emerald-700 font-semibold hover:underline"
                          >
                            <MessageCircle className="w-3 h-3" />
                            <span>WhatsApp</span>
                          </a>
                        )}
                        {order.customerEmail && <span className="text-[#6E4E37]">{order.customerEmail}</span>}
                        <span className="inline-flex items-center gap-1 text-[#6E4E37]">
                          <Clock className="w-3 h-3" />
                          <span>{new Date(order.createdAt).toLocaleString('en-IN')}</span>
                        </span>
                        {order.deliveredAt && (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>
                              Delivered {new Date(order.deliveredAt).toLocaleString('en-IN')}
                              {order.deliveredByName ? ` · by ${order.deliveredByName}` : ''}
                            </span>
                          </span>
                        )}
                      </div>

                      {(order.customerAddress || order.landmark) && (
                        <div className="text-xs text-[#5C4328] flex items-start gap-1.5">
                          <MapPin className="w-3.5 h-3.5 text-orange-600 shrink-0 mt-0.5" />
                          <span>
                            {order.customerAddress}
                            {order.landmark ? ` (Landmark: ${order.landmark})` : ''}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="text-right shrink-0">
                      <div className="text-[11px] text-[#6E4E37] uppercase">
                        {order.paymentMethod.replace(/_/g, ' ')} · {order.paymentStatus || 'unpaid'}
                      </div>
                      <div className="text-xl font-bold font-mono text-[#C2410C] tabular-nums">
                        ₹{order.totalAmount.toLocaleString('en-IN')}
                      </div>
                      {(order.subtotalAmount !== undefined || (order.deliveryFee && order.deliveryFee > 0)) && (
                        <div className="text-[11px] text-[#6E4E37] font-mono tabular-nums">
                          Items ₹{(order.subtotalAmount ?? order.totalAmount).toLocaleString('en-IN')}
                          {order.deliveryFee ? ` + Del ₹${order.deliveryFee.toLocaleString('en-IN')}` : ''}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Items table */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-amber-200/70 text-[#6E4E37]">
                          <th className="py-1.5 pr-3 font-semibold">Item</th>
                          <th className="py-1.5 pr-3 text-right font-semibold">Qty</th>
                          <th className="py-1.5 pr-3 text-right font-semibold">Rate</th>
                          <th className="py-1.5 text-right font-semibold">Line Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-amber-100">
                        {order.items.map((it) => {
                          const matchedProd = !isSafeImgUrl(it.imageUrl)
                            ? (it.productId ? productMaps.byId.get(it.productId) : undefined) ||
                              productMaps.byName.get(it.productName.toLowerCase())
                            : undefined;
                          const itemImgUrl = isSafeImgUrl(it.imageUrl)
                            ? it.imageUrl
                            : resolveProductPrimaryImage(matchedProd).url;
                          const hasImg = isSafeImgUrl(itemImgUrl) && !brokenImages[it.id];
                          return (
                            <tr key={it.id}>
                              <td className="py-2 pr-3 font-medium text-[#291D14]">
                                <div className="flex items-center gap-2">
                                  {hasImg ? (
                                    <img
                                      src={resolveApiAssetUrl(itemImgUrl)}
                                      alt={it.productName}
                                      referrerPolicy="no-referrer"
                                      onError={() => setBrokenImages((prev) => ({ ...prev, [it.id]: true }))}
                                      className="w-8 h-8 rounded-lg object-cover border border-amber-200 shrink-0"
                                    />
                                  ) : (
                                    <div className="w-8 h-8 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                                      <Package className="w-3.5 h-3.5 text-amber-700/60" />
                                    </div>
                                  )}
                                  <span>{it.productName}</span>
                                </div>
                              </td>
                              <td className="py-2 pr-3 text-right font-mono tabular-nums">
                                {it.quantity} {it.unit}
                              </td>
                              <td className="py-2 pr-3 text-right font-mono tabular-nums">
                                ₹{it.unitPrice.toLocaleString('en-IN')}
                              </td>
                              <td className="py-2 text-right font-mono font-bold tabular-nums">
                                ₹{it.lineTotal.toLocaleString('en-IN')}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {order.notes && (
                    <div className="text-xs text-[#5C4328] bg-amber-50/70 px-3 py-2 rounded-xl border border-amber-200/60">
                      <strong>Customer Note:</strong> {order.notes}
                    </div>
                  )}

                  {/* Optional Status Note & History Toggle */}
                  {!['delivered', 'completed', 'rejected', 'cancelled'].includes(order.status) && (
                    <div className="no-print">
                      <input
                        type="text"
                        value={noteByOrderId[order.id] || ''}
                        onChange={(e) =>
                          setNoteByOrderId((prev) => ({ ...prev, [order.id]: e.target.value }))
                        }
                        placeholder="Optional status note (e.g., Rider Rajesh left, or Item out of stock reason)..."
                        className="w-full px-3 py-2 text-xs bg-white border border-amber-200 rounded-xl"
                      />
                    </div>
                  )}

                  {order.statusHistory && order.statusHistory.length > 0 && (
                    <div className="no-print text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedHistory((prev) => ({ ...prev, [order.id]: !prev[order.id] }))
                        }
                        className="inline-flex items-center gap-1 font-semibold text-[#7C2D12] hover:underline"
                      >
                        {historyOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        <span>Status History ({order.statusHistory.length})</span>
                      </button>
                      {historyOpen && (
                        <div className="mt-2 space-y-1 pl-3 border-l border-amber-300">
                          {order.statusHistory.map((h, idx) => (
                            <div key={`${h.changedAt}-${idx}`} className="text-[11px] text-[#5C4328]">
                              <strong className="uppercase">{h.status.replace(/_/g, ' ')}</strong> ·{' '}
                              {new Date(h.changedAt).toLocaleString('en-IN')}
                              {h.note ? ` — ${h.note}` : ''}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Workflow & Print actions */}
                  <div className="no-print flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-amber-200/60">
                    <div className="flex flex-wrap gap-2">
                      {order.status === 'pending' && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'accepted')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
                          >
                            {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            <span>Accept Order</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'rejected')}
                            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-red-50 text-red-700 border border-red-200 rounded-xl hover:bg-red-100 whitespace-nowrap"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Reject &amp; Restore Stock</span>
                          </button>
                        </>
                      )}
                      {order.status === 'accepted' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleUpdateStatus(order, 'preparing')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
                        >
                          {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          <span>Mark Preparing</span>
                        </button>
                      )}
                      {order.status === 'preparing' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleUpdateStatus(order, 'ready')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
                        >
                          {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          <PackageCheck className="w-3.5 h-3.5" />
                          <span>{order.fulfillmentType === 'pickup' ? 'Mark Ready for Pickup' : 'Mark Ready'}</span>
                        </button>
                      )}
                      {['accepted', 'preparing', 'ready'].includes(order.status) && order.fulfillmentType === 'delivery' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleUpdateStatus(order, 'out_for_delivery')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
                        >
                          {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          <Truck className="w-3.5 h-3.5" />
                          <span>Out for Delivery</span>
                        </button>
                      )}
                      {order.fulfillmentType === 'delivery' &&
                        (order.status === 'ready' || order.status === 'out_for_delivery') && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'delivered')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 whitespace-nowrap"
                          >
                            {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Mark as Delivered</span>
                          </button>
                        )}
                      {order.fulfillmentType === 'pickup' &&
                        ['accepted', 'preparing', 'ready'].includes(order.status) && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'completed')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 whitespace-nowrap"
                          >
                            {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Mark Picked Up / Completed</span>
                          </button>
                        )}
                      {['accepted', 'preparing', 'ready', 'out_for_delivery'].includes(order.status) && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleUpdateStatus(order, 'cancelled')}
                          className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-stone-100 text-stone-700 border border-stone-300 rounded-xl hover:bg-stone-200 whitespace-nowrap"
                        >
                          <span>Cancel &amp; Restore Stock</span>
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          const res = printTargetOnly(`vv-order-slip-${order.id}`);
                          if (!res.ok) setError(res.error || 'Unable to print order slip.');
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap"
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>Print Slip</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadOrderSlipPdf(snapshot.business, order)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70 whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5 text-orange-600" />
                        <span>Save PDF</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
