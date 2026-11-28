import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Clock,
  MapPin,
  Phone,
  QrCode,
  RefreshCw,
  Search,
  ShoppingBag,
  Store,
  User,
} from 'lucide-react';
import QRCode from 'qrcode';
import type { PublicStorefrontPayload } from '../../shared/types.ts';
import { apiFetchJson } from '../lib/api.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface PublicStorefrontViewProps {
  slug: string;
  onExitStorefront: () => void;
}

function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('/')) return true;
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
        const shareUrl = `${window.location.origin}/?store=${encodeURIComponent(slug)}`;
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
        (p.description || '').toLowerCase().includes(q)
      );
    });
  }, [availableProducts, selectedCategory, searchTerm]);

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

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] overflow-x-hidden">
      <header className="vv-warm-header px-3.5 sm:px-8 h-16 flex items-center justify-between gap-2">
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
              <span>Available Products &amp; Pricing</span>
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
                  placeholder="Search available items or categories..."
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
              {filteredProducts.map((prod) => (
                <div key={prod.id} className="vv-surface-3d rounded-2xl p-5 flex items-start justify-between gap-4">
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
                      <div className="text-xs text-[#6E4E37] mt-0.5">
                        {prod.category} · In Stock ({prod.availableStock} {prod.unit})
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
              ))}
            </div>
          )}

          {outOfStockCount > 0 && (
            <div className="text-[11px] text-[#6E4E37] text-right">
              {outOfStockCount} out-of-stock item{outOfStockCount === 1 ? ' is' : 's are'} hidden from the available catalogue.
            </div>
          )}
        </div>
      </main>
    </div>
  );
};

