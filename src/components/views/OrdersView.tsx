import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ClipboardList,
  Clock,
  Download,
  Loader2,
  MapPin,
  PackageCheck,
  Phone,
  Printer,
  RefreshCw,
  ShoppingBag,
  Truck,
  XCircle,
} from 'lucide-react';
import type {
  BusinessWorkspaceSnapshot,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
} from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';
import { downloadOrderSlipPdf, printTargetOnly } from '../../utils/pdfPrint.ts';

interface OrdersViewProps {
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

const STATUS_STYLE: Record<StorefrontOrderStatus, string> = {
  pending: 'bg-amber-100 text-amber-950 border-amber-300',
  accepted: 'bg-orange-100 text-orange-950 border-orange-300',
  preparing: 'bg-yellow-100 text-yellow-950 border-yellow-300',
  ready: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  completed: 'bg-emerald-600 text-white border-emerald-700',
  rejected: 'bg-red-100 text-red-800 border-red-300',
  cancelled: 'bg-stone-200 text-stone-700 border-stone-300',
};

export const OrdersView: React.FC<OrdersViewProps> = ({
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [filter, setFilter] = useState<'all' | 'pending' | 'active' | 'completed' | 'closed'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const orders = snapshot.orders || [];

  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      if (filter === 'pending') return o.status === 'pending';
      if (filter === 'active') return ['accepted', 'preparing', 'ready'].includes(o.status);
      if (filter === 'completed') return o.status === 'completed';
      if (filter === 'closed') return ['rejected', 'cancelled'].includes(o.status);
      return true;
    });
  }, [orders, filter]);

  const counts = useMemo(() => {
    return {
      all: orders.length,
      pending: orders.filter((o) => o.status === 'pending').length,
      active: orders.filter((o) => ['accepted', 'preparing', 'ready'].includes(o.status)).length,
      completed: orders.filter((o) => o.status === 'completed').length,
      closed: orders.filter((o) => ['rejected', 'cancelled'].includes(o.status)).length,
    };
  }, [orders]);

  const handleRefreshOrders = async () => {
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
      setRefreshing(false);
    }
  };

  const handleUpdateStatus = async (order: StorefrontOrderRecord, nextStatus: StorefrontOrderStatus) => {
    setBusyId(order.id);
    setError(null);
    setStatusMsg(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(
        `/api/orders/${order.id}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      if (!json.snapshot) throw new Error('Order update did not return updated workspace.');
      onSnapshotUpdate(json.snapshot);
      if (nextStatus === 'completed') {
        setStatusMsg(
          `Order ${order.orderCode} completed! Sale invoice and Cash payment logged automatically without double-deducting inventory.`
        );
      } else if (nextStatus === 'rejected' || nextStatus === 'cancelled') {
        setStatusMsg(`Order ${order.orderCode} marked ${nextStatus}. Reserved stock has been restored.`);
      } else {
        setStatusMsg(`Order ${order.orderCode} updated to ${nextStatus}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update order status.');
    } finally {
      setBusyId(null);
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

      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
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
            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-amber-100/70"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-orange-600 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh Queue</span>
          </button>
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          {[
            { key: 'all', label: `All (${counts.all})` },
            { key: 'pending', label: `Pending (${counts.pending})` },
            { key: 'active', label: `In Progress (${counts.active})` },
            { key: 'completed', label: `Completed (${counts.completed})` },
            { key: 'closed', label: `Rejected / Cancelled (${counts.closed})` },
          ].map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setFilter(tab.key as typeof filter)}
              className={`px-3.5 py-1.5 min-h-[36px] rounded-xl font-semibold border transition-colors ${
                filter === tab.key
                  ? 'vv-amber-glow text-white border-transparent'
                  : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F] hover:bg-amber-100/70'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {filteredOrders.length === 0 ? (
          <div className="py-12 text-center space-y-2 border border-dashed border-amber-300 rounded-2xl vv-surface-butter">
            <ShoppingBag className="w-8 h-8 text-orange-600 mx-auto" />
            <p className="text-sm font-semibold text-[#291D14]">No orders in this filter</p>
            <p className="text-xs text-[#6E4E37]">
              Share your Digital Business Card QR code so customers can place pickup or delivery orders directly from your catalogue.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {filteredOrders.map((order) => {
              const isBusy = busyId === order.id;
              return (
                <div
                  key={order.id}
                  id={`vv-order-slip-${order.id}`}
                  className="vv-print-white p-5 bg-[#FFFDF5] border border-amber-300/85 rounded-2xl space-y-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-amber-200/70 pb-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-sm text-[#291D14]">{order.orderCode}</span>
                        <span
                          className={`px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full border ${
                            STATUS_STYLE[order.status]
                          }`}
                        >
                          {order.status}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#7C2D12] bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-lg">
                          {order.fulfillmentType === 'delivery' ? (
                            <Truck className="w-3 h-3" />
                          ) : (
                            <ShoppingBag className="w-3 h-3" />
                          )}
                          <span>{order.fulfillmentType === 'delivery' ? 'Home Delivery' : 'Store Pickup'}</span>
                        </span>
                      </div>
                      <div className="text-xs text-[#4A321F] flex flex-wrap items-center gap-3">
                        <span className="font-semibold text-[#291D14]">{order.customerName}</span>
                        <span className="inline-flex items-center gap-1">
                          <Phone className="w-3 h-3 text-orange-600" />
                          {order.customerPhone}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[#6E4E37]">
                          <Clock className="w-3 h-3" />
                          {new Date(order.createdAt).toLocaleString('en-IN')}
                        </span>
                      </div>
                      {order.customerAddress && (
                        <div className="text-xs text-[#5C4328] inline-flex items-start gap-1">
                          <MapPin className="w-3.5 h-3.5 text-orange-600 shrink-0 mt-0.5" />
                          <span>{order.customerAddress}</span>
                        </div>
                      )}
                    </div>

                    <div className="text-right">
                      <div className="text-[11px] text-[#6E4E37] uppercase">
                        {order.paymentMethod.replace(/_/g, ' ')}
                      </div>
                      <div className="text-xl font-bold font-mono text-[#C2410C] tabular-nums">
                        ₹{order.totalAmount.toLocaleString('en-IN')}
                      </div>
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
                        {order.items.map((it) => (
                          <tr key={it.id}>
                            <td className="py-1.5 pr-3 font-medium text-[#291D14]">{it.productName}</td>
                            <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                              {it.quantity} {it.unit}
                            </td>
                            <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                              ₹{it.unitPrice.toLocaleString('en-IN')}
                            </td>
                            <td className="py-1.5 text-right font-mono font-bold tabular-nums">
                              ₹{it.lineTotal.toLocaleString('en-IN')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {order.notes && (
                    <div className="text-xs text-[#5C4328] bg-amber-50/70 px-3 py-2 rounded-xl border border-amber-200/60">
                      <strong>Customer Note:</strong> {order.notes}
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
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                          >
                            {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            <span>Accept Order</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'rejected')}
                            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-red-50 text-red-700 border border-red-200 rounded-xl hover:bg-red-100"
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
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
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
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                        >
                          {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          <PackageCheck className="w-3.5 h-3.5" />
                          <span>Mark Ready</span>
                        </button>
                      )}
                      {['accepted', 'preparing', 'ready'].includes(order.status) && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'completed')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-emerald-600 text-white rounded-xl hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Complete &amp; Record Sale</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUpdateStatus(order, 'cancelled')}
                            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-stone-100 text-stone-700 border border-stone-300 rounded-xl hover:bg-stone-200"
                          >
                            <span>Cancel &amp; Restore Stock</span>
                          </button>
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => printTargetOnly(`vv-order-slip-${order.id}`)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200"
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>Print Slip</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadOrderSlipPdf(snapshot.business, order)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70"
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
