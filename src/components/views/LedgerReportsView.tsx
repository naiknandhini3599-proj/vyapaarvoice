import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Printer,
  Search,
  X,
} from 'lucide-react';
import type { AppModuleId, BusinessWorkspaceSnapshot } from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { downloadStructuredReportPdf, printTargetOnly } from '../../utils/pdfPrint.ts';

interface LedgerReportsViewProps {
  mode: 'ledger' | 'pnl' | 'reports';
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  onNavigate: (module: AppModuleId) => void;
}

interface UnifiedLedgerRow {
  id: string;
  date: string;
  kind: 'Sale' | 'Expense' | 'Credit' | 'Payment' | 'Return';
  reference: string;
  party: string;
  mode: string;
  direction: 'In' | 'Out' | 'Credit' | 'Adjustment';
  amount: number;
  note: string;
}

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export const LedgerReportsView: React.FC<LedgerReportsViewProps> = ({
  mode,
  snapshot,
  t,
  onNavigate,
}) => {
  const [typeFilter, setTypeFilter] = useState<'ALL' | UnifiedLedgerRow['kind']>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);
  const exportTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (exportTimerRef.current !== null) {
        window.clearTimeout(exportTimerRef.current);
      }
    };
  }, []);

  const ledgerRows = useMemo<UnifiedLedgerRow[]>(() => {
    const rows: UnifiedLedgerRow[] = [];

    for (const s of snapshot.sales) {
      if (s.status === 'cancelled') continue;
      rows.push({
        id: `sale_${s.id}`,
        date: s.saleDate,
        kind: 'Sale',
        reference: s.invoiceNumber,
        party: s.customerName || 'Walk-in Customer',
        mode: s.paymentMode,
        direction: s.paymentMode === 'Udhaar' ? 'Credit' : 'In',
        amount: s.netAmount,
        note: s.items.map((i) => `${i.productName} ×${i.quantity}`).join(', ') || s.notes,
      });
    }

    for (const e of snapshot.expenses) {
      if (e.status !== 'active') continue;
      rows.push({
        id: `exp_${e.id}`,
        date: e.expenseDate,
        kind: 'Expense',
        reference: e.category,
        party: e.title,
        mode: e.paymentMode,
        direction: 'Out',
        amount: e.amount,
        note: e.notes || 'Operating expense',
      });
    }

    for (const c of snapshot.creditTransactions) {
      rows.push({
        id: `cr_${c.id}`,
        date: c.transactionDate,
        kind: 'Credit',
        reference: c.entryType === 'credit_given' ? 'Udhaar Given' : 'Credit Adj.',
        party: c.customerName || 'Customer',
        mode: 'Udhaar',
        direction: c.entryType === 'credit_given' ? 'Credit' : 'Adjustment',
        amount: c.amount,
        note: c.note,
      });
    }

    for (const p of snapshot.payments) {
      rows.push({
        id: `pay_${p.id}`,
        date: p.paymentDate,
        kind: 'Payment',
        reference: p.invoiceNumber || p.referenceNumber || 'Receipt',
        party: p.customerName || 'Walk-in / Settlement',
        mode: p.paymentMode,
        direction: p.paymentDirection === 'incoming' ? 'In' : 'Out',
        amount: p.amount,
        note: p.note,
      });
    }

    for (const r of snapshot.salesReturns) {
      rows.push({
        id: `ret_${r.id}`,
        date: r.returnDate,
        kind: 'Return',
        reference: r.invoiceNumber || r.saleId,
        party: r.productName || 'Returned Item',
        mode: r.refundMode,
        direction: 'Out',
        amount: r.returnAmount,
        note: `${r.returnedQuantity} returned · ${r.reason || 'Customer return'}`,
      });
    }

    return rows.sort((a, b) => b.date.localeCompare(a.date));
  }, [snapshot]);

  const filteredLedger = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return ledgerRows.filter((row) => {
      if (typeFilter !== 'ALL' && row.kind !== typeFilter) return false;
      if (fromDate && row.date < fromDate) return false;
      if (toDate && row.date > toDate) return false;
      if (!q) return true;
      return (
        row.reference.toLowerCase().includes(q) ||
        row.party.toLowerCase().includes(q) ||
        row.note.toLowerCase().includes(q) ||
        row.mode.toLowerCase().includes(q)
      );
    });
  }, [ledgerRows, typeFilter, searchTerm, fromDate, toDate]);

  const handleExportLedgerCsv = () => {
    const headers = ['Date', 'Type', 'Reference', 'Party / Item', 'Mode', 'Direction', 'Amount (INR)', 'Note'];
    const lines = [
      headers.map(escapeCsvCell).join(','),
      ...filteredLedger.map((r) =>
        [r.date, r.kind, r.reference, r.party, r.mode, r.direction, r.amount, r.note].map(escapeCsvCell).join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${snapshot.business.slug || 'vyapaarvoice'}-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setExportNotice(`Exported ${filteredLedger.length} ledger row${filteredLedger.length === 1 ? '' : 's'} to CSV.`);
    if (exportTimerRef.current !== null) {
      window.clearTimeout(exportTimerRef.current);
    }
    exportTimerRef.current = window.setTimeout(() => setExportNotice(null), 2600);
  };

  const handleDownloadLedgerPdf = () => {
    const totalIn = filteredLedger
      .filter((r) => r.direction === 'In')
      .reduce((acc, r) => acc + r.amount, 0);
    const totalOut = filteredLedger
      .filter((r) => r.direction === 'Out')
      .reduce((acc, r) => acc + r.amount, 0);
    downloadStructuredReportPdf({
      title: 'Unified Business Ledger',
      subtitle: `${snapshot.business.name} · ${filteredLedger.length} entries (${typeFilter === 'ALL' ? 'All Types' : typeFilter})`,
      business: snapshot.business,
      summaryCards: [
        { label: 'Total Entries', value: String(filteredLedger.length) },
        { label: 'Recorded Inflow', value: `₹${totalIn.toLocaleString('en-IN')}` },
        { label: 'Recorded Outflow', value: `₹${totalOut.toLocaleString('en-IN')}` },
        { label: 'Pending Udhaar', value: `₹${snapshot.pendingUdhaarTotal.toLocaleString('en-IN')}` },
      ],
      columns: [
        { label: 'Date', widthFraction: 0.9 },
        { label: 'Type', widthFraction: 0.8 },
        { label: 'Reference', widthFraction: 1.1 },
        { label: 'Party / Title', widthFraction: 1.5 },
        { label: 'Mode', widthFraction: 0.8 },
        { label: 'Amount', align: 'right', widthFraction: 1.0 },
      ],
      rows: filteredLedger.map((r) => [
        r.date,
        r.kind,
        r.reference,
        r.party,
        r.mode,
        `${r.direction === 'Out' ? '-' : ''}₹${r.amount.toLocaleString('en-IN')}`,
      ]),
      filename: `BusinessLedger_${new Date().toISOString().slice(0, 10)}.pdf`,
    });
  };

  const handleDownloadPnlPdf = () => {
    const { pnl } = snapshot;
    const rows = [
      ['Gross Sales', '', `₹${pnl.grossSales.toLocaleString('en-IN')}`],
      ['Less: Sales Returns', 'Deduction', `-₹${pnl.salesReturns.toLocaleString('en-IN')}`],
      ['Less: Invoice & Line Discounts', 'Deduction', `-₹${pnl.discounts.toLocaleString('en-IN')}`],
      ['Net Sales Revenue', 'Subtotal', `₹${pnl.netSales.toLocaleString('en-IN')}`],
      ['Less: Cost of Goods Sold (COGS)', 'Cost', `-₹${pnl.costOfGoodsSold.toLocaleString('en-IN')}`],
      [`Gross Profit (${pnl.grossMarginPct}% Margin)`, 'Subtotal', `₹${pnl.grossProfit.toLocaleString('en-IN')}`],
      ['Less: Operating Expenses', 'Expense', `-₹${pnl.operatingExpenses.toLocaleString('en-IN')}`],
      [`Net Profit (${pnl.netMarginPct}% Net Margin)`, 'Bottom Line', `₹${pnl.netProfit.toLocaleString('en-IN')}`],
    ];
    downloadStructuredReportPdf({
      title: 'Profit & Loss Statement',
      subtitle: pnl.isEstimated
        ? `Estimated P&L (${pnl.missingCostItemCount} sold item line(s) missing cost price)`
        : 'Verified P&L Statement from recorded sales, returns, COGS & expenses',
      business: snapshot.business,
      summaryCards: [
        { label: 'Net Sales', value: `₹${pnl.netSales.toLocaleString('en-IN')}` },
        { label: 'Gross Profit', value: `₹${pnl.grossProfit.toLocaleString('en-IN')}` },
        { label: 'Expenses', value: `₹${pnl.operatingExpenses.toLocaleString('en-IN')}` },
        { label: 'Net Profit', value: `₹${pnl.netProfit.toLocaleString('en-IN')}` },
      ],
      columns: [
        { label: 'Statement Line', widthFraction: 3.0 },
        { label: 'Category', widthFraction: 1.2 },
        { label: 'Amount (INR)', align: 'right', widthFraction: 1.4 },
      ],
      rows,
      filename: `ProfitAndLoss_${new Date().toISOString().slice(0, 10)}.pdf`,
    });
  };

  if (mode === 'ledger') {
    return (
      <div className="space-y-6">
        {printError && (
          <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">
            {printError}
          </div>
        )}
        <div id="vv-ledger-print" className="vv-surface-3d vv-print-white rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-4">
            <div className="flex items-center gap-2">
              <BookOpen className="w-5 h-5 text-orange-600" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.ledger}</h2>
                <p className="text-xs text-stone-500">
                  {snapshot.business.name} · Unified ledger combining sales, operating expenses, udhaar credit, payments, and returns.
                </p>
              </div>
            </div>
            <div className="no-print flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setPrintError(null);
                  const res = printTargetOnly('vv-ledger-print');
                  if (!res.ok) setPrintError(res.error || 'Unable to print ledger.');
                }}
                disabled={filteredLedger.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70 disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5 text-orange-600" />
                <span>Print Ledger</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadLedgerPdf}
                disabled={filteredLedger.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-orange-700" />
                <span>Save PDF</span>
              </button>
              <button
                type="button"
                onClick={handleExportLedgerCsv}
                disabled={filteredLedger.length === 0}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{t.common.exportCsv}</span>
              </button>
            </div>
          </div>

          {/* Filters */}
          <div className="no-print grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="lg:col-span-2 relative">
              <Search className="w-3.5 h-3.5 text-[#8A6743] absolute left-3 top-3" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder={`${t.common.search} invoice, party, item, note...`}
                aria-label="Search ledger entries"
                className="w-full pl-8 pr-8 py-2 min-h-[38px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  aria-label="Clear ledger search"
                  className="absolute right-2 top-2 p-1 text-[#8A6743] hover:text-[#291D14] rounded-md"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as 'ALL' | UnifiedLedgerRow['kind'])}
              className="px-3 py-2 min-h-[38px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
            >
              <option value="ALL">All Types ({ledgerRows.length})</option>
              <option value="Sale">Sales Only</option>
              <option value="Expense">Expenses Only</option>
              <option value="Payment">Payments Only</option>
              <option value="Credit">Udhaar Credit Only</option>
              <option value="Return">Sales Returns Only</option>
            </select>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              aria-label="From Date"
              className="px-3 py-2 min-h-[38px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
            />
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              aria-label="To Date"
              className="px-3 py-2 min-h-[38px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
            />
          </div>

          {/* Active Filter Summary visible on Print */}
          <div className="hidden print:flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-700 bg-stone-50 border border-stone-200 rounded-lg px-3 py-2">
            <span>
              Filter: <strong>{typeFilter === 'ALL' ? 'All Types' : typeFilter}</strong>
              {(fromDate || toDate) && (
                <span>
                  {' '}
                  · Period: <strong>{fromDate || 'Start'}</strong> to <strong>{toDate || 'Today'}</strong>
                </span>
              )}
              {searchTerm.trim() && (
                <span>
                  {' '}
                  · Search: <strong>&ldquo;{searchTerm.trim()}&rdquo;</strong>
                </span>
              )}
            </span>
            <span>
              Entries: <strong>{filteredLedger.length}</strong> · Printed: {new Date().toLocaleDateString('en-IN')}
            </span>
          </div>

          {exportNotice && (
            <div className="no-print px-3.5 py-2 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 font-medium flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{exportNotice}</span>
            </div>
          )}

          {filteredLedger.length === 0 ? (
            <div className="py-12 text-center space-y-3 border border-dashed border-amber-300 rounded-2xl vv-surface-butter">
              <p className="text-sm text-[#5C4328]">
                {ledgerRows.length > 0 ? 'No ledger entries match the active filters.' : t.empty.noSales}
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                {ledgerRows.length > 0 && (searchTerm || typeFilter !== 'ALL' || fromDate || toDate) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchTerm('');
                      setTypeFilter('ALL');
                      setFromDate('');
                      setToDate('');
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300 text-[#9A3412] rounded-xl hover:bg-amber-50"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Reset Filters</span>
                  </button>
                )}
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
                  className="px-4 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#4A2511] rounded-xl hover:bg-amber-100/70"
                >
                  Add Expense
                </button>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2.5 pr-3 font-semibold">Date</th>
                    <th className="py-2.5 pr-3 font-semibold">Type</th>
                    <th className="py-2.5 pr-3 font-semibold">Ref</th>
                    <th className="py-2.5 pr-3 font-semibold">Party / Title</th>
                    <th className="py-2.5 pr-3 font-semibold">Mode</th>
                    <th className="py-2.5 pr-3 font-semibold">Details</th>
                    <th className="py-2.5 text-right font-semibold">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {filteredLedger.map((r) => (
                    <tr key={r.id} className="hover:bg-amber-50/35">
                      <td className="py-2.5 pr-3 tabular-nums text-stone-600 whitespace-nowrap">{r.date}</td>
                      <td className="py-2.5 pr-3 font-semibold text-orange-700">{r.kind}</td>
                      <td className="py-2.5 pr-3 font-mono text-stone-800">{r.reference}</td>
                      <td className="py-2.5 pr-3 font-medium text-stone-900">{r.party}</td>
                      <td className="py-2.5 pr-3 text-stone-600">{r.mode}</td>
                      <td className="py-2.5 pr-3 text-stone-500 max-w-xs truncate vv-print-expand">{r.note}</td>
                      <td
                        className={`py-2.5 text-right font-mono font-bold tabular-nums whitespace-nowrap ${
                          r.direction === 'Out' ? 'text-red-700' : 'text-stone-900'
                        }`}
                      >
                        {r.direction === 'Out' ? '-' : ''}₹{r.amount.toLocaleString('en-IN')}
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

  if (mode === 'pnl') {
    const { pnl } = snapshot;
    const hasActivity = snapshot.sales.some((s) => s.status !== 'cancelled') || snapshot.expenses.some((e) => e.status === 'active');

    return (
      <div className="space-y-6">
        {printError && (
          <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">
            {printError}
          </div>
        )}
        <div id="vv-pnl-print" className="vv-surface-3d vv-print-white rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-4">
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-orange-600" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.pnl}</h2>
                <p className="text-xs text-stone-500">
                  {snapshot.business.name} · Verified statement separating Gross Sales, Sales Returns, Discounts, COGS &amp; Operating Expenses.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pnl.isEstimated && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-100 text-amber-950 rounded-xl text-xs font-semibold">
                  <AlertCircle className="w-3.5 h-3.5 text-orange-600" />
                  <span>Estimated ({pnl.missingCostItemCount} item line(s) missing purchase cost)</span>
                </span>
              )}
              {hasActivity && (
                <div className="no-print flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setPrintError(null);
                      const res = printTargetOnly('vv-pnl-print');
                      if (!res.ok) setPrintError(res.error || 'Unable to print Profit & Loss statement.');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70"
                  >
                    <Printer className="w-3.5 h-3.5 text-orange-600" />
                    <span>Print P&amp;L</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPnlPdf}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save PDF</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {!hasActivity ? (
            <div className="py-12 text-center space-y-3">
              <p className="text-sm text-stone-600">{t.empty.noReports}</p>
              <button
                type="button"
                onClick={() => onNavigate('sales')}
                className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                Record First Sale
              </button>
            </div>
          ) : (
            <div className="max-w-2xl space-y-2 text-sm">
              {[
                { label: 'Gross Sales', val: pnl.grossSales, bold: false, sign: '' },
                { label: 'Less: Sales Returns', val: pnl.salesReturns, bold: false, sign: '-' },
                { label: 'Less: Invoice & Line Discounts', val: pnl.discounts, bold: false, sign: '-' },
                { label: 'Net Sales Revenue', val: pnl.netSales, bold: true, sign: '' },
                { label: 'Less: Cost of Goods Sold (COGS)', val: pnl.costOfGoodsSold, bold: false, sign: '-' },
                { label: `Gross Profit (${pnl.grossMarginPct}% Margin)`, val: pnl.grossProfit, bold: true, sign: '' },
                { label: 'Less: Operating Expenses', val: pnl.operatingExpenses, bold: false, sign: '-' },
                { label: `Net Profit (${pnl.netMarginPct}% Net Margin)`, val: pnl.netProfit, bold: true, highlight: true, sign: '' },
              ].map((row) => (
                <div
                  key={row.label}
                  className={`flex items-center justify-between px-4 py-3 rounded-xl border ${
                    row.highlight
                      ? 'vv-golden-banner text-[#291D14] border-amber-400/90 font-bold'
                      : row.bold
                        ? 'vv-surface-butter border-amber-300/70 font-semibold text-[#291D14]'
                        : 'bg-[#FFFDF5] border-amber-200/80 text-[#4A321F]'
                  }`}
                >
                  <span>{row.label}</span>
                  <span className="font-mono tabular-nums font-bold">
                    {row.sign}₹{row.val.toLocaleString('en-IN')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // FINANCIAL REPORTS MODE
  const activeSales = useMemo(
    () => snapshot.sales.filter((s) => s.status !== 'cancelled'),
    [snapshot.sales]
  );
  const activeExpenses = useMemo(
    () => snapshot.expenses.filter((e) => e.status === 'active'),
    [snapshot.expenses]
  );

  const paymentSplit = useMemo(
    () =>
      activeSales.reduce<Record<string, number>>((acc, s) => {
        acc[s.paymentMode] = (acc[s.paymentMode] || 0) + s.netAmount;
        return acc;
      }, {}),
    [activeSales]
  );

  const productPerf = useMemo(() => {
    const productPerfMap = new Map<string, { name: string; qty: number; revenue: number; estCost: number }>();
    for (const s of activeSales) {
      for (const it of s.items) {
        const netQty = Math.max(0, it.quantity - it.returnedQuantity);
        const cur = productPerfMap.get(it.productName) || { name: it.productName, qty: 0, revenue: 0, estCost: 0 };
        cur.qty += netQty;
        cur.revenue += it.lineTotal;
        cur.estCost += netQty * (it.costPriceSnapshot || 0);
        productPerfMap.set(it.productName, cur);
      }
    }
    return Array.from(productPerfMap.values()).sort((a, b) => b.revenue - a.revenue);
  }, [activeSales]);

  const customersWithDue = useMemo(
    () =>
      snapshot.customers
        .filter((c) => c.outstandingBalance > 0)
        .sort((a, b) => b.outstandingBalance - a.outstandingBalance),
    [snapshot.customers]
  );

  const handleDownloadFinancialReportsPdf = () => {
    const paymentSummary = Object.entries(paymentSplit)
      .map(([k, v]) => `${k}: ₹${v.toLocaleString('en-IN')}`)
      .join(' · ');
    downloadStructuredReportPdf({
      title: 'Financial Performance Report',
      subtitle: paymentSummary ? `Payment Mix — ${paymentSummary}` : `${snapshot.business.name} · Product & Credit Analytics`,
      business: snapshot.business,
      summaryCards: [
        { label: 'Net Sales', value: `₹${snapshot.pnl.netSales.toLocaleString('en-IN')}` },
        { label: 'Operating Expenses', value: `₹${snapshot.pnl.operatingExpenses.toLocaleString('en-IN')}` },
        { label: 'Net Profit', value: `₹${snapshot.pnl.netProfit.toLocaleString('en-IN')}` },
        { label: 'Pending Udhaar', value: `₹${snapshot.pendingUdhaarTotal.toLocaleString('en-IN')}` },
      ],
      columns: [
        { label: 'Product Item', widthFraction: 2.4 },
        { label: 'Net Qty Sold', align: 'right', widthFraction: 1.0 },
        { label: 'Revenue', align: 'right', widthFraction: 1.3 },
        { label: 'Gross Margin', align: 'right', widthFraction: 1.3 },
      ],
      rows:
        productPerf.length > 0
          ? productPerf.map((p) => [
              p.name,
              String(p.qty),
              `₹${p.revenue.toLocaleString('en-IN')}`,
              p.estCost > 0 ? `₹${(p.revenue - p.estCost).toLocaleString('en-IN')}` : 'Cost missing',
            ])
          : [['No product sales recorded', '0', '₹0', '—']],
      filename: `FinancialReport_${new Date().toISOString().slice(0, 10)}.pdf`,
      footerNote:
        customersWithDue.length > 0
          ? `Top Udhaar Due: ${customersWithDue
              .slice(0, 3)
              .map((c) => `${c.name} (₹${c.outstandingBalance.toLocaleString('en-IN')})`)
              .join(', ')}`
          : undefined,
    });
  };

  return (
    <div id="vv-reports-print" className="space-y-6 vv-print-white">
      {printError && (
        <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">
          {printError}
        </div>
      )}
      <div className="vv-surface-3d rounded-2xl p-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-orange-600" />
          <div>
            <h2 className="text-lg font-bold text-stone-900">{t.nav.reports}</h2>
            <p className="text-xs text-stone-500">
              {snapshot.business.name} · Product-wise revenue breakdown, payment mode mix, and customer credit aging from real database records.
            </p>
          </div>
        </div>
        <div className="no-print flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setPrintError(null);
              const res = printTargetOnly('vv-reports-print');
              if (!res.ok) setPrintError(res.error || 'Unable to print financial report.');
            }}
            disabled={activeSales.length === 0 && activeExpenses.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70 disabled:opacity-50"
          >
            <Printer className="w-3.5 h-3.5 text-orange-600" />
            <span>Print Report</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadFinancialReportsPdf}
            disabled={activeSales.length === 0 && activeExpenses.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-orange-700" />
            <span>Save PDF</span>
          </button>
          <button
            type="button"
            onClick={handleExportLedgerCsv}
            disabled={ledgerRows.length === 0}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t.common.exportCsv}</span>
          </button>
        </div>
      </div>

      {activeSales.length === 0 && activeExpenses.length === 0 ? (
        <div className="vv-surface-3d rounded-2xl p-12 text-center space-y-3">
          <p className="text-sm text-stone-600">{t.empty.noReports}</p>
          <button
            type="button"
            onClick={() => onNavigate('sales')}
            className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
          >
            Record First Transaction
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 vv-surface-3d rounded-2xl p-6 space-y-4">
            <h3 className="text-base font-bold text-stone-900">Product-Wise Sales &amp; Margin</h3>
            {productPerf.length === 0 ? (
              <p className="text-xs text-stone-500">{t.empty.noSales}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-amber-200/70 text-stone-500">
                      <th className="py-2 pr-3 font-semibold">Item</th>
                      <th className="py-2 pr-3 text-right font-semibold">Net Qty</th>
                      <th className="py-2 pr-3 text-right font-semibold">Revenue</th>
                      <th className="py-2 text-right font-semibold">Gross Margin</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {productPerf.map((p) => (
                      <tr key={p.name}>
                        <td className="py-2.5 pr-3 font-medium text-stone-900">{p.name}</td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums">{p.qty}</td>
                        <td className="py-2.5 pr-3 text-right font-mono font-semibold tabular-nums">
                          ₹{p.revenue.toLocaleString('en-IN')}
                        </td>
                        <td className="py-2.5 text-right font-mono tabular-nums text-orange-700">
                          {p.estCost > 0
                            ? `₹${(p.revenue - p.estCost).toLocaleString('en-IN')}`
                            : 'Cost missing'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="lg:col-span-5 space-y-6">
            <div className="vv-surface-3d rounded-2xl p-6 space-y-3">
              <h3 className="text-base font-bold text-stone-900">Sales by Payment Mode</h3>
              <div className="space-y-2 text-xs">
                {Object.entries(paymentSplit).map(([modeKey, val]) => (
                  <div key={modeKey} className="flex items-center justify-between p-3 bg-amber-50/70 rounded-xl">
                    <span className="font-semibold text-stone-800">{modeKey}</span>
                    <span className="font-mono font-bold text-stone-900 tabular-nums">
                      ₹{val.toLocaleString('en-IN')}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="vv-surface-3d rounded-2xl p-6 space-y-3">
              <h3 className="text-base font-bold text-stone-900">
                Pending Customer Udhaar ({customersWithDue.length})
              </h3>
              {customersWithDue.length === 0 ? (
                <p className="text-xs text-stone-500">{t.empty.noCredit}</p>
              ) : (
                <div className="space-y-2 text-xs">
                  {customersWithDue.map((c) => (
                    <div key={c.id} className="flex items-center justify-between p-2.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl">
                      <div>
                        <div className="font-semibold text-[#291D14]">{c.name}</div>
                        <div className="text-[#6E4E37]">{c.phone || 'No phone'}</div>
                      </div>
                      <span className="font-mono font-bold text-orange-700 tabular-nums">
                        ₹{c.outstandingBalance.toLocaleString('en-IN')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
