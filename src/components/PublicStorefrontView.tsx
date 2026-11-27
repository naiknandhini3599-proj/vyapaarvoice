import React, { useEffect, useState } from 'react';
import { ArrowLeft, Clock, MapPin, Phone, QrCode, ShoppingBag, Store } from 'lucide-react';
import QRCode from 'qrcode';
import type { PublicStorefrontPayload } from '../../shared/types.ts';
import { apiFetchJson } from '../lib/api.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface PublicStorefrontViewProps {
  slug: string;
  onExitStorefront: () => void;
}

export const PublicStorefrontView: React.FC<PublicStorefrontViewProps> = ({ slug, onExitStorefront }) => {
  const [data, setData] = useState<PublicStorefrontPayload | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    apiFetchJson<PublicStorefrontPayload>(`/api/public/store/${encodeURIComponent(slug)}`)
      .then(async (payload) => {
        if (!active) return;
        setData(payload);
        const shareUrl = `${window.location.origin}/?store=${encodeURIComponent(slug)}`;
        const qr = await QRCode.toDataURL(shareUrl, { width: 180, margin: 1 });
        if (active) setQrDataUrl(qr);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load storefront.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [slug]);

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
            className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white vv-amber-glow rounded-xl"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Open VyapaarVoice</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14]">
      <header className="vv-warm-header px-4 sm:px-8 h-16 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <VyapaarLogo size={30} />
          <span className="font-bold text-[#291D14]">{data.business.name}</span>
        </div>
        <button
          type="button"
          onClick={onExitStorefront}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7]"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>VyapaarVoice Home</span>
        </button>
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
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-bold text-[#291D14] flex items-center gap-2">
              <ShoppingBag className="w-5 h-5 text-orange-600" />
              <span>Available Products &amp; Pricing</span>
            </h2>
            <span className="text-xs font-medium text-[#6E4E37]">{data.products.length} items listed</span>
          </div>

          {data.products.length === 0 ? (
            <div className="vv-surface-3d rounded-2xl p-8 text-center text-sm text-[#6E4E37]">
              No products are listed in this storefront catalogue yet.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {data.products.map((prod) => (
                <div key={prod.id} className="vv-surface-3d rounded-2xl p-5 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="font-semibold text-[#291D14] truncate">{prod.name}</div>
                    <div className="text-xs text-[#6E4E37] mt-0.5">
                      {prod.category} · {prod.inStock ? 'In Stock' : 'Out of Stock'}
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
        </div>
      </main>
    </div>
  );
};
