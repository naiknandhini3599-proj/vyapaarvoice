import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bell,
  IndianRupee,
  Loader2,
  Mic,
  Package,
  Plus,
  QrCode,
  ShoppingBag,
  Sparkles,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import type { AppModuleId, BusinessWorkspaceSnapshot, LanguageCode } from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';

interface DashboardViewProps {
  snapshot: BusinessWorkspaceSnapshot;
  language: LanguageCode;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onNavigate: (module: AppModuleId) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  snapshot,
  language,
  t,
  apiHeaders,
  onNavigate,
}) => {
  const [briefing, setBriefing] = useState<string | null>(null);
  const [briefingBusy, setBriefingBusy] = useState(false);
  const [briefingError, setBriefingError] = useState<string | null>(null);
  const briefingLockRef = useRef(false);

  const activeSales = useMemo(
    () => snapshot.sales.filter((s) => s.status !== 'cancelled'),
    [snapshot.sales]
  );
  const activeExpenses = useMemo(
    () => snapshot.expenses.filter((e) => e.status === 'active'),
    [snapshot.expenses]
  );
  const pendingReminders = useMemo(
    () => snapshot.reminders.filter((r) => !r.isCompleted),
    [snapshot.reminders]
  );
  const allOrders = snapshot.orders || [];
  const pendingOrders = useMemo(
    () => allOrders.filter((o) => o.status === 'pending'),
    [allOrders]
  );
  const activeStoreProducts = useMemo(
    () =>
      snapshot.products.filter(
        (p) => p.isActive !== false && p.showInStorefront !== false && p.availableStock > 0
      ),
    [snapshot.products]
  );
  const dueCustomersCount = useMemo(
    () => snapshot.customers.filter((c) => c.outstandingBalance > 0).length,
    [snapshot.customers]
  );

  // Build 7-day daily chart from real records
  const dailyData = useMemo(() => {
    const salesByDate = new Map<string, number>();
    for (const x of activeSales) {
      salesByDate.set(x.saleDate, (salesByDate.get(x.saleDate) || 0) + x.netAmount);
    }
    const expByDate = new Map<string, number>();
    for (const x of activeExpenses) {
      expByDate.set(x.expenseDate, (expByDate.get(x.expenseDate) || 0) + x.amount);
    }
    return Array.from({ length: 7 }, (_, idx) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - idx));
      const dateStr = d.toISOString().slice(0, 10);
      const label = idx === 6 ? 'Today' : d.toLocaleDateString('en-IN', { weekday: 'short' });
      return {
        dateStr,
        label,
        sales: salesByDate.get(dateStr) || 0,
        expenses: expByDate.get(dateStr) || 0,
      };
    });
  }, [activeSales, activeExpenses]);

  const maxDayVal = useMemo(
    () => Math.max(1, ...dailyData.map((d) => Math.max(d.sales, d.expenses))),
    [dailyData]
  );

  const handleLoadBriefing = async () => {
    if (briefingBusy || briefingLockRef.current) return;
    briefingLockRef.current = true;
    setBriefingBusy(true);
    setBriefingError(null);
    try {
      const json = await apiFetchJson<{ briefing?: string; error?: string }>('/api/reports/briefing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ language }),
      });
      setBriefing(json.briefing || '');
    } catch (err) {
      setBriefingError(err instanceof Error ? err.message : 'Unable to fetch AI briefing.');
    } finally {
      briefingLockRef.current = false;
      setBriefingBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Action Strip */}
      <div className="vv-golden-banner rounded-3xl p-6 text-[#291D14] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
        <div className="space-y-1.5">
          <div className="text-xs font-bold text-[#9A3412]">
            {snapshot.business.name} · {snapshot.business.businessType}
          </div>
          <h2 className="text-2xl font-bold tracking-tight text-[#291D14]">
            {activeSales.length === 0 && activeExpenses.length === 0
              ? 'Welcome to Your Clean Business Workspace'
              : 'Live Store Financial Pulse'}
          </h2>
          <p className="text-xs text-[#4A321F] max-w-2xl">
            {activeSales.length === 0
              ? 'Start by recording your first sale, expense, customer, or product using Voice Assistant or manual entry.'
              : 'All figures below are computed directly from your verified database records.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('voice')}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap"
          >
            <Mic className="w-4 h-4" />
            <span>{t.header.voiceEntry}</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sales')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-400/70 hover:bg-[#FEF3C7] text-[#291D14] rounded-xl whitespace-nowrap shadow-xs"
          >
            <Plus className="w-3.5 h-3.5 text-orange-600" />
            <span>{t.nav.sales}</span>
          </button>
          <button
            type="button"
            onClick={handleLoadBriefing}
            disabled={briefingBusy}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold bg-[#FFEDD5] border border-orange-400/60 hover:bg-[#FED7AA] text-[#7C2D12] rounded-xl whitespace-nowrap disabled:opacity-60"
          >
            {briefingBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-orange-600" />}
            <span>AI Daily Briefing</span>
          </button>
        </div>
      </div>

      {/* AI Daily Briefing Output */}
      {(briefing || briefingError) && (
        <div className="vv-surface-3d rounded-2xl p-5 space-y-2">
          <div className="flex items-center justify-between">
            <div className="text-xs font-bold text-orange-700 flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" />
              <span>AI Daily Shop Briefing</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setBriefing(null);
                setBriefingError(null);
              }}
              className="text-xs text-stone-500 hover:text-stone-900"
            >
              Dismiss
            </button>
          </div>
          {briefingError ? (
            <p className="text-xs text-red-700">{briefingError}</p>
          ) : (
            <div className="text-sm text-stone-800 whitespace-pre-wrap leading-relaxed">{briefing}</div>
          )}
        </div>
      )}

      {/* Pending Online Orders Strip */}
      {pendingOrders.length > 0 && (
        <div className="vv-surface-apricot border border-orange-400/80 rounded-2xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs text-[#291D14]">
            <ShoppingBag className="w-4 h-4 text-orange-600 shrink-0" />
            <span>
              <strong className="text-[#9A3412]">{pendingOrders.length} New Online Order{pendingOrders.length > 1 ? 's' : ''}</strong>{' '}
              waiting for confirmation ({pendingOrders[0].orderCode} · ₹
              {pendingOrders[0].totalAmount.toLocaleString('en-IN')}).
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('orders')}
            className="px-3.5 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
          >
            Review Online Orders
          </button>
        </div>
      )}

      {/* 4 Primary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigate('sales')}
          className="text-left vv-surface-3d rounded-2xl p-5 space-y-2"
        >
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>{t.kpis.todaySales}</span>
            <IndianRupee className="w-4 h-4 text-orange-600" />
          </div>
          <div className="text-2xl font-bold font-mono text-stone-900 tabular-nums">
            ₹{snapshot.todayMetrics.sales.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-stone-500">
            {activeSales.length} total invoices · Gross ₹{snapshot.pnl.grossSales.toLocaleString('en-IN')}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('expenses')}
          className="text-left vv-surface-3d rounded-2xl p-5 space-y-2"
        >
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>{t.kpis.todayExpenses}</span>
            <Wallet className="w-4 h-4 text-amber-600" />
          </div>
          <div className="text-2xl font-bold font-mono text-stone-900 tabular-nums">
            ₹{snapshot.todayMetrics.expenses.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-stone-500">
            {activeExpenses.length} active entries · Total ₹{snapshot.pnl.operatingExpenses.toLocaleString('en-IN')}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('pnl')}
          className="text-left vv-surface-3d rounded-2xl p-5 space-y-2"
        >
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>{t.kpis.netProfit}</span>
            <TrendingUp className="w-4 h-4 text-orange-600" />
          </div>
          <div
            className={`text-2xl font-bold font-mono tabular-nums ${
              snapshot.pnl.netProfit >= 0 ? 'text-stone-900' : 'text-red-700'
            }`}
          >
            ₹{snapshot.pnl.netProfit.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-stone-500">
            {t.kpis.marginLabel}: {snapshot.pnl.netMarginPct}%
            {snapshot.pnl.isEstimated ? ' (Estimated COGS)' : ''}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('udhaar')}
          className="text-left vv-surface-3d rounded-2xl p-5 space-y-2"
        >
          <div className="flex items-center justify-between text-xs text-stone-500">
            <span>{t.kpis.pendingUdhaar}</span>
            <Users className="w-4 h-4 text-orange-600" />
          </div>
          <div className="text-2xl font-bold font-mono text-orange-700 tabular-nums">
            ₹{snapshot.pendingUdhaarTotal.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-stone-500">
            {dueCustomersCount} {t.kpis.customersDue}
          </div>
        </button>
      </div>

      {/* Middle Row: 7-Day Performance Chart + Business Health & Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-bold text-stone-900">7-Day Sales vs Expenses</h3>
              <p className="text-xs text-stone-500">Recorded daily totals from Sales and Expenses</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('reports')}
              className="text-xs font-semibold text-orange-700 hover:underline inline-flex items-center gap-1"
            >
              <span>Full Reports</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {activeSales.length === 0 && activeExpenses.length === 0 ? (
            <div className="py-12 text-center space-y-3 border border-dashed border-amber-400/70 rounded-2xl vv-surface-butter">
              <p className="text-sm font-medium text-[#3B2313]">{t.empty.noReports}</p>
              <div className="flex justify-center gap-2">
                <button
                  type="button"
                  onClick={() => onNavigate('sales')}
                  className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
                >
                  Record First Sale
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('expenses')}
                  className="px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-400/70 text-[#291D14] rounded-xl hover:bg-[#FEF3C7]"
                >
                  Record Expense
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-7 gap-2 items-end h-44 pt-4">
                {dailyData.map((day) => {
                  const saleRatio = Math.max(day.sales > 0 ? 0.06 : 0.02, day.sales / maxDayVal);
                  const expRatio = Math.max(day.expenses > 0 ? 0.06 : 0.02, day.expenses / maxDayVal);
                  return (
                    <div key={day.dateStr} className="flex flex-col items-center h-full justify-end gap-1.5">
                      <div className="w-full flex items-end justify-center gap-1 h-32">
                        <div
                          title={`Sales: ₹${day.sales.toLocaleString('en-IN')}`}
                          className="w-3 sm:w-4 h-full bg-gradient-to-t from-orange-600 to-amber-400 rounded-t-md origin-bottom transition-transform duration-200 will-change-transform"
                          style={{ transform: `scaleY(${saleRatio})` }}
                        />
                        <div
                          title={`Expenses: ₹${day.expenses.toLocaleString('en-IN')}`}
                          className="w-3 sm:w-4 h-full bg-[#8B5E3C] rounded-t-md origin-bottom transition-transform duration-200 will-change-transform"
                          style={{ transform: `scaleY(${expRatio})` }}
                        />
                      </div>
                      <span className="text-[11px] font-medium text-[#5C4328]">{day.label}</span>
                    </div>
                  );
                })}
              </div>
              <div className="flex items-center gap-5 text-xs text-[#5C4328] pt-2 border-t border-amber-300/60">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-xs bg-orange-500 inline-block" /> Sales
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-xs bg-[#8B5E3C] inline-block" /> Expenses
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Right: Health Score, Low Stock, Audit & Reminders */}
        <div className="lg:col-span-5 space-y-4">
          <div className="vv-surface-3d rounded-2xl p-5 flex items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-xs font-semibold text-stone-500 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-orange-600" />
                <span>{t.nav.health_score}</span>
              </div>
              <div className="text-2xl font-bold font-mono text-stone-900 tabular-nums">
                {snapshot.healthScore.hasEnoughData ? `${snapshot.healthScore.overallScore} / 100` : 'Insufficient Data'}
              </div>
              <div className="text-xs text-stone-600">Status: {snapshot.healthScore.grade}</div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('health_score')}
              className="px-3.5 py-2 text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 shrink-0"
            >
              Inspect
            </button>
          </div>

          <div className="vv-surface-3d rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <Package className="w-4 h-4 text-orange-600" />
                <span>Low Stock Watch ({snapshot.lowStockProducts.length})</span>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('inventory')}
                className="text-xs font-semibold text-orange-700 hover:underline"
              >
                Manage
              </button>
            </div>
            {snapshot.products.length === 0 ? (
              <p className="text-xs text-stone-500">{t.empty.noProducts}</p>
            ) : snapshot.lowStockProducts.length === 0 ? (
              <p className="text-xs text-stone-600">All {snapshot.products.length} products are above minimum stock.</p>
            ) : (
              <div className="space-y-2">
                {snapshot.lowStockProducts.slice(0, 3).map((p) => (
                  <div key={p.id} className="flex items-center justify-between text-xs py-1 border-b border-stone-100 last:border-0">
                    <span className="font-medium text-stone-800">{p.name}</span>
                    <span className="font-mono font-semibold text-orange-700 tabular-nums">
                      {p.availableStock} {p.unit} left
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => onNavigate('orders')}
              className="text-left vv-surface-3d rounded-2xl p-4 space-y-1"
            >
              <div className="text-xs text-stone-500 flex items-center gap-1.5">
                <ShoppingBag className="w-3.5 h-3.5 text-orange-600" />
                <span>Online Orders</span>
              </div>
              <div className="text-lg font-bold font-mono text-stone-900 tabular-nums">
                {pendingOrders.length > 0 ? `${pendingOrders.length} Due` : allOrders.length}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('error_detector')}
              className="text-left vv-surface-3d rounded-2xl p-4 space-y-1"
            >
              <div className="text-xs text-stone-500 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-orange-600" />
                <span>Audit Alerts</span>
              </div>
              <div className="text-lg font-bold font-mono text-stone-900 tabular-nums">
                {snapshot.accountingIssues.length}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('reminders')}
              className="text-left vv-surface-3d rounded-2xl p-4 space-y-1"
            >
              <div className="text-xs text-stone-500 flex items-center gap-1.5">
                <Bell className="w-3.5 h-3.5 text-amber-600" />
                <span>Reminders</span>
              </div>
              <div className="text-lg font-bold font-mono text-stone-900 tabular-nums">
                {pendingReminders.length}
              </div>
            </button>
          </div>

          <div className="vv-surface-3d rounded-2xl p-4 flex items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <div className="text-xs font-bold text-stone-900 flex items-center gap-1.5">
                <QrCode className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                <span>QR Digital Card &amp; Mini Store</span>
              </div>
              <div className="text-[11px] text-stone-500 truncate">
                {snapshot.businessCard?.isTemporarilyUnavailable
                  ? 'Store orders paused'
                  : snapshot.businessCard?.isPublished
                    ? `Live · ${activeStoreProducts.length} product(s) orderable`
                    : 'Unpublished draft'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('business_card')}
              className="px-3 py-1.5 text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap shrink-0"
            >
              Open Card
            </button>
          </div>
        </div>
      </div>

      {/* Recent Sales Activity */}
      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-stone-900">Recent Sales Invoices</h3>
          <button
            type="button"
            onClick={() => onNavigate('ledger')}
            className="text-xs font-semibold text-orange-700 hover:underline"
          >
            Open Business Ledger
          </button>
        </div>

        {activeSales.length === 0 ? (
          <div className="py-8 text-center space-y-3">
            <p className="text-sm text-stone-600">{t.empty.noSales}</p>
            <div className="flex flex-wrap justify-center gap-2.5">
              <button
                type="button"
                onClick={() => onNavigate('sales')}
                className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                Add First Sale
              </button>
              <button
                type="button"
                onClick={() => onNavigate('customers')}
                className="px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-[#FEF3C7]"
              >
                Add First Customer
              </button>
              <button
                type="button"
                onClick={() => onNavigate('inventory')}
                className="px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-[#FEF3C7]"
              >
                Add First Product
              </button>
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-amber-200/70 text-stone-500">
                  <th className="py-2.5 pr-4 font-semibold">Invoice</th>
                  <th className="py-2.5 pr-4 font-semibold">Date</th>
                  <th className="py-2.5 pr-4 font-semibold">Customer</th>
                  <th className="py-2.5 pr-4 font-semibold">Items</th>
                  <th className="py-2.5 pr-4 font-semibold">Mode</th>
                  <th className="py-2.5 text-right font-semibold">Net Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {activeSales.slice(0, 6).map((s) => (
                  <tr key={s.id} className="hover:bg-amber-50/40">
                    <td className="py-2.5 pr-4 font-mono font-semibold text-stone-900">{s.invoiceNumber}</td>
                    <td className="py-2.5 pr-4 text-stone-600 tabular-nums">{s.saleDate}</td>
                    <td className="py-2.5 pr-4 text-stone-800">{s.customerName || 'Walk-in Customer'}</td>
                    <td className="py-2.5 pr-4 text-stone-600">
                      {s.items.map((i) => `${i.productName} (${i.quantity})`).join(', ')}
                    </td>
                    <td className="py-2.5 pr-4 font-medium text-orange-700">{s.paymentMode}</td>
                    <td className="py-2.5 text-right font-mono font-bold text-stone-900 tabular-nums">
                      ₹{s.netAmount.toLocaleString('en-IN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
