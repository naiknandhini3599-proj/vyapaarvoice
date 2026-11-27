import React, { useState } from 'react';
import { Loader2, Plus, Receipt, Trash2, Wallet, XCircle } from 'lucide-react';
import type {
  AppModuleId,
  BusinessWorkspaceSnapshot,
  PaymentMode,
} from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { calculateLineTotal, roundCurrency } from '../../../shared/finance.ts';
import { apiFetchJson } from '../../lib/api.ts';

interface SalesExpensesViewProps {
  mode: 'sales' | 'expenses';
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
  onNavigate: (module: AppModuleId) => void;
}

interface DraftLine {
  productId: string;
  productName: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  discountAmount: string;
}

export const SalesExpensesView: React.FC<SalesExpensesViewProps> = ({
  mode,
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
  onNavigate,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sales form state
  const [lines, setLines] = useState<DraftLine[]>([
    { productId: '', productName: '', quantity: '1', unit: 'pcs', unitPrice: '', discountAmount: '0' },
  ]);
  const [customerId, setCustomerId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('Cash');
  const [paidAmount, setPaidAmount] = useState('');
  const [invoiceDiscount, setInvoiceDiscount] = useState('0');
  const [taxAmount, setTaxAmount] = useState('0');
  const [saleDate, setSaleDate] = useState(new Date().toISOString().slice(0, 10));
  const [saleNotes, setSaleNotes] = useState('');

  // Expense form state
  const [expTitle, setExpTitle] = useState('');
  const [expCategory, setExpCategory] = useState('Operating Expense');
  const [expAmount, setExpAmount] = useState('');
  const [expMode, setExpMode] = useState<'Cash' | 'UPI' | 'Bank'>('Cash');
  const [expDate, setExpDate] = useState(new Date().toISOString().slice(0, 10));
  const [expNotes, setExpNotes] = useState('');

  const updateLine = (idx: number, patch: Partial<DraftLine>) => {
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  };

  const handleProductPick = (idx: number, prodId: string) => {
    const p = snapshot.products.find((x) => x.id === prodId);
    if (!p) {
      updateLine(idx, { productId: '' });
      return;
    }
    updateLine(idx, {
      productId: p.id,
      productName: p.name,
      unit: p.unit,
      unitPrice: String(p.sellingPrice),
    });
  };

  const computeDraftNet = () => {
    try {
      const gross = lines.reduce((sum, l) => {
        const q = Number(l.quantity) || 0;
        const p = Number(l.unitPrice) || 0;
        const d = Number(l.discountAmount) || 0;
        if (q <= 0 || p < 0) return sum;
        return sum + calculateLineTotal({ quantity: q, unitPrice: p, discountAmount: Math.min(d, q * p) });
      }, 0);
      const disc = Math.max(0, Number(invoiceDiscount) || 0);
      const tax = Math.max(0, Number(taxAmount) || 0);
      return roundCurrency(Math.max(0, gross - disc + tax));
    } catch {
      return 0;
    }
  };

  const handleCreateSale = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const validItems = lines
      .filter((l) => l.productName.trim() && Number(l.quantity) > 0 && Number(l.unitPrice) >= 0)
      .map((l) => ({
        productId: l.productId || undefined,
        productName: l.productName.trim(),
        quantity: Number(l.quantity),
        unit: l.unit.trim() || 'pcs',
        unitPrice: Number(l.unitPrice),
        discountAmount: Number(l.discountAmount) || 0,
      }));

    if (validItems.length === 0) {
      setError('Add at least one product or item with positive quantity and price.');
      return;
    }
    if ((paymentMode === 'Udhaar' || paymentMode === 'Mixed') && !customerId && !customerName.trim()) {
      setError('Please select or enter a customer name for Udhaar / Mixed credit sales.');
      return;
    }

    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>('/api/sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          customerId: customerId || undefined,
          customerName: customerName.trim() || undefined,
          saleDate,
          discountAmount: Number(invoiceDiscount) || 0,
          taxAmount: Number(taxAmount) || 0,
          paidAmount: paymentMode === 'Mixed' ? Number(paidAmount) || 0 : undefined,
          paymentMode,
          notes: saleNotes.trim(),
          items: validItems,
        }),
      });
      if (!json.snapshot) throw new Error(json.error || 'Failed to record sale.');
      onSnapshotUpdate(json.snapshot);
      setLines([{ productId: '', productName: '', quantity: '1', unit: 'pcs', unitPrice: '', discountAmount: '0' }]);
      setInvoiceDiscount('0');
      setTaxAmount('0');
      setPaidAmount('');
      setSaleNotes('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save sale.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelSale = async (saleId: string) => {
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/sales/${saleId}/cancel`,
        {
          method: 'POST',
          headers: { ...apiHeaders },
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Failed to cancel sale.');
      onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel invoice.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!expTitle.trim() || Number(expAmount) <= 0) {
      setError('Expense title and a positive Rupee amount are required.');
      return;
    }
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>('/api/expenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          title: expTitle.trim(),
          category: expCategory,
          amount: Number(expAmount),
          paymentMode: expMode,
          expenseDate: expDate,
          notes: expNotes.trim(),
        }),
      });
      if (!json.snapshot) throw new Error(json.error || 'Failed to record expense.');
      onSnapshotUpdate(json.snapshot);
      setExpTitle('');
      setExpAmount('');
      setExpNotes('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save expense.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelExpense = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(`/api/expenses/${id}`, {
        method: 'DELETE',
        headers: { ...apiHeaders },
      });
      if (!json.snapshot) throw new Error(json.error || 'Unable to cancel expense.');
      onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel expense.');
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'sales') {
    const draftNet = computeDraftNet();
    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}

        {/* Multi-Product Sales Form */}
        <form onSubmit={handleCreateSale} className="vv-surface-3d rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-amber-200/60 pb-3">
            <div>
              <h2 className="text-lg font-bold text-stone-900">Create New Sale Invoice</h2>
              <p className="text-xs text-stone-500">
                Automatically deducts inventory stock and records Cash/UPI payments or customer Udhaar.
              </p>
            </div>
            <div className="text-right">
              <div className="text-xs text-stone-500">Calculated Net Total</div>
              <div className="text-xl font-bold font-mono text-orange-700 tabular-nums">
                ₹{draftNet.toLocaleString('en-IN')}
              </div>
            </div>
          </div>

          <div className="space-y-3">
            {lines.map((line, idx) => (
              <div key={idx} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end bg-amber-50/50 p-3 rounded-xl border border-amber-200/50">
                <div className="md:col-span-3">
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">Inventory Product</label>
                  <select
                    value={line.productId}
                    onChange={(e) => handleProductPick(idx, e.target.value)}
                    className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-lg"
                  >
                    <option value="">Custom Item...</option>
                    {snapshot.products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.availableStock} {p.unit} · ₹{p.sellingPrice})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-3">
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">Item Name</label>
                  <input
                    type="text"
                    required
                    value={line.productName}
                    onChange={(e) => updateLine(idx, { productName: e.target.value })}
                    placeholder="e.g., Basmati Rice"
                    className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-lg"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">Qty ({line.unit})</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={line.quantity}
                    onChange={(e) => updateLine(idx, { quantity: e.target.value })}
                    className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-[11px] font-medium text-stone-600 mb-1">Unit Price (₹)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={line.unitPrice}
                    onChange={(e) => updateLine(idx, { unitPrice: e.target.value })}
                    className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono"
                  />
                </div>
                <div className="md:col-span-2 flex items-center gap-1.5">
                  <div className="flex-1">
                    <label className="block text-[11px] font-medium text-stone-600 mb-1">Line Disc (₹)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={line.discountAmount}
                      onChange={(e) => updateLine(idx, { discountAmount: e.target.value })}
                      className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono"
                    />
                  </div>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-2 text-red-600 hover:bg-red-50 rounded-lg mt-4"
                      title="Remove line"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                setLines((prev) => [
                  ...prev,
                  { productId: '', productName: '', quantity: '1', unit: 'pcs', unitPrice: '', discountAmount: '0' },
                ])
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-orange-700 bg-amber-100 rounded-lg hover:bg-amber-200"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Another Item Line</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-2 border-t border-amber-200/60">
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Existing Customer</label>
              <select
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="">Walk-in / New Customer</option>
                {snapshot.customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} (Due: ₹{c.outstandingBalance})
                  </option>
                ))}
              </select>
            </div>
            {!customerId && (
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">New Customer Name (optional)</label>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Walk-in Customer"
                  className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Payment Mode</label>
              <select
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="Cash">Cash</option>
                <option value="UPI">UPI</option>
                <option value="Udhaar">Udhaar (Credit)</option>
                <option value="Mixed">Mixed (Partial Paid + Udhaar)</option>
              </select>
            </div>
            {paymentMode === 'Mixed' && (
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">Paid Now (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={paidAmount}
                  onChange={(e) => setPaidAmount(e.target.value)}
                  placeholder="0"
                  className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Sale Date</label>
              <input
                type="date"
                value={saleDate}
                onChange={(e) => setSaleDate(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Invoice Discount / Tax (₹)</label>
              <div className="flex gap-1.5">
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={invoiceDiscount}
                  onChange={(e) => setInvoiceDiscount(e.target.value)}
                  placeholder="Disc"
                  className="w-1/2 px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={taxAmount}
                  onChange={(e) => setTaxAmount(e.target.value)}
                  placeholder="Tax"
                  className="w-1/2 px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <input
              type="text"
              value={saleNotes}
              onChange={(e) => setSaleNotes(e.target.value)}
              placeholder="Optional invoice notes..."
              className="flex-1 min-w-[220px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 disabled:opacity-60"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{t.common.save} Sale Invoice</span>
            </button>
          </div>
        </form>

        {/* Sales Invoices Table */}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-stone-900">Recorded Sales ({snapshot.sales.length})</h3>
            <button
              type="button"
              onClick={() => onNavigate('invoices')}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-orange-700 hover:underline"
            >
              <Receipt className="w-3.5 h-3.5" />
              <span>Print &amp; Search Invoices</span>
            </button>
          </div>
          {snapshot.sales.length === 0 ? (
            <p className="text-sm text-stone-500 py-6 text-center">{t.empty.noSales}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2 pr-3 font-semibold">Invoice</th>
                    <th className="py-2 pr-3 font-semibold">Date</th>
                    <th className="py-2 pr-3 font-semibold">Customer</th>
                    <th className="py-2 pr-3 font-semibold">Items</th>
                    <th className="py-2 pr-3 font-semibold">Mode / Status</th>
                    <th className="py-2 pr-3 text-right font-semibold">Net Amount</th>
                    <th className="py-2 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {snapshot.sales.map((sale) => (
                    <tr key={sale.id} className={sale.status === 'cancelled' ? 'opacity-55' : ''}>
                      <td className="py-2.5 pr-3 font-mono font-semibold text-stone-900">{sale.invoiceNumber}</td>
                      <td className="py-2.5 pr-3 tabular-nums text-stone-600">{sale.saleDate}</td>
                      <td className="py-2.5 pr-3 text-stone-800">{sale.customerName || 'Walk-in'}</td>
                      <td className="py-2.5 pr-3 text-stone-600">
                        {sale.items.map((i) => `${i.productName} ×${i.quantity}`).join(', ')}
                      </td>
                      <td className="py-2.5 pr-3">
                        <span className="font-medium text-orange-700">{sale.paymentMode}</span>
                        <span className="text-stone-400"> · </span>
                        <span className="text-stone-600">{sale.status}</span>
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono font-bold tabular-nums">
                        ₹{sale.netAmount.toLocaleString('en-IN')}
                      </td>
                      <td className="py-2.5 text-right">
                        {sale.status !== 'cancelled' && (
                          <button
                            type="button"
                            onClick={() => handleCancelSale(sale.id)}
                            disabled={busy}
                            className="inline-flex items-center gap-1 text-red-600 hover:underline font-medium"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Cancel</span>
                          </button>
                        )}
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
  }

  // EXPENSES MODE
  const activeExpenses = snapshot.expenses.filter((e) => e.status === 'active');
  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
      )}

      <form onSubmit={handleCreateExpense} className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
          <Wallet className="w-5 h-5 text-orange-600" />
          <h2 className="text-lg font-bold text-stone-900">Record Shop Expense</h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="lg:col-span-2">
            <label className="block text-xs font-medium text-stone-700 mb-1">Expense Title</label>
            <input
              type="text"
              required
              value={expTitle}
              onChange={(e) => setExpTitle(e.target.value)}
              placeholder="e.g., Shop Rent, Electricity Bill, Transport"
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-stone-700 mb-1">Category</label>
            <select
              value={expCategory}
              onChange={(e) => setExpCategory(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            >
              <option>Operating Expense</option>
              <option>Staff &amp; Wages</option>
              <option>Utilities</option>
              <option>Rent &amp; Maintenance</option>
              <option>Transport &amp; Delivery</option>
              <option>Stock Purchase</option>
              <option>Supplies</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-stone-700 mb-1">Amount (₹)</label>
            <input
              type="number"
              required
              min="1"
              step="0.01"
              value={expAmount}
              onChange={(e) => setExpAmount(e.target.value)}
              placeholder="500"
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-stone-700 mb-1">Payment Mode</label>
            <select
              value={expMode}
              onChange={(e) => setExpMode(e.target.value as 'Cash' | 'UPI' | 'Bank')}
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            >
              <option value="Cash">Cash</option>
              <option value="UPI">UPI</option>
              <option value="Bank">Bank</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 flex-1">
            <input
              type="date"
              value={expDate}
              onChange={(e) => setExpDate(e.target.value)}
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            <input
              type="text"
              value={expNotes}
              onChange={(e) => setExpNotes(e.target.value)}
              placeholder="Optional note or vendor..."
              className="flex-1 min-w-[200px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 disabled:opacity-60"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{t.common.save} Expense</span>
          </button>
        </div>
      </form>

      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <h3 className="text-base font-bold text-stone-900">Recorded Expenses ({activeExpenses.length})</h3>
        {activeExpenses.length === 0 ? (
          <p className="text-sm text-stone-500 py-6 text-center">{t.empty.noExpenses}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-amber-200/70 text-stone-500">
                  <th className="py-2 pr-3 font-semibold">Date</th>
                  <th className="py-2 pr-3 font-semibold">Title</th>
                  <th className="py-2 pr-3 font-semibold">Category</th>
                  <th className="py-2 pr-3 font-semibold">Mode</th>
                  <th className="py-2 pr-3 text-right font-semibold">Amount</th>
                  <th className="py-2 text-right font-semibold">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {activeExpenses.map((exp) => (
                  <tr key={exp.id}>
                    <td className="py-2.5 pr-3 tabular-nums text-stone-600">{exp.expenseDate}</td>
                    <td className="py-2.5 pr-3 font-medium text-stone-900">{exp.title}</td>
                    <td className="py-2.5 pr-3 text-stone-600">{exp.category}</td>
                    <td className="py-2.5 pr-3 text-orange-700 font-medium">{exp.paymentMode}</td>
                    <td className="py-2.5 pr-3 text-right font-mono font-bold tabular-nums">
                      ₹{exp.amount.toLocaleString('en-IN')}
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => handleCancelExpense(exp.id)}
                        disabled={busy}
                        className="text-red-600 hover:underline font-medium"
                      >
                        Cancel
                      </button>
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
