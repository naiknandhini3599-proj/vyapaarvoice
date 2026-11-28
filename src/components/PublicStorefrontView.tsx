import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Loader2,
  MapPin,
  Minus,
  PackageSearch,
  Phone,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShoppingBag,
  ShoppingCart,
  Store,
  Trash2,
  Truck,
  User,
} from 'lucide-react';
import QRCode from 'qrcode';
import type { PublicStorefrontPayload, StorefrontOrderRecord } from '../../shared/types.ts';
import { apiFetchJson } from '../lib/api.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface PublicStorefrontViewProps {
  slug: string;
  onExitStorefront: () => void;
}

function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('/')) return true;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const PublicStorefrontView: React.FC<PublicStorefrontViewProps> = ({ slug, onExitStorefront }) => {
  const [data, setData] = useState<PublicStorefrontPayload | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');

  // Cart & Checkout states
  const [cart, setCart] = useState<Record<string, number>>({});
  const [showCheckout, setShowCheckout] = useState(false);
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [fulfillmentType, setFulfillmentType] = useState<'pickup' | 'delivery'>('pickup');
  const [orderNotes, setOrderNotes] = useState('');
  const [orderBusy, setOrderBusy] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [placedOrder, setPlacedOrder] = useState<StorefrontOrderRecord | null>(null);

  // Order Tracker states
  const [showTracker, setShowTracker] = useState(false);
  const [trackCode, setTrackCode] = useState('');
  const [trackPhone, setTrackPhone] = useState('');
  const [trackBusy, setTrackBusy] = useState(false);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [trackedOrder, setTrackedOrder] = useState<StorefrontOrderRecord | null>(null);

  const loadStorefront = useCallback(
    async (isManualRefresh = false) => {
      if (isManualRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const payload = await apiFetchJson<PublicStorefrontPayload>(
          `/api/public/store/${encodeURIComponent(slug)}`
        );
        setData(payload);
        if (payload.card.allowPickup === false && payload.card.allowDelivery !== false) {
          setFulfillmentType('delivery');
        }
        const shareUrl = `${window.location.origin}/store/${encodeURIComponent(slug)}`;
        const qr = await QRCode.toDataURL(shareUrl, { width: 180, margin: 1 });
        setQrDataUrl(qr);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load storefront.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [slug]
  );

  useEffect(() => {
    void loadStorefront(false);
  }, [loadStorefront]);

  // Strictly only show products that are genuinely in stock (availableStock > 0)
  const availableProducts = useMemo(() => {
    if (!data) return [];
    return data.products.filter((p) => p.inStock && Number(p.availableStock) > 0);
  }, [data]);

  const outOfStockCount = useMemo(() => {
    if (!data) return 0;
    return data.products.filter((p) => !p.inStock || Number(p.availableStock) <= 0).length;
  }, [data]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const p of availableProducts) {
      if (p.category) set.add(p.category);
    }
    return ['All', ...Array.from(set)];
  }, [availableProducts]);

  const filteredProducts = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return availableProducts.filter((p) => {
      const catMatch = selectedCategory === 'All' || p.category === selectedCategory;
      if (!catMatch) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        (p.brand || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q)
      );
    });
  }, [availableProducts, selectedCategory, searchTerm]);

  const cartLines = useMemo(() => {
    const map = new Map(availableProducts.map((p) => [p.id, p]));
    return Object.entries(cart)
      .map(([productId, qty]) => {
        const prod = map.get(productId);
        if (!prod || qty <= 0) return null;
        const safeQty = Math.min(qty, prod.availableStock);
        return {
          product: prod,
          quantity: safeQty,
          lineTotal: Math.round(safeQty * prod.sellingPrice * 100) / 100,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [cart, availableProducts]);

  const cartItemCount = cartLines.reduce((sum, l) => sum + l.quantity, 0);
  const cartTotal = Math.round(cartLines.reduce((sum, l) => sum + l.lineTotal, 0) * 100) / 100;

  const setProductCartQty = (productId: string, nextQty: number, maxStock: number) => {
    setCart((prev) => {
      const clamped = Math.max(0, Math.min(maxStock, Math.round(nextQty * 100) / 100));
      if (clamped <= 0) {
        const copy = { ...prev };
        delete copy[productId];
        return copy;
      }
      return { ...prev, [productId]: clamped };
    });
  };

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setOrderError(null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOrderError('You appear to be offline. Please reconnect to the internet to place an order.');
      return;
    }
    if (cartLines.length === 0) {
      setOrderError('Add at least one available item to your cart.');
      return;
    }
    if (custName.trim().length < 2) {
      setOrderError('Please enter your full name.');
      return;
    }
    if (custPhone.replace(/\D/g, '').length < 6) {
      setOrderError('Please enter a valid phone number.');
      return;
    }
    if (fulfillmentType === 'delivery' && custAddress.trim().length < 4) {
      setOrderError('Please enter your delivery address.');
      return;
    }

    setOrderBusy(true);
    try {
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `ord_${Date.now()}`;
      const paymentMethod = fulfillmentType === 'delivery' ? 'cash_on_delivery' : 'cash_on_pickup';
      const json = await apiFetchJson<{ order?: StorefrontOrderRecord }>(
        `/api/public/store/${encodeURIComponent(slug)}/orders`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({
            customerName: custName.trim(),
            customerPhone: custPhone.trim(),
            customerAddress: fulfillmentType === 'delivery' ? custAddress.trim() : '',
            fulfillmentType,
            paymentMethod,
            notes: orderNotes.trim(),
            idempotencyKey,
            items: cartLines.map((l) => ({ productId: l.product.id, quantity: l.quantity })),
          }),
        }
      );
      if (!json.order) throw new Error('Order response was empty.');
      setPlacedOrder(json.order);
      setTrackCode(json.order.orderCode);
      setTrackPhone(custPhone.trim());
      setCart({});
      setShowCheckout(false);
      setOrderNotes('');
      await loadStorefront(true);
    } catch (err) {
      setOrderError(err instanceof Error ? err.message : 'Unable to place order.');
    } finally {
      setOrderBusy(false);
    }
  };

  const handleTrackOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setTrackError(null);
    setTrackedOrder(null);
    if (!trackCode.trim() || trackPhone.replace(/\D/g, '').length < 4) {
      setTrackError('Enter your order code and at least 4 digits of your phone number.');
      return;
    }
    setTrackBusy(true);
    try {
      const json = await apiFetchJson<{ order?: StorefrontOrderRecord }>(
        `/api/public/store/${encodeURIComponent(slug)}/orders/${encodeURIComponent(
          trackCode.trim()
        )}?phone=${encodeURIComponent(trackPhone.trim())}`
      );
      if (!json.order) throw new Error('Order not found.');
      setTrackedOrder(json.order);
    } catch (err) {
      setTrackError(err instanceof Error ? err.message : 'Order not found.');
    } finally {
      setTrackBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center text-sm text-[#4A321F]">
        Loading storefront...
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center p-6">
        <div className="vv-surface-3d rounded-3xl max-w-md w-full p-8 text-center space-y-4">
          <Store className="w-10 h-10 text-orange-600 mx-auto" />
          <h1 className="text-xl font-bold text-[#291D14]">Storefront Not Published</h1>
          <p className="text-sm text-[#4A321F]">{error || 'This public storefront is unavailable or unpublished.'}</p>
          <button
            type="button"
            onClick={onExitStorefront}
            className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[44px] text-sm font-semibold text-white vv-amber-glow rounded-xl"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Open VyapaarVoice</span>
          </button>
        </div>
      </div>
    );
  }

  const allowPickup = data.card.allowPickup !== false;
  const allowDelivery = data.card.allowDelivery !== false;

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] overflow-x-hidden pb-24">
      <header className="vv-warm-header px-3.5 sm:px-8 h-16 flex items-center justify-between gap-2 sticky top-0 z-30">
        <div className="flex items-center gap-2.5 min-w-0">
          {isSafeImageUrl(data.business.logoUrl) ? (
            <img
              src={data.business.logoUrl}
              alt={`${data.business.name} logo`}
              className="w-8 h-8 rounded-lg object-cover border border-amber-300/80 shrink-0"
            />
          ) : (
            <VyapaarLogo size={30} />
          )}
          <span className="font-bold text-[#291D14] truncate">{data.business.name}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowTracker((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7]"
          >
            <PackageSearch className="w-3.5 h-3.5 text-orange-600" />
            <span className="hidden sm:inline">Track Order</span>
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadStorefront(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7]"
            title="Refresh live catalogue"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <button
            type="button"
            onClick={onExitStorefront}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7]"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">VyapaarVoice Home</span>
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto p-4 sm:p-8 space-y-8">
        {/* Order Confirmation Banner */}
        {placedOrder && (
          <div className="vv-surface-3d rounded-3xl p-6 border-2 border-emerald-500 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-emerald-800 font-bold text-base">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                <span>Order Placed Successfully! Code: {placedOrder.orderCode}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowTracker(true);
                  setTrackedOrder(placedOrder);
                }}
                className="text-xs font-semibold text-[#C2410C] underline"
              >
                Track Status
              </button>
            </div>
            <p className="text-xs text-[#4A321F]">
              Total: <strong className="font-mono">₹{placedOrder.totalAmount.toLocaleString('en-IN')}</strong> ·{' '}
              {placedOrder.fulfillmentType === 'delivery' ? 'Cash on Delivery' : 'Cash on Pickup / Pay at Store'}. Keep your order code{' '}
              <strong className="font-mono">{placedOrder.orderCode}</strong> to check status updates from the shop.
            </p>
          </div>
        )}

        {/* Order Tracker Panel */}
        {showTracker && (
          <div className="vv-surface-3d rounded-3xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-[#291D14] flex items-center gap-2">
                <PackageSearch className="w-4 h-4 text-orange-600" />
                <span>Track Your Storefront Order</span>
              </h2>
              <button
                type="button"
                onClick={() => setShowTracker(false)}
                className="text-xs text-[#6E4E37] hover:text-[#291D14]"
              >
                Close
              </button>
            </div>
            <form onSubmit={handleTrackOrder} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                required
                value={trackCode}
                onChange={(e) => setTrackCode(e.target.value)}
                placeholder="Order Code (e.g. ORD-4821)"
                className="px-3.5 py-2 min-h-[40px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
              <input
                type="tel"
                required
                value={trackPhone}
                onChange={(e) => setTrackPhone(e.target.value)}
                placeholder="Your Phone Number"
                className="px-3.5 py-2 min-h-[40px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
              <button
                type="submit"
                disabled={trackBusy}
                className="px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                {trackBusy ? 'Checking...' : 'Check Status'}
              </button>
            </form>
            {trackError && <div className="text-xs text-red-700">{trackError}</div>}
            {trackedOrder && (
              <div className="p-4 bg-[#FFFDF5] border border-amber-300/80 rounded-2xl text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono font-bold text-sm text-[#291D14]">{trackedOrder.orderCode}</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-950 font-bold uppercase text-[11px]">
                    {trackedOrder.status}
                  </span>
                </div>
                <div className="text-[#5C4328]">
                  {trackedOrder.items.map((it) => `${it.productName} × ${it.quantity} ${it.unit}`).join(', ')}
                </div>
                <div className="font-mono font-bold text-[#C2410C]">
                  Total: ₹{trackedOrder.totalAmount.toLocaleString('en-IN')}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Digital Business Card Banner */}
        <div className="vv-golden-banner rounded-3xl p-6 sm:p-8 grid grid-cols-1 md:grid-cols-12 gap-6 items-center">
          <div className="md:col-span-8 space-y-3">
            <div className="text-xs font-bold uppercase tracking-wide text-[#9A3412]">{data.business.businessType}</div>
            <h1 className="text-2xl sm:text-3xl font-bold text-[#291D14]">{data.business.name}</h1>
            {data.card.tagline && <p className="text-base text-[#7C2D12] font-semibold">{data.card.tagline}</p>}
            {data.card.description && <p className="text-sm text-[#4A321F] leading-relaxed">{data.card.description}</p>}
            <div className="pt-2 flex flex-wrap gap-4 text-xs text-[#3B2313]">
              {data.business.ownerName && (
                <span className="inline-flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5 text-orange-600" />
                  {data.business.ownerName}
                </span>
              )}
              {data.card.openingHours && (
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-orange-600" />
                  {data.card.openingHours}
                </span>
              )}
              {(data.card.address || data.business.location) && (
                <span className="inline-flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-orange-600" />
                  {data.card.address || data.business.location}
                </span>
              )}
              {(data.card.contactNumber || data.business.phone) && (
                <span className="inline-flex items-center gap-1.5">
                  <Phone className="w-3.5 h-3.5 text-orange-600" />
                  {data.card.contactNumber || data.business.phone}
                </span>
              )}
            </div>
          </div>

          <div className="md:col-span-4 flex flex-col items-center justify-center bg-[#FFFDF5] border border-amber-300/80 rounded-2xl p-4 text-[#291D14] shadow-sm">
            {qrDataUrl ? (
              <img src={qrDataUrl} alt="Storefront QR Code" className="w-36 h-36" />
            ) : (
              <QrCode className="w-24 h-24 text-[#291D14]" />
            )}
            <div className="text-[11px] font-semibold text-[#6E4E37] mt-2">Scan to visit storefront</div>
          </div>
        </div>

        {/* Public Product Catalogue */}
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-bold text-[#291D14] flex items-center gap-2">
              <ShoppingBag className="w-5 h-5 text-orange-600" />
              <span>Available Products &amp; Online Ordering</span>
            </h2>
            <span className="text-xs font-medium text-[#6E4E37]">
              {filteredProducts.length} available item{filteredProducts.length === 1 ? '' : 's'}
            </span>
          </div>

          {availableProducts.length > 0 && (
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-[#8A6743] absolute left-3 top-3" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search available items, brands, or categories..."
                  className="w-full pl-8 pr-3 py-2 min-h-[40px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                />
              </div>
              {categories.length > 2 && (
                <div className="flex flex-wrap gap-1.5">
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setSelectedCategory(cat)}
                      className={`px-3 py-1.5 min-h-[36px] text-xs font-semibold rounded-xl border ${
                        selectedCategory === cat
                          ? 'vv-amber-glow text-white border-transparent'
                          : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F]'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {filteredProducts.length === 0 ? (
            <div className="vv-surface-3d rounded-2xl p-8 text-center text-sm text-[#6E4E37]">
              {availableProducts.length === 0
                ? 'No in-stock products are currently available in this storefront catalogue.'
                : 'No available products match your search filter.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredProducts.map((prod) => {
                const qtyInCart = cart[prod.id] || 0;
                return (
                  <div key={prod.id} className="vv-surface-3d rounded-2xl p-5 flex flex-col justify-between gap-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        {isSafeImageUrl(prod.imageUrl) && (
                          <img
                            src={prod.imageUrl}
                            alt={prod.name}
                            className="w-14 h-14 rounded-xl object-cover border border-amber-300/70 shrink-0"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-[#291D14] truncate">{prod.name}</div>
                          {prod.brand && (
                            <div className="text-[11px] font-medium text-[#9A3412]">{prod.brand}</div>
                          )}
                          <div className="text-xs text-[#6E4E37] mt-0.5">
                            {prod.category} · {prod.availableStock} {prod.unit} left
                          </div>
                          {prod.description && (
                            <p className="text-xs text-[#4A321F] mt-1.5 line-clamp-2">{prod.description}</p>
                          )}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono font-bold text-[#C2410C] tabular-nums">
                          ₹{prod.sellingPrice.toLocaleString('en-IN')}
                        </div>
                        <div className="text-[11px] text-[#6E4E37]">per {prod.unit}</div>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-amber-200/60 flex items-center justify-between">
                      {qtyInCart <= 0 ? (
                        <button
                          type="button"
                          onClick={() => setProductCartQty(prod.id, 1, prod.availableStock)}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add to Order</span>
                        </button>
                      ) : (
                        <div className="w-full flex items-center justify-between gap-2 bg-amber-100/80 border border-amber-300 rounded-xl px-2 py-1">
                          <button
                            type="button"
                            onClick={() => setProductCartQty(prod.id, qtyInCart - 1, prod.availableStock)}
                            className="p-1.5 bg-[#FFFDF5] rounded-lg text-[#291D14]"
                            aria-label="Decrease quantity"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <span className="font-mono font-bold text-xs text-[#291D14]">
                            {qtyInCart} {prod.unit}
                          </span>
                          <button
                            type="button"
                            disabled={qtyInCart >= prod.availableStock}
                            onClick={() => setProductCartQty(prod.id, qtyInCart + 1, prod.availableStock)}
                            className="p-1.5 bg-[#FFFDF5] rounded-lg text-[#291D14] disabled:opacity-40"
                            aria-label="Increase quantity"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {outOfStockCount > 0 && (
            <div className="text-[11px] text-[#6E4E37] text-right">
              {outOfStockCount} out-of-stock item{outOfStockCount === 1 ? ' is' : 's are'} hidden from the available catalogue.
            </div>
          )}
        </div>
      </main>

      {/* Sticky Bottom Cart Bar */}
      {cartLines.length > 0 && !showCheckout && (
        <div className="fixed bottom-4 left-4 right-4 z-40 max-w-2xl mx-auto">
          <div className="vv-amber-glow text-white rounded-2xl px-4 py-3 shadow-xl flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <ShoppingCart className="w-5 h-5 shrink-0" />
              <div className="text-xs sm:text-sm font-bold truncate">
                {cartLines.length} item{cartLines.length > 1 ? 's' : ''} ({cartItemCount} units) · ₹
                {cartTotal.toLocaleString('en-IN')}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowCheckout(true)}
              className="px-4 py-2 min-h-[38px] bg-[#FFFDF5] text-[#9A3412] font-bold text-xs rounded-xl shrink-0"
            >
              Review &amp; Checkout
            </button>
          </div>
        </div>
      )}

      {/* Checkout Modal */}
      {showCheckout && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#291D14]/45 backdrop-blur-xs">
          <div className="vv-surface-3d rounded-3xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
              <h3 className="text-lg font-bold text-[#291D14]">Confirm Your Order</h3>
              <button
                type="button"
                onClick={() => setShowCheckout(false)}
                className="text-xs font-semibold text-[#6E4E37] hover:text-[#291D14]"
              >
                Close
              </button>
            </div>

            {orderError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">
                {orderError}
              </div>
            )}

            <div className="space-y-2 max-h-44 overflow-y-auto">
              {cartLines.map((l) => (
                <div
                  key={l.product.id}
                  className="flex items-center justify-between gap-2 p-2.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[#291D14] truncate">{l.product.name}</div>
                    <div className="text-[#6E4E37]">
                      {l.quantity} {l.product.unit} × ₹{l.product.sellingPrice}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono font-bold text-[#291D14]">
                      ₹{l.lineTotal.toLocaleString('en-IN')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setProductCartQty(l.product.id, 0, l.product.availableStock)}
                      className="p-1 text-red-600 hover:bg-red-50 rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <form onSubmit={handlePlaceOrder} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-[#5C4328] mb-1">Your Name *</label>
                  <input
                    type="text"
                    required
                    value={custName}
                    onChange={(e) => setCustName(e.target.value)}
                    placeholder="Ramesh Patil"
                    className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#5C4328] mb-1">Mobile Number *</label>
                  <input
                    type="tel"
                    required
                    value={custPhone}
                    onChange={(e) => setCustPhone(e.target.value)}
                    placeholder="98XXXXXXXX"
                    className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                  />
                </div>
              </div>

              {(allowPickup || allowDelivery) && (
                <div className="space-y-1">
                  <label className="block font-medium text-[#5C4328]">Fulfillment Option</label>
                  <div className="grid grid-cols-2 gap-2">
                    {allowPickup && (
                      <button
                        type="button"
                        onClick={() => setFulfillmentType('pickup')}
                        className={`flex items-center justify-center gap-1.5 py-2 rounded-xl border font-semibold ${
                          fulfillmentType === 'pickup'
                            ? 'vv-amber-glow text-white border-transparent'
                            : 'bg-[#FFFDF5] border-amber-300/80 text-[#3B2313]'
                        }`}
                      >
                        <ShoppingBag className="w-3.5 h-3.5" />
                        <span>Store Pickup (Pay at Store)</span>
                      </button>
                    )}
                    {allowDelivery && (
                      <button
                        type="button"
                        onClick={() => setFulfillmentType('delivery')}
                        className={`flex items-center justify-center gap-1.5 py-2 rounded-xl border font-semibold ${
                          fulfillmentType === 'delivery'
                            ? 'vv-amber-glow text-white border-transparent'
                            : 'bg-[#FFFDF5] border-amber-300/80 text-[#3B2313]'
                        }`}
                      >
                        <Truck className="w-3.5 h-3.5" />
                        <span>Home Delivery (COD)</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {fulfillmentType === 'delivery' && (
                <div>
                  <label className="block font-medium text-[#5C4328] mb-1">Delivery Address *</label>
                  <input
                    type="text"
                    required
                    value={custAddress}
                    onChange={(e) => setCustAddress(e.target.value)}
                    placeholder="Flat / House No., Street, Landmark"
                    className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                  />
                </div>
              )}

              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Order Notes (Optional)</label>
                <input
                  type="text"
                  value={orderNotes}
                  onChange={(e) => setOrderNotes(e.target.value)}
                  placeholder="e.g., Pack rice separately, call on arrival"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                />
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-amber-200/70">
                <div>
                  <div className="text-[11px] text-[#6E4E37]">Payable Total</div>
                  <div className="text-lg font-bold font-mono text-[#C2410C]">
                    ₹{cartTotal.toLocaleString('en-IN')}
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={orderBusy}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 min-h-[42px] text-xs font-bold text-white vv-amber-glow rounded-xl"
                >
                  {orderBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Place Order</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};


