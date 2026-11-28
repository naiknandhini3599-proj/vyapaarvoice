import React, { useState } from 'react';
import { Loader2, Minus, Package, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { BusinessWorkspaceSnapshot, ProductRecord } from '../../../shared/types.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';

interface InventoryReturnsViewProps {
  mode: 'inventory' | 'returns';
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

export const InventoryReturnsView: React.FC<InventoryReturnsViewProps> = ({
  mode,
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterLowOnly, setFilterLowOnly] = useState(false);

  // Inventory form
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [prodName, setProdName] = useState('');
  const [prodCategory, setProdCategory] = useState('Grains & Staples');
  const [prodUnit, setProdUnit] = useState('kg');
  const [prodCost, setProdCost] = useState('');
  const [prodSell, setProdSell] = useState('');
  const [prodStock, setProdStock] = useState('');
  const [prodMin, setProdMin] = useState('5');
  const [prodDesc, setProdDesc] = useState('');
  const [prodImageUrl, setProdImageUrl] = useState('');
  const [prodShowInStorefront, setProdShowInStorefront] = useState(true);

  // Sales Return form
  const returnableSales = snapshot.sales.filter(
    (s) => s.status !== 'cancelled' && s.items.some((it) => it.quantity - it.returnedQuantity > 0.0001)
  );
  const [retSaleId, setRetSaleId] = useState(returnableSales[0]?.id || '');
  const selectedSale = returnableSales.find((s) => s.id === retSaleId) || returnableSales[0];
  const [retItemId, setRetItemId] = useState('');
  const selectedItem =
    selectedSale?.items.find((i) => i.id === retItemId && i.quantity - i.returnedQuantity > 0.0001) ||
    selectedSale?.items.find((i) => i.quantity - i.returnedQuantity > 0.0001) ||
    selectedSale?.items[0];
  const [retQty, setRetQty] = useState('1');
  const [retRefundMode, setRetRefundMode] = useState<'Cash' | 'UPI' | 'CreditAdjustment'>('Cash');
  const [retReason, setRetReason] = useState('');

  const handleStartEditProduct = (p: ProductRecord) => {
    setEditingProdId(p.id);
    setProdName(p.name);
    setProdCategory(p.category);
    setProdUnit(p.unit);
    setProdCost(String(p.purchasePrice));
    setProdSell(String(p.sellingPrice));
    setProdStock(String(p.availableStock));
    setProdMin(String(p.minStockLevel));
    setProdDesc(p.description || '');
    setProdImageUrl(p.imageUrl || '');
    setProdShowInStorefront(p.showInStorefront !== false);
    setError(null);
  };

  const handleCancelEditProduct = () => {
    setEditingProdId(null);
    setProdName('');
    setProdCost('');
    setProdSell('');
    setProdStock('');
    setProdMin('5');
    setProdDesc('');
    setProdImageUrl('');
    setProdShowInStorefront(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!prodName.trim() || prodStock === '') return;
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>('/api/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          id: editingProdId || undefined,
          name: prodName.trim(),
          category: prodCategory,
          unit: prodUnit,
          purchasePrice: Number(prodCost) || 0,
          sellingPrice: Number(prodSell) || 0,
          availableStock: Number(prodStock),
          minStockLevel: Number(prodMin) || 5,
          description: prodDesc.trim() || undefined,
          imageUrl: prodImageUrl.trim() || undefined,
          showInStorefront: prodShowInStorefront,
          mode: 'set',
        }),
      });
      if (!json.snapshot) throw new Error(json.error || 'Failed to save product.');
      onSnapshotUpdate(json.snapshot);
      handleCancelEditProduct();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save product.');
    } finally {
      setBusy(false);
    }
  };

  const handleAdjustStock = async (id: string, delta: number) => {
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/products/${id}/adjust`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({ delta }),
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Failed to adjust stock.');
      onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Stock adjustment failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProduct = async (id: string) => {
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/products/${id}`,
        {
          method: 'DELETE',
          headers: { ...apiHeaders },
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Delete failed.');
      onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete product.');
    } finally {
      setBusy(false);
    }
  };

  const handleRecordReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!selectedSale || !selectedItem) {
      setError('Select a completed invoice and line item to process a return.');
      return;
    }
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/sales/${selectedSale.id}/return`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            saleItemId: selectedItem.id,
            returnedQuantity: Number(retQty),
            refundMode: retRefundMode,
            reason: retReason.trim(),
          }),
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Return failed.');
      onSnapshotUpdate(json.snapshot);
      setRetReason('');
      setRetQty('1');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record sales return.');
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'inventory') {
    const visibleProducts = filterLowOnly
      ? snapshot.products.filter((p) => p.availableStock <= p.minStockLevel)
      : snapshot.products;

    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}

        <form onSubmit={handleSaveProduct} className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-amber-200/60 pb-3">
            <div className="flex items-center gap-2">
              <Package className="w-5 h-5 text-orange-600" />
              <h2 className="text-lg font-bold text-stone-900">
                {editingProdId ? 'Edit Inventory Product' : 'Add / Update Inventory Product'}
              </h2>
            </div>
            {editingProdId && (
              <button
                type="button"
                onClick={handleCancelEditProduct}
                className="inline-flex items-center gap-1 text-xs font-semibold text-stone-600 hover:text-stone-900"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel Edit</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3">
            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-700 mb-1">Product Name</label>
              <input
                type="text"
                required
                value={prodName}
                onChange={(e) => setProdName(e.target.value)}
                placeholder="Basmati Rice"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Category</label>
              <input
                type="text"
                value={prodCategory}
                onChange={(e) => setProdCategory(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Unit</label>
              <select
                value={prodUnit}
                onChange={(e) => setProdUnit(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="kg">kg</option>
                <option value="ltr">ltr</option>
                <option value="pkt">pkt</option>
                <option value="pcs">pcs</option>
                <option value="box">box</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Buy Cost (₹)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={prodCost}
                onChange={(e) => setProdCost(e.target.value)}
                placeholder="65"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Sell Price (₹)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={prodSell}
                onChange={(e) => setProdSell(e.target.value)}
                placeholder="85"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Stock / Min</label>
              <div className="flex gap-1.5">
                <input
                  type="number"
                  required
                  min="0"
                  step="0.01"
                  value={prodStock}
                  onChange={(e) => setProdStock(e.target.value)}
                  placeholder="Qty"
                  className="w-1/2 px-2 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={prodMin}
                  onChange={(e) => setProdMin(e.target.value)}
                  placeholder="Min"
                  className="w-1/2 px-2 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 pt-1">
            <div className="lg:col-span-3">
              <label className="block text-xs font-medium text-stone-700 mb-1">Storefront Description (Optional)</label>
              <input
                type="text"
                value={prodDesc}
                onChange={(e) => setProdDesc(e.target.value)}
                placeholder="e.g., Aged 1kg pack · Extra long grain"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-700 mb-1">Product Image URL (Optional)</label>
              <input
                type="url"
                value={prodImageUrl}
                onChange={(e) => setProdImageUrl(e.target.value)}
                placeholder="https://..."
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div className="flex items-end pb-1">
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-stone-800 cursor-pointer min-h-[38px]">
                <input
                  type="checkbox"
                  checked={prodShowInStorefront}
                  onChange={(e) => setProdShowInStorefront(e.target.checked)}
                />
                <span>Show on Storefront</span>
              </label>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{editingProdId ? 'Update Product' : 'Save Product'}</span>
            </button>
          </div>
        </form>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-bold text-stone-900">
              Products ({visibleProducts.length})
            </h3>
            <div className="inline-flex p-1 bg-amber-100/70 rounded-xl text-xs">
              <button
                type="button"
                onClick={() => setFilterLowOnly(false)}
                className={`px-3 py-1 rounded-lg font-medium ${!filterLowOnly ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs' : 'text-[#5C4328]'}`}
              >
                All ({snapshot.products.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterLowOnly(true)}
                className={`px-3 py-1 rounded-lg font-medium ${filterLowOnly ? 'bg-orange-600 text-white' : 'text-stone-600'}`}
              >
                Low Stock ({snapshot.lowStockProducts.length})
              </button>
            </div>
          </div>

          {visibleProducts.length === 0 ? (
            <p className="text-sm text-stone-500 py-6 text-center">{t.empty.noProducts}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2 pr-3 font-semibold">Product</th>
                    <th className="py-2 pr-3 font-semibold">Category</th>
                    <th className="py-2 pr-3 text-right font-semibold">Buy</th>
                    <th className="py-2 pr-3 text-right font-semibold">Sell</th>
                    <th className="py-2 pr-3 text-right font-semibold">Available Stock</th>
                    <th className="py-2 text-right font-semibold">Adjust</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {visibleProducts.map((p) => {
                    const isLow = p.availableStock <= p.minStockLevel;
                    return (
                      <tr key={p.id}>
                        <td className="py-2.5 pr-3 font-semibold text-stone-900">
                          <div>
                            {p.name}
                            {isLow && <span className="ml-2 text-orange-700 font-medium">(Low Stock)</span>}
                          </div>
                          <div className="text-[11px] font-normal text-stone-500">
                            {p.showInStorefront === false ? 'Hidden from Storefront' : 'Visible on Storefront'}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 text-stone-600">{p.category}</td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums">₹{p.purchasePrice}</td>
                        <td className="py-2.5 pr-3 text-right font-mono font-semibold tabular-nums">₹{p.sellingPrice}</td>
                        <td className="py-2.5 pr-3 text-right font-mono font-bold tabular-nums">
                          {p.availableStock} {p.unit}
                        </td>
                        <td className="py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleAdjustStock(p.id, -1)}
                              className="p-1 bg-stone-100 hover:bg-stone-200 rounded-md"
                              title="Decrease 1"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleAdjustStock(p.id, 1)}
                              className="p-1 bg-amber-100 hover:bg-amber-200 rounded-md"
                              title="Increase 1"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartEditProduct(p)}
                              className="p-1 text-stone-700 hover:bg-amber-100 rounded-md"
                              title="Edit Product"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteProduct(p.id)}
                              className="p-1 text-red-600 hover:bg-red-50 rounded-md ml-1"
                              title="Delete"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Stock Movements History */}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-3">
          <h3 className="text-base font-bold text-stone-900">Recent Stock Movements ({snapshot.stockMovements.length})</h3>
          {snapshot.stockMovements.length === 0 ? (
            <p className="text-xs text-stone-500">No stock movements recorded yet.</p>
          ) : (
            <div className="overflow-x-auto max-h-64">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2 pr-3 font-semibold">Product</th>
                    <th className="py-2 pr-3 font-semibold">Movement</th>
                    <th className="py-2 pr-3 text-right font-semibold">Delta</th>
                    <th className="py-2 pr-3 text-right font-semibold">Balance After</th>
                    <th className="py-2 font-semibold">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {snapshot.stockMovements.slice(0, 20).map((m) => (
                    <tr key={m.id}>
                      <td className="py-2 pr-3 font-medium text-stone-900">{m.productName}</td>
                      <td className="py-2 pr-3 text-orange-700 font-medium">{m.movementType}</td>
                      <td className="py-2 pr-3 text-right font-mono tabular-nums">
                        {m.quantityDelta > 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono font-bold tabular-nums">{m.balanceAfter}</td>
                      <td className="py-2 text-stone-500">{m.note}</td>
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

  // SALES RETURNS MODE
  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
      )}

      <form onSubmit={handleRecordReturn} className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
          <RotateCcw className="w-5 h-5 text-orange-600" />
          <div>
            <h2 className="text-lg font-bold text-stone-900">Process Sales Return &amp; Refund</h2>
            <p className="text-xs text-stone-500">
              Validates maximum eligible return quantity, restores available stock, and updates P&amp;L &amp; customer credit.
            </p>
          </div>
        </div>

        {returnableSales.length === 0 ? (
          <p className="text-sm text-stone-500 py-4">{t.empty.noSales}</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Invoice</label>
              <select
                value={selectedSale?.id || ''}
                onChange={(e) => {
                  setRetSaleId(e.target.value);
                  setRetItemId('');
                }}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                {returnableSales.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.invoiceNumber} · ₹{s.netAmount} ({s.customerName || 'Walk-in'})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Line Item</label>
              <select
                value={selectedItem?.id || ''}
                onChange={(e) => setRetItemId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                {selectedSale?.items.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.productName} (Eligible: {Math.max(0, it.quantity - it.returnedQuantity)} {it.unit})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Return Quantity</label>
              <input
                type="number"
                required
                min="0.01"
                step="0.01"
                max={selectedItem ? Math.max(0.01, selectedItem.quantity - selectedItem.returnedQuantity) : undefined}
                value={retQty}
                onChange={(e) => setRetQty(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Refund Mode</label>
              <select
                value={retRefundMode}
                onChange={(e) => setRetRefundMode(e.target.value as 'Cash' | 'UPI' | 'CreditAdjustment')}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="Cash">Cash Refund</option>
                <option value="UPI">UPI Refund</option>
                <option value="CreditAdjustment">Adjust Customer Udhaar</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Reason</label>
              <input
                type="text"
                value={retReason}
                onChange={(e) => setRetReason(e.target.value)}
                placeholder="Damaged / Customer exchange"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
          </div>
        )}

        {returnableSales.length > 0 && (
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Confirm Sales Return</span>
            </button>
          </div>
        )}
      </form>

      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <h3 className="text-base font-bold text-stone-900">Recorded Returns ({snapshot.salesReturns.length})</h3>
        {snapshot.salesReturns.length === 0 ? (
          <p className="text-sm text-stone-500 py-6 text-center">No sales returns recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-amber-200/70 text-stone-500">
                  <th className="py-2 pr-3 font-semibold">Date</th>
                  <th className="py-2 pr-3 font-semibold">Invoice</th>
                  <th className="py-2 pr-3 font-semibold">Item</th>
                  <th className="py-2 pr-3 text-right font-semibold">Qty Returned</th>
                  <th className="py-2 pr-3 font-semibold">Refund Mode</th>
                  <th className="py-2 text-right font-semibold">Refund Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {snapshot.salesReturns.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 pr-3 tabular-nums text-stone-600">{r.returnDate}</td>
                    <td className="py-2.5 pr-3 font-mono font-semibold text-stone-900">{r.invoiceNumber || r.saleId}</td>
                    <td className="py-2.5 pr-3 text-stone-800">{r.productName || 'Item'}</td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums">{r.returnedQuantity}</td>
                    <td className="py-2.5 pr-3 text-orange-700 font-medium">{r.refundMode}</td>
                    <td className="py-2.5 text-right font-mono font-bold tabular-nums">
                      ₹{r.returnAmount.toLocaleString('en-IN')}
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
