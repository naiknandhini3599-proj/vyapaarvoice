import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Plus,
  Printer,
  Receipt,
  Search,
  ShieldCheck,
  UserCheck,
  Wrench,
  X,
} from 'lucide-react';
import type { BusinessWorkspaceSnapshot, PaymentRecord, SaleRecord } from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';
import {
  downloadInvoicePdf,
  downloadReceiptPdf,
  getInvoicePaymentStatus,
  printTargetOnly,
  type ReceiptBalanceSummary,
} from '../../utils/pdfPrint.ts';

interface AuditErrorsInvoicesPaymentsViewProps {
  mode: 'error_detector' | 'audit' | 'invoices' | 'payments';
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

export const AuditErrorsInvoicesPaymentsView: React.FC<AuditErrorsInvoicesPaymentsViewProps> = ({
  mode,
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [busy, setBusy] = useState(false);
  const [fixingIssueId, setFixingIssueId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const paymentLockRef = useRef(false);
  const fixingIdsRef = useRef(new Set<string>());

  // Invoice search & print selection
  const [invSearch, setInvSearch] = useState('');
  const [selectedSaleId, setSelectedSaleId] = useState<string>(snapshot.sales[0]?.id || '');

  // Payment creation & receipt print selection
  const [payCustomerId, setPayCustomerId] = useState('');
  const [payCustomerName, setPayCustomerName] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payMode, setPayMode] = useState<'Cash' | 'UPI' | 'Bank'>('Cash');
  const [payRef, setPayRef] = useState('');
  const [payNote, setPayNote] = useState('');
  const [selectedPaymentId, setSelectedPaymentId] = useState<string>(snapshot.payments[0]?.id || '');

  const filteredSales = useMemo(() => {
    const q = invSearch.trim().toLowerCase();
    if (!q) return snapshot.sales;
    return snapshot.sales.filter(
      (s) =>
        s.invoiceNumber.toLowerCase().includes(q) ||
        (s.customerName || '').toLowerCase().includes(q) ||
        s.items.some((it) => it.productName.toLowerCase().includes(q))
    );
  }, [snapshot.sales, invSearch]);

  const auditTotals = useMemo(() => {
    const activeSales = snapshot.sales.filter((s) => s.status !== 'cancelled');
    const totalSalesPaid = activeSales.reduce((sum, s) => sum + s.paidAmount, 0);
    const totalIncomingPay = snapshot.payments
      .filter((p) => p.paymentDirection === 'incoming')
      .reduce((sum, p) => sum + p.amount, 0);
    return { totalSalesPaid, totalIncomingPay };
  }, [snapshot.sales, snapshot.payments]);

  const activePayment: PaymentRecord | undefined = useMemo(
    () => snapshot.payments.find((p) => p.id === selectedPaymentId) || snapshot.payments[0],
    [snapshot.payments, selectedPaymentId]
  );

  const receiptSummary: ReceiptBalanceSummary | null = useMemo(() => {
    const payment = activePayment;
    if (!payment) return null;
    const dateDigits =
      (payment.paymentDate || '').replace(/-/g, '') || new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const idTail = payment.id.replace(/[^a-zA-Z0-9]/g, '').slice(-4).toUpperCase() || '0001';
    const receiptNumber = `RCPT-${dateDigits}-${idTail}`;
    const relatedInvoiceNumber = payment.saleId
      ? snapshot.sales.find((s) => s.id === payment.saleId)?.invoiceNumber
      : undefined;

    const cust = payment.customerId
      ? snapshot.customers.find((c) => c.id === payment.customerId)
      : undefined;
    if (!cust) {
      return { receiptNumber, relatedInvoiceNumber };
    }

    let remainingBalance = Number(cust.outstandingBalance) || 0;
    for (const cr of snapshot.creditTransactions) {
      if (cr.customerId !== cust.id) continue;
      if (cr.createdAt > payment.createdAt) {
        if (cr.entryType === 'credit_given' || cr.entryType === 'adjustment') {
          remainingBalance -= Number(cr.amount) || 0;
        }
      }
    }
    for (const p of snapshot.payments) {
      if (p.customerId !== cust.id || p.id === payment.id) continue;
      if (p.createdAt > payment.createdAt) {
        if (p.paymentDirection === 'incoming') {
          remainingBalance += Number(p.amount) || 0;
        } else {
          remainingBalance -= Number(p.amount) || 0;
        }
      }
    }
    remainingBalance = Math.max(0, Math.round(remainingBalance * 100) / 100);
    const previousBalance = Math.max(
      0,
      Math.round(
        (payment.paymentDirection === 'incoming'
          ? remainingBalance + Number(payment.amount)
          : remainingBalance - Number(payment.amount)) * 100
      ) / 100
    );

    return {
      receiptNumber,
      relatedInvoiceNumber,
      previousBalance,
      remainingBalance,
    };
  }, [activePayment, snapshot.sales, snapshot.customers, snapshot.creditTransactions, snapshot.payments]);

  const handleApplyFix = async (issueId: string) => {
    if (fixingIdsRef.current.has(issueId)) return;
    fixingIdsRef.current.add(issueId);
    setFixingIssueId(issueId);
    setError(null);
    setStatusMsg(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/audit/fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ issueId }),
      });
      if (!json.snapshot) throw new Error('Failed to apply accounting fix.');
      onSnapshotUpdate(json.snapshot);
      setStatusMsg('Accounting correction applied and logged to Audit Trail.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to apply fix.');
    } finally {
      fixingIdsRef.current.delete(issueId);
      setFixingIssueId((prev) => (prev === issueId ? null : prev));
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || paymentLockRef.current) return;
    setError(null);
    if (!payAmount || Number(payAmount) <= 0) {
      setError('Enter a positive payment amount.');
      return;
    }
    const cust = snapshot.customers.find((c) => c.id === payCustomerId);
    paymentLockRef.current = true;
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          customerId: cust?.id,
          customerName: cust?.name || payCustomerName.trim() || 'Walk-in / Settlement',
          amount: Number(payAmount),
          paymentMode: payMode,
          referenceNumber: payRef.trim(),
          note: payNote.trim() || 'Customer payment received',
        }),
      });
      if (!json.snapshot) throw new Error('Failed to save payment.');
      onSnapshotUpdate(json.snapshot);
      setStatusMsg('Payment receipt recorded and customer balance updated.');
      setPayAmount('');
      setPayRef('');
      setPayNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save payment.');
    } finally {
      paymentLockRef.current = false;
      setBusy(false);
    }
  };

  if (mode === 'error_detector') {
    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
            <AlertTriangle className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.error_detector}</h2>
              <p className="text-xs text-stone-500">
                Inspects mismatched invoice totals, duplicate entries, missing payments, customer balances, stock reconciliation &amp; missing cost prices.
              </p>
            </div>
          </div>

          {snapshot.accountingIssues.length === 0 ? (
            <div className="py-12 text-center space-y-2">
              <CheckCircle2 className="w-9 h-9 text-orange-600 mx-auto" />
              <div className="text-base font-bold text-stone-900">No Accounting Discrepancies Found</div>
              <p className="text-xs text-stone-500">
                All sales totals, payments, customer udhaar balances, and stock movements reconcile cleanly.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {snapshot.accountingIssues.map((issue) => (
                <div
                  key={issue.id}
                  className="p-4 bg-[#FFFDF5] border border-amber-300/80 rounded-2xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span
                        className={`px-2 py-0.5 rounded-md font-bold uppercase ${
                          issue.severity === 'high'
                            ? 'bg-red-100 text-red-800'
                            : issue.severity === 'medium'
                              ? 'bg-orange-100 text-orange-800'
                              : 'bg-amber-100 text-amber-900'
                        }`}
                      >
                        {issue.severity}
                      </span>
                      <span className="font-mono font-semibold text-stone-800">{issue.referenceLabel}</span>
                    </div>
                    <div className="text-sm font-medium text-stone-900">{issue.description}</div>
                    <div className="text-xs text-stone-500">
                      Suggested Action: {issue.suggestedAction}
                      {issue.expectedValue ? ` (Expected: ${issue.expectedValue} · Actual: ${issue.actualValue})` : ''}
                    </div>
                  </div>
                  {issue.canAutoFix && (
                    <button
                      type="button"
                      disabled={fixingIssueId === issue.id}
                      onClick={() => handleApplyFix(issue.id)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl shrink-0 disabled:opacity-60"
                    >
                      {fixingIssueId === issue.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Wrench className="w-3.5 h-3.5" />
                      )}
                      <span>{fixingIssueId === issue.id ? 'Applying...' : 'Confirm & Apply Fix'}</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'audit') {
    const { totalSalesPaid, totalIncomingPay } = auditTotals;

    return (
      <div className="space-y-6">
        <div className="vv-surface-3d rounded-2xl p-6 space-y-5">
          <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
            <ShieldCheck className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.audit}</h2>
              <p className="text-xs text-stone-500">
                Chronological audit trail of sales, payments, stock adjustments, returns, and accounting fixes.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <div className="p-4 bg-amber-50/70 rounded-xl border border-amber-200/60">
              <div className="text-stone-500">Sales Paid Immediately</div>
              <div className="text-lg font-bold font-mono text-stone-900 mt-1 tabular-nums">
                ₹{totalSalesPaid.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-4 bg-amber-50/70 rounded-xl border border-amber-200/60">
              <div className="text-stone-500">Total Incoming Payments Recorded</div>
              <div className="text-lg font-bold font-mono text-stone-900 mt-1 tabular-nums">
                ₹{totalIncomingPay.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-4 bg-amber-50/70 rounded-xl border border-amber-200/60">
              <div className="text-stone-500">Audit Flags Pending</div>
              <div className="text-lg font-bold font-mono text-orange-700 mt-1 tabular-nums">
                {snapshot.accountingIssues.length}
              </div>
            </div>
          </div>

          <div className="space-y-3">
            <h3 className="text-sm font-bold text-stone-900">Audit Logs ({snapshot.auditLogs.length})</h3>
            {snapshot.auditLogs.length === 0 ? (
              <p className="text-xs text-stone-500 py-4">No audit trail events recorded yet.</p>
            ) : (
              <div className="overflow-x-auto max-h-96">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-amber-200/70 text-stone-500">
                      <th className="py-2 pr-3 font-semibold">Timestamp</th>
                      <th className="py-2 pr-3 font-semibold">Entity</th>
                      <th className="py-2 pr-3 font-semibold">Action</th>
                      <th className="py-2 font-semibold">Snapshot Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {snapshot.auditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="py-2 pr-3 font-mono text-stone-500 whitespace-nowrap">
                          {new Date(log.createdAt).toLocaleString('en-IN')}
                        </td>
                        <td className="py-2 pr-3 font-semibold text-orange-700">{log.entityType}</td>
                        <td className="py-2 pr-3 font-medium text-stone-900">{log.action}</td>
                        <td className="py-2 font-mono text-[11px] text-stone-600 max-w-md truncate">
                          {JSON.stringify(log.afterData || log.beforeData || {})}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'invoices') {
    const activeInvoice: SaleRecord | undefined =
      filteredSales.find((s) => s.id === selectedSaleId) || filteredSales[0];
    const invoicePayStatus = activeInvoice ? getInvoicePaymentStatus(activeInvoice) : null;

    return (
      <div className="space-y-6">
        {error && (
          <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}
        <div className="no-print vv-surface-3d rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Receipt className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.invoices}</h2>
              <p className="text-xs text-stone-500">
                Search invoices by invoice number, customer name, or item name and print or save PDF bills.
              </p>
            </div>
          </div>
          {activeInvoice && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  const res = printTargetOnly('vv-invoice-print');
                  if (!res.ok) setError(res.error || 'Unable to print invoice.');
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{t.common.print}</span>
              </button>
              <button
                type="button"
                onClick={() => downloadInvoicePdf(snapshot.business, activeInvoice)}
                className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70"
              >
                <Download className="w-3.5 h-3.5 text-orange-600" />
                <span>Save PDF</span>
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="no-print lg:col-span-5 vv-surface-3d rounded-2xl p-5 space-y-4">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#8A6743] absolute left-3 top-3" />
              <input
                type="text"
                value={invSearch}
                onChange={(e) => setInvSearch(e.target.value)}
                placeholder="Search invoice #, customer, or item..."
                aria-label="Search invoices"
                className="w-full pl-8 pr-8 py-2 min-h-[40px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
              />
              {invSearch && (
                <button
                  type="button"
                  onClick={() => setInvSearch('')}
                  aria-label="Clear invoice search"
                  className="absolute right-2 top-2 p-1 text-[#8A6743] hover:text-[#291D14] rounded-md"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {filteredSales.length === 0 ? (
              <p className="text-xs text-[#6E4E37] py-8 text-center">{t.empty.noSales}</p>
            ) : (
              <div className="space-y-2 max-h-[460px] overflow-y-auto pr-1">
                {filteredSales.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSelectedSaleId(s.id)}
                    className={`w-full text-left p-3.5 rounded-xl border transition-all flex items-center justify-between gap-3 ${
                      activeInvoice?.id === s.id
                        ? 'vv-surface-butter border-orange-400'
                        : 'bg-[#FFFDF5] border-amber-200/80 hover:border-amber-400'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-mono font-bold text-[#291D14]">{s.invoiceNumber}</div>
                      <div className="text-xs text-[#6E4E37] truncate">
                        {s.customerName || 'Walk-in'} · {s.saleDate}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-sm font-mono font-bold text-[#291D14] tabular-nums">
                        ₹{s.netAmount.toLocaleString('en-IN')}
                      </div>
                      <div className="text-[11px] text-orange-700 font-medium">{s.paymentMode}</div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div
            id="vv-invoice-print"
            className="lg:col-span-7 print-only-area vv-print-white vv-surface-3d rounded-2xl p-5 sm:p-8 print:bg-white space-y-5"
          >
            {!activeInvoice || !invoicePayStatus ? (
              <div className="py-16 text-center text-sm text-stone-500">{t.empty.noSales}</div>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-200 pb-4">
                  <div>
                    <div className="text-lg font-bold text-stone-900">{snapshot.business.name}</div>
                    <div className="text-xs text-stone-600">
                      {snapshot.business.address || snapshot.business.location}
                    </div>
                    {snapshot.business.phone && (
                      <div className="text-xs text-stone-600">Phone: {snapshot.business.phone}</div>
                    )}
                    {snapshot.business.gstRegistered && snapshot.business.gstin && (
                      <div className="text-xs font-mono font-semibold text-stone-800 mt-1">
                        GSTIN: {snapshot.business.gstin}
                      </div>
                    )}
                  </div>
                  <div className="text-right">
                    <div className="text-xs font-bold uppercase text-orange-700">Tax / Retail Invoice</div>
                    <div className="text-base font-mono font-bold text-stone-900 mt-0.5">
                      {activeInvoice.invoiceNumber}
                    </div>
                    <div className="text-xs text-stone-500">Date: {activeInvoice.saleDate}</div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-amber-50/70 p-3 rounded-xl">
                  <div>
                    <span className="text-stone-500">Billed To: </span>
                    <span className="font-semibold text-stone-900">
                      {activeInvoice.customerName || 'Walk-in Customer'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <span>
                      <span className="text-stone-500">Mode: </span>
                      <span className="font-semibold text-orange-700">{activeInvoice.paymentMode}</span>
                    </span>
                    <span>
                      <span className="text-stone-500">Status: </span>
                      <span className="font-bold text-stone-900">{invoicePayStatus.label}</span>
                    </span>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-stone-200 text-stone-500">
                        <th className="py-2 pr-2 font-semibold">Item Description</th>
                        <th className="py-2 pr-2 text-right font-semibold">Qty</th>
                        <th className="py-2 pr-2 text-right font-semibold">Rate</th>
                        <th className="py-2 text-right font-semibold">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {activeInvoice.items.map((it) => (
                        <tr key={it.id}>
                          <td className="py-2 pr-2 font-medium text-stone-900">{it.productName}</td>
                          <td className="py-2 pr-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {it.quantity} {it.unit}
                          </td>
                          <td className="py-2 pr-2 text-right font-mono tabular-nums whitespace-nowrap">
                            ₹{it.unitPrice}
                          </td>
                          <td className="py-2 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                            ₹{it.lineTotal.toLocaleString('en-IN')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="border-t border-stone-200 pt-3 space-y-1 text-xs max-w-xs ml-auto">
                  <div className="flex justify-between">
                    <span className="text-stone-500">Gross Subtotal</span>
                    <span className="font-mono tabular-nums">₹{activeInvoice.grossAmount.toLocaleString('en-IN')}</span>
                  </div>
                  {activeInvoice.discountAmount > 0 && (
                    <div className="flex justify-between">
                      <span className="text-stone-500">Discount</span>
                      <span className="font-mono tabular-nums">
                        -₹{activeInvoice.discountAmount.toLocaleString('en-IN')}
                      </span>
                    </div>
                  )}
                  {activeInvoice.taxAmount > 0 && (
                    <div className="flex justify-between">
                      <span className="text-stone-500">Tax / GST</span>
                      <span className="font-mono tabular-nums">+₹{activeInvoice.taxAmount.toLocaleString('en-IN')}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-sm font-bold text-stone-900 pt-1.5 border-t border-stone-200">
                    <span>Net Total</span>
                    <span className="font-mono tabular-nums">₹{activeInvoice.netAmount.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between text-stone-700 pt-1">
                    <span>Paid Amount</span>
                    <span className="font-mono font-semibold tabular-nums">
                      ₹{invoicePayStatus.paidAmount.toLocaleString('en-IN')}
                    </span>
                  </div>
                  <div className="flex justify-between font-semibold text-orange-700">
                    <span>Outstanding Balance</span>
                    <span className="font-mono tabular-nums">
                      ₹{invoicePayStatus.outstandingAmount.toLocaleString('en-IN')}
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  // PAYMENTS MODE
  return (
    <div className="space-y-6">
      {error && <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
      {statusMsg && (
        <div className="no-print p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">
          {statusMsg}
        </div>
      )}

      <form onSubmit={handleRecordPayment} className="no-print vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
          <UserCheck className="w-5 h-5 text-orange-600" />
          <h2 className="text-lg font-bold text-stone-900">Record Incoming Payment</h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <select
            value={payCustomerId}
            onChange={(e) => setPayCustomerId(e.target.value)}
            className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
          >
            <option value="">Select Customer (Optional)</option>
            {snapshot.customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} (Due: ₹{c.outstandingBalance})
              </option>
            ))}
          </select>
          {!payCustomerId && (
            <input
              type="text"
              value={payCustomerName}
              onChange={(e) => setPayCustomerName(e.target.value)}
              placeholder="Party name"
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
            />
          )}
          <input
            type="number"
            required
            min="1"
            step="0.01"
            value={payAmount}
            onChange={(e) => setPayAmount(e.target.value)}
            placeholder="Amount (₹)"
            className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl font-mono focus:outline-none focus:border-orange-500"
          />
          <select
            value={payMode}
            onChange={(e) => setPayMode(e.target.value as 'Cash' | 'UPI' | 'Bank')}
            className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
          >
            <option value="Cash">Cash</option>
            <option value="UPI">UPI</option>
            <option value="Bank">Bank Transfer</option>
          </select>
          <input
            type="text"
            value={payRef}
            onChange={(e) => setPayRef(e.target.value)}
            placeholder="UPI / Ref ID"
            className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <input
            type="text"
            value={payNote}
            onChange={(e) => setPayNote(e.target.value)}
            placeholder="Payment note..."
            className="flex-1 min-w-[200px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
          />
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-5 py-2.5 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            <span>Save Payment Receipt</span>
          </button>
        </div>
      </form>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="no-print lg:col-span-7 vv-surface-3d rounded-2xl p-6 space-y-3">
          <h3 className="text-base font-bold text-[#291D14]">Payment History ({snapshot.payments.length})</h3>
          {snapshot.payments.length === 0 ? (
            <p className="text-xs text-[#6E4E37] py-8 text-center">No payments recorded yet.</p>
          ) : (
            <div className="space-y-2 max-h-[380px] overflow-y-auto">
              {snapshot.payments.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedPaymentId(p.id)}
                  className={`w-full text-left p-3.5 rounded-xl border flex items-center justify-between gap-3 ${
                    activePayment?.id === p.id ? 'vv-surface-butter border-orange-400' : 'bg-[#FFFDF5] border-amber-200/80 hover:border-amber-400'
                  }`}
                >
                  <div>
                    <div className="text-xs font-bold text-[#291D14]">
                      {p.customerName || 'Counter Settlement'} · {p.paymentMode}
                    </div>
                    <div className="text-[11px] text-[#6E4E37]">
                      {p.paymentDate} · {p.paymentDirection === 'incoming' ? 'Received' : 'Refund Outgoing'}
                      {p.referenceNumber ? ` · Ref: ${p.referenceNumber}` : ''}
                    </div>
                  </div>
                  <div
                    className={`font-mono font-bold text-sm tabular-nums ${
                      p.paymentDirection === 'outgoing_refund' ? 'text-red-700' : 'text-[#291D14]'
                    }`}
                  >
                    {p.paymentDirection === 'outgoing_refund' ? '-' : '+'}₹{p.amount.toLocaleString('en-IN')}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div
          id="vv-receipt-print"
          className="lg:col-span-5 print-only-area vv-print-white vv-surface-3d rounded-2xl p-6 print:bg-white space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-3">
            <div>
              <h3 className="text-base font-bold text-stone-900">Payment Receipt</h3>
              {receiptSummary && (
                <div className="text-[11px] font-mono text-orange-700 font-semibold">
                  {receiptSummary.receiptNumber}
                </div>
              )}
            </div>
            {activePayment && receiptSummary && (
              <div className="no-print flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    const res = printTargetOnly('vv-receipt-print');
                    if (!res.ok) setError(res.error || 'Unable to print payment receipt.');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-lg"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => downloadReceiptPdf(snapshot.business, activePayment, receiptSummary)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-lg hover:bg-amber-100/70"
                >
                  <Download className="w-3.5 h-3.5 text-orange-600" />
                  <span>Save PDF</span>
                </button>
              </div>
            )}
          </div>
          {!activePayment || !receiptSummary ? (
            <p className="text-xs text-stone-500 py-8 text-center">Select a payment to preview its receipt.</p>
          ) : (
            <div className="space-y-3 text-xs">
              <div>
                <div className="font-bold text-base text-stone-900">{snapshot.business.name}</div>
                <div className="text-stone-600">
                  {[snapshot.business.address || snapshot.business.location, snapshot.business.phone]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              <div className="p-3.5 bg-amber-50 rounded-xl space-y-1.5">
                <div className="flex justify-between gap-2">
                  <span className="text-stone-500">Receipt #</span>
                  <span className="font-mono font-bold text-stone-900">{receiptSummary.receiptNumber}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-stone-500">Date &amp; Time</span>
                  <span className="font-mono font-semibold text-right">
                    {activePayment.paymentDate} · {new Date(activePayment.createdAt).toLocaleTimeString('en-IN')}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-stone-500">Party</span>
                  <span className="font-semibold text-right">{activePayment.customerName || 'Walk-in'}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-stone-500">Mode &amp; Status</span>
                  <span className="font-semibold text-orange-700 text-right">
                    {activePayment.paymentMode} ·{' '}
                    {activePayment.paymentDirection === 'outgoing_refund' ? 'Refund' : 'Paid / Received'}
                  </span>
                </div>
                {receiptSummary.relatedInvoiceNumber && (
                  <div className="flex justify-between gap-2">
                    <span className="text-stone-500">Related Invoice #</span>
                    <span className="font-mono font-semibold">{receiptSummary.relatedInvoiceNumber}</span>
                  </div>
                )}
                {activePayment.referenceNumber && (
                  <div className="flex justify-between gap-2">
                    <span className="text-stone-500">Ref / UTR #</span>
                    <span className="font-mono">{activePayment.referenceNumber}</span>
                  </div>
                )}
                {receiptSummary.previousBalance !== undefined && (
                  <div className="flex justify-between gap-2 pt-1 border-t border-amber-200/70">
                    <span className="text-stone-500">Previous Outstanding</span>
                    <span className="font-mono tabular-nums">
                      ₹{receiptSummary.previousBalance.toLocaleString('en-IN')}
                    </span>
                  </div>
                )}
                <div className="flex justify-between text-sm font-bold pt-1.5 border-t border-amber-200">
                  <span>{activePayment.paymentDirection === 'outgoing_refund' ? 'Refund Amount' : 'Amount Received'}</span>
                  <span className="font-mono tabular-nums">₹{activePayment.amount.toLocaleString('en-IN')}</span>
                </div>
                {receiptSummary.remainingBalance !== undefined && (
                  <div className="flex justify-between gap-2 font-semibold text-orange-800">
                    <span>Remaining Balance</span>
                    <span className="font-mono tabular-nums">
                      ₹{receiptSummary.remainingBalance.toLocaleString('en-IN')}
                    </span>
                  </div>
                )}
              </div>
              {activePayment.note && <div className="text-stone-600">Note: {activePayment.note}</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
