import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, CreditCard, Download, Loader2, MessageCircle, Pencil, Plus, Printer, Search, UserCheck, Users, X } from 'lucide-react';
import type { BusinessWorkspaceSnapshot, CustomerRecord, LanguageCode } from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiMutationWithOfflineQueue } from '../../lib/offlineSync.ts';
import { downloadCustomerLedgerPdf, printTargetOnly } from '../../utils/pdfPrint.ts';

interface CustomersUdhaarViewProps {
  mode: 'customers' | 'udhaar';
  snapshot: BusinessWorkspaceSnapshot;
  language: LanguageCode;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

export const CustomersUdhaarView: React.FC<CustomersUdhaarViewProps> = ({
  mode,
  snapshot,
  language,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(
    snapshot.customers[0]?.id || null
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [copiedReminderId, setCopiedReminderId] = useState<string | null>(null);
  const submitLockRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Add/Edit Customer form
  const [editingCustId, setEditingCustId] = useState<string | null>(null);
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custNotes, setCustNotes] = useState('');

  // Udhaar / Payment form
  const [txAction, setTxAction] = useState<'credit' | 'payment'>('credit');
  const [txCustomerName, setTxCustomerName] = useState('');
  const [txCustomerId, setTxCustomerId] = useState('');
  const [txAmount, setTxAmount] = useState('');
  const [txMode, setTxMode] = useState<'Cash' | 'UPI' | 'Bank'>('Cash');
  const [txNote, setTxNote] = useState('');

  const filteredCustomers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return snapshot.customers;
    return snapshot.customers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        c.address.toLowerCase().includes(q)
    );
  }, [snapshot.customers, searchQuery]);

  const selectedCustomer: CustomerRecord | undefined = useMemo(
    () => snapshot.customers.find((c) => c.id === selectedCustomerId) || filteredCustomers[0],
    [snapshot.customers, selectedCustomerId, filteredCustomers]
  );

  const handleStartEditCustomer = (cust: CustomerRecord) => {
    setEditingCustId(cust.id);
    setCustName(cust.name);
    setCustPhone(cust.phone || '');
    setCustAddress(cust.address || '');
    setCustNotes(cust.notes || '');
    setError(null);
  };

  const handleCancelEditCustomer = () => {
    setEditingCustId(null);
    setCustName('');
    setCustPhone('');
    setCustAddress('');
    setCustNotes('');
  };

  const handleAddCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submitLockRef.current) return;
    setError(null);
    setStatusMsg(null);
    if (!custName.trim()) return;
    submitLockRef.current = true;
    setBusy(true);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'POST',
        url: '/api/customers',
        body: {
          id: editingCustId || undefined,
          name: custName.trim(),
          phone: custPhone.trim(),
          address: custAddress.trim(),
          notes: custNotes.trim(),
        },
        label: `${editingCustId ? 'Update' : 'Add'} customer: ${custName.trim()}`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to save customer.');
      }
      if (queuedOffline) {
        setStatusMsg('Saved offline — customer update queued and will sync when connected.');
      } else {
        setStatusMsg(editingCustId ? 'Customer profile updated.' : 'Customer added to directory.');
      }
      handleCancelEditCustomer();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save customer.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleRecordUdhaarOrPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submitLockRef.current) return;
    setError(null);
    setStatusMsg(null);
    const chosenCust = snapshot.customers.find((c) => c.id === txCustomerId);
    const finalName = chosenCust?.name || txCustomerName.trim();
    if (!finalName || Number(txAmount) <= 0) {
      setError('Customer name and positive Rupee amount are required.');
      return;
    }

    submitLockRef.current = true;
    setBusy(true);
    try {
      const endpoint = txAction === 'credit' ? '/api/credit' : '/api/payments';
      const body =
        txAction === 'credit'
          ? {
              customerId: chosenCust?.id,
              customerName: finalName,
              entryType: 'credit_given',
              amount: Number(txAmount),
              note: txNote.trim() || 'Customer Udhaar sale',
              createSale: true,
            }
          : {
              customerId: chosenCust?.id,
              customerName: finalName,
              amount: Number(txAmount),
              paymentMode: txMode,
              note: txNote.trim() || 'Udhaar repayment received',
            };

      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'POST',
        url: endpoint,
        body,
        label: `${txAction === 'credit' ? 'Udhaar given' : 'Payment received'}: ${finalName} (₹${Number(txAmount)})`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to record entry.');
      }
      if (queuedOffline) {
        setStatusMsg('Saved offline — ledger entry queued and will sync when connected.');
      } else {
        setStatusMsg(
          txAction === 'credit'
            ? `Udhaar credit recorded for ${finalName} and balance updated.`
            : `Payment received from ${finalName} and ledger updated.`
        );
      }
      setTxAmount('');
      setTxNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save entry.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const buildReminderText = (cust: CustomerRecord) => {
    const amt = `₹${cust.outstandingBalance.toLocaleString('en-IN')}`;
    const shop = snapshot.business.name;
    if (language === 'hi') {
      return `नमस्ते ${cust.name} जी, ${shop} की ओर से आपका ${amt} उधार बकाया है। कृपया सुविधा अनुसार भुगतान करें। धन्यवाद!`;
    }
    if (language === 'mr') {
      return `नमस्कार ${cust.name}, ${shop} कडून तुमचे ${amt} उधार बाकी आहे. कृपया सोयीनुसार पेमेंट करावे. धन्यवाद!`;
    }
    if (language === 'gu') {
      return `નમસ્તે ${cust.name}, ${shop} તરફથી તમારા ${amt} બાકી છે. કૃપા કરીને ચુકવણી કરવા વિનંતી. આભાર!`;
    }
    if (language === 'kn') {
      return `ನಮಸ್ಕಾರ ${cust.name}, ${shop} ನಲ್ಲಿ ನಿಮ್ಮ ${amt} ಬಾಕಿ ಇದೆ. ದಯವಿಟ್ಟು ಪಾವತಿಸಿ. ಧನ್ಯವಾದಗಳು!`;
    }
    if (language === 'te') {
      return `నమస్కారం ${cust.name}, ${shop} లో మీ ${amt} బకాయి ఉంది. దయచేసి చెల్లించండి. ధన్యవాదాలు!`;
    }
    if (language === 'ta') {
      return `வணக்கம் ${cust.name}, ${shop} கடையில் உங்கள் ${amt} பாக்கி உள்ளது. தயவுசெய்து செலுத்தவும். நன்றி!`;
    }
    return `Hello ${cust.name}, friendly reminder from ${shop} regarding your pending balance of ${amt}. Please settle at your convenience. Thank you!`;
  };

  const handleCopyReminder = async (cust: CustomerRecord) => {
    const msg = buildReminderText(cust);
    await navigator.clipboard.writeText(msg).catch(() => {});
    setCopiedReminderId(cust.id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopiedReminderId(null), 2000);
  };

  const selectedCustomerHistory = useMemo(() => {
    if (!selectedCustomer) return [];
    return [
      ...snapshot.creditTransactions
        .filter((ct) => ct.customerId === selectedCustomer.id)
        .map((ct) => ({
          id: ct.id,
          date: ct.transactionDate,
          kind: ct.entryType === 'credit_given' ? 'Credit Given' : 'Credit Adjustment',
          note: ct.note,
          amount: ct.amount,
          isCredit: ct.entryType === 'credit_given',
        })),
      ...snapshot.payments
        .filter((p) => p.customerId === selectedCustomer.id && p.paymentDirection === 'incoming')
        .map((p) => ({
          id: p.id,
          date: p.paymentDate,
          kind: `Payment (${p.paymentMode})`,
          note: p.note,
          amount: p.amount,
          isCredit: false,
        })),
    ].sort((a, b) => b.date.localeCompare(a.date));
  }, [selectedCustomer, snapshot.creditTransactions, snapshot.payments]);

  return (
    <div className="space-y-6">
      {error && (
        <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
      )}
      {statusMsg && (
        <div className="no-print p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
      )}

      {/* Top Forms: Customer Directory vs Udhaar/Payment */}
      {mode === 'customers' ? (
        <form onSubmit={handleAddCustomer} className="no-print vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-amber-200/60 pb-3">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-orange-600" />
              <h2 className="text-lg font-bold text-stone-900">
                {editingCustId ? 'Edit Customer Profile' : 'Add Customer Profile'}
              </h2>
            </div>
            {editingCustId && (
              <button
                type="button"
                onClick={handleCancelEditCustomer}
                className="inline-flex items-center gap-1 text-xs font-semibold text-stone-600 hover:text-stone-900"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel Edit</span>
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <input
              type="text"
              required
              value={custName}
              onChange={(e) => setCustName(e.target.value)}
              placeholder="Customer full name"
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            <input
              type="tel"
              value={custPhone}
              onChange={(e) => setCustPhone(e.target.value)}
              placeholder="Mobile number (10 digits)"
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            <input
              type="text"
              value={custAddress}
              onChange={(e) => setCustAddress(e.target.value)}
              placeholder="Area / Address"
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            <input
              type="text"
              value={custNotes}
              onChange={(e) => setCustNotes(e.target.value)}
              placeholder="Customer notes"
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 disabled:opacity-60"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{editingCustId ? 'Update Customer' : 'Add Customer'}</span>
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleRecordUdhaarOrPayment} className="no-print vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-3">
            <div className="flex items-center gap-2">
              <CreditCard className="w-5 h-5 text-orange-600" />
              <h2 className="text-lg font-bold text-stone-900">Record Udhaar Credit vs Payment</h2>
            </div>
            <div className="inline-flex p-1 bg-amber-100/70 rounded-xl">
              <button
                type="button"
                onClick={() => setTxAction('credit')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${
                  txAction === 'credit' ? 'bg-orange-600 text-white' : 'text-stone-700'
                }`}
              >
                Give Udhaar (Credit)
              </button>
              <button
                type="button"
                onClick={() => setTxAction('payment')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${
                  txAction === 'payment' ? 'bg-[#7C2D12] text-[#FFF8EB]' : 'text-[#4A321F]'
                }`}
              >
                Receive Payment
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Existing Customer</label>
              <select
                value={txCustomerId}
                onChange={(e) => setTxCustomerId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="">New / Enter Name</option>
                {snapshot.customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} (Due: ₹{c.outstandingBalance})
                  </option>
                ))}
              </select>
            </div>
            {!txCustomerId && (
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">Customer Name</label>
                <input
                  type="text"
                  required={!txCustomerId}
                  value={txCustomerName}
                  onChange={(e) => setTxCustomerName(e.target.value)}
                  placeholder="Ramesh Patil"
                  className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Amount (₹)</label>
              <input
                type="number"
                required
                min="1"
                step="0.01"
                value={txAmount}
                onChange={(e) => setTxAmount(e.target.value)}
                placeholder="500"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            {txAction === 'payment' && (
              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">Payment Mode</label>
                <select
                  value={txMode}
                  onChange={(e) => setTxMode(e.target.value as 'Cash' | 'UPI' | 'Bank')}
                  className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                >
                  <option value="Cash">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="Bank">Bank</option>
                </select>
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Note / Goods</label>
              <input
                type="text"
                value={txNote}
                onChange={(e) => setTxNote(e.target.value)}
                placeholder="Monthly ration / UPI settlement"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{txAction === 'credit' ? 'Save Credit Entry' : 'Record Payment'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Customer Directory + Ledger Detail Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 vv-surface-3d rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-stone-900">
              Customers ({snapshot.customers.length})
            </h3>
            <span className="text-xs font-mono font-semibold text-orange-700 tabular-nums">
              Due: ₹{snapshot.pendingUdhaarTotal.toLocaleString('en-IN')}
            </span>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`${t.common.search} customer name or phone...`}
              aria-label="Search customers"
              className="w-full pl-8 pr-8 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear customer search"
                className="absolute right-2 top-1.5 p-1 text-stone-500 hover:text-stone-900 rounded-md"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {filteredCustomers.length === 0 ? (
            <p className="text-xs text-stone-500 py-6 text-center">{t.empty.noCustomers}</p>
          ) : (
            <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
              {filteredCustomers.map((c) => {
                const active = selectedCustomer?.id === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedCustomerId(c.id)}
                    className={`w-full text-left p-3.5 rounded-xl border transition-all flex items-center justify-between gap-3 ${
                      active ? 'vv-surface-butter border-orange-400' : 'bg-[#FFFDF5] border-amber-200/80 hover:border-amber-400'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-stone-900 truncate">{c.name}</div>
                      <div className="text-xs text-stone-500 truncate">{c.phone || 'No phone saved'}</div>
                    </div>
                    <div className="text-right shrink-0">
                      <div
                        className={`text-sm font-mono font-bold tabular-nums ${
                          c.outstandingBalance > 0 ? 'text-orange-700' : 'text-stone-500'
                        }`}
                      >
                        ₹{c.outstandingBalance.toLocaleString('en-IN')}
                      </div>
                      <div className="text-[11px] text-stone-400">Balance</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          id="vv-customer-ledger-print"
          className="lg:col-span-7 vv-surface-3d vv-print-white rounded-2xl p-6 space-y-5"
        >
          {!selectedCustomer ? (
            <div className="py-16 text-center text-sm text-stone-500">{t.empty.noCredit}</div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-amber-200/60 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-lg font-bold text-stone-900">{selectedCustomer.name}</h3>
                    {mode === 'customers' && (
                      <button
                        type="button"
                        onClick={() => handleStartEditCustomer(selectedCustomer)}
                        className="no-print inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-amber-100 hover:bg-amber-200 text-amber-950 rounded-lg"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>Edit</span>
                      </button>
                    )}
                  </div>
                  <div className="text-xs text-stone-500 mt-0.5">
                    {selectedCustomer.phone || 'No phone'} · {selectedCustomer.address || 'No address'}
                  </div>
                  <div className="text-[11px] text-stone-400 mt-0.5">{snapshot.business.name} · Customer Ledger</div>
                </div>
                <div className="flex flex-col items-end gap-2">
                  <div className="text-right">
                    <div className="text-xs text-stone-500">Outstanding Credit</div>
                    <div className="text-2xl font-bold font-mono text-orange-700 tabular-nums">
                      ₹{selectedCustomer.outstandingBalance.toLocaleString('en-IN')}
                    </div>
                  </div>
                  <div className="no-print flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        const res = printTargetOnly('vv-customer-ledger-print');
                        if (!res.ok) setError(res.error || 'Unable to print customer ledger.');
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70"
                    >
                      <Printer className="w-3.5 h-3.5 text-orange-600" />
                      <span>Print Ledger</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadCustomerLedgerPdf(
                          snapshot.business,
                          selectedCustomer,
                          selectedCustomerHistory
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Save PDF</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="p-3 bg-amber-50/70 rounded-xl border border-amber-200/60">
                  <div className="text-stone-500">Total Credit Given</div>
                  <div className="text-base font-bold font-mono text-stone-900 mt-0.5 tabular-nums">
                    ₹{selectedCustomer.totalCredit.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-3 bg-amber-50/70 rounded-xl border border-amber-200/60">
                  <div className="text-stone-500">Total Paid</div>
                  <div className="text-base font-bold font-mono text-stone-900 mt-0.5 tabular-nums">
                    ₹{selectedCustomer.totalPaid.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-3 bg-amber-50/70 rounded-xl border border-amber-200/60">
                  <div className="text-stone-500">Valid Adjustments</div>
                  <div className="text-base font-bold font-mono text-stone-900 mt-0.5 tabular-nums">
                    ₹{selectedCustomer.totalAdjustments.toLocaleString('en-IN')}
                  </div>
                </div>
              </div>

              {selectedCustomer.outstandingBalance > 0 && (
                <div className="no-print p-4 bg-amber-50 border border-amber-200 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-stone-800">
                    <span className="flex items-center gap-1.5">
                      <MessageCircle className="w-4 h-4 text-orange-600" />
                      Payment Reminder Message ({language.toUpperCase()})
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyReminder(selectedCustomer)}
                      className="inline-flex items-center gap-1 text-orange-700 hover:underline"
                    >
                      {copiedReminderId === selectedCustomer.id ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy Message</span>
                        </>
                      )}
                    </button>
                  </div>
                  <p className="text-xs text-stone-700 leading-relaxed">{buildReminderText(selectedCustomer)}</p>
                </div>
              )}

              {/* Combined Credit + Payment History */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-stone-700 flex items-center gap-1.5">
                  <UserCheck className="w-4 h-4 text-orange-600" />
                  <span>Credit &amp; Payment History ({selectedCustomerHistory.length})</span>
                </h4>
                <div className="space-y-2 max-h-64 overflow-y-auto vv-print-expand">
                  {selectedCustomerHistory.length === 0 ? (
                    <p className="text-xs text-stone-500 py-4">No credit or payment history for this customer yet.</p>
                  ) : (
                    selectedCustomerHistory.map((row) => (
                      <div
                        key={row.id}
                        className="flex items-center justify-between text-xs p-3 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                      >
                        <div>
                          <div className="font-semibold text-stone-900">{row.kind}</div>
                          <div className="text-stone-500 mt-0.5">
                            {row.date} · {row.note || 'Ledger entry'}
                          </div>
                        </div>
                        <div
                          className={`font-mono font-bold tabular-nums ${
                            row.isCredit ? 'text-orange-700' : 'text-stone-900'
                          }`}
                        >
                          {row.isCredit ? '+' : '-'}₹{row.amount.toLocaleString('en-IN')}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
