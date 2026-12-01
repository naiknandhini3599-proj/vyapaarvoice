import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpDown,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  MapPin,
  MessageCircle,
  Minus,
  Package,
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
  WifiOff,
  X,
} from 'lucide-react';
import type {
  PublicStorefrontPayload,
  PublicStorefrontUnavailablePayload,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
} from '../../shared/types.ts';
import { resolveApiAssetUrl, resolveApiRequestUrl } from '../lib/api.ts';
import {
  buildAppRoutePath,
  getPublicStorefrontOrigin,
  isPublicHttpsOrigin,
  setRuntimeAppUrl,
  setRuntimePublicAppUrl,
} from '../lib/authHelpers.ts';
import { downloadOrderSlipPdf } from '../utils/pdfPrint.ts';
import {
  buildProductImageGallery,
  resolveProductPrimaryImage,
} from '../../shared/productImageCatalog.ts';
import {
  normalizeStorefrontPayload,
  type StorefrontPayloadWithPreview,
} from '../../shared/storefront.ts';
import {
  isTerminalOrderStatus,
  ORDER_PROGRESS_STEPS_DELIVERY,
  ORDER_PROGRESS_STEPS_PICKUP,
} from '../../shared/orders.ts';
import {
  buildDraftPreviewTestOrder,
  clearPreviewTestOrders,
  findPreviewTestOrder,
  isPreviewTestOrder,
  isPreviewTestOrderCode,
  loadPreviewTestOrders,
  savePreviewTestOrder,
  validateStorefrontCheckoutInput,
} from '../../shared/storefrontPreviewOrder.ts';

interface PublicStorefrontViewProps {
  slug: string;
  onExitStorefront?: () => void;
  previewMode?: boolean;
  authHeaders?: Record<string, string>;
  canSwitchToOwnerPreview?: boolean;
  onSwitchToOwnerPreview?: () => void;
}

type StoreProductItem = PublicStorefrontPayload['products'][number];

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

function getSafeExternalHttpUrl(raw?: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function normalizePhoneForWhatsApp(phone?: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function parseMinutesOfDay(timeStr: string): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(timeStr.trim());
  if (!m) return null;
  let hours = Number(m[1]);
  const minutes = Number(m[2] || 0);
  const meridiem = (m[3] || '').toLowerCase();
  if (hours > 24 || minutes > 59) return null;
  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

function getShopOpeningState(openingHours?: string): {
  isClosedExplicit: boolean;
  outsideHoursNow: boolean;
  label: string;
} {
  const clean = String(openingHours || '').trim();
  if (!clean) return { isClosedExplicit: false, outsideHoursNow: false, label: 'Open for Orders' };
  if (/\bclosed\b/i.test(clean) && !/\d/.test(clean)) {
    return { isClosedExplicit: true, outsideHoursNow: true, label: clean };
  }
  const rangeMatch = /(\d{1,2}(?::\d{2})?\s*(?:AM|PM)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:AM|PM)?)/i.exec(
    clean
  );
  if (!rangeMatch) {
    return { isClosedExplicit: false, outsideHoursNow: false, label: clean };
  }
  const startMin = parseMinutesOfDay(rangeMatch[1]);
  const endMin = parseMinutesOfDay(rangeMatch[2]);
  if (startMin === null || endMin === null) {
    return { isClosedExplicit: false, outsideHoursNow: false, label: clean };
  }
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const isOpenNow =
    endMin >= startMin ? nowMin >= startMin && nowMin <= endMin : nowMin >= startMin || nowMin <= endMin;
  return {
    isClosedExplicit: false,
    outsideHoursNow: !isOpenNow,
    label: clean,
  };
}

const CUSTOMER_STORAGE_KEY = 'vv_store_customer';
const getLastTrackStorageKey = (slug: string) => `vv_store_last_track_${slug}`;

const STATUS_LABELS: Record<StorefrontOrderStatus, string> = {
  pending: 'Order Placed',
  accepted: 'Order Confirmed',
  preparing: 'Preparing',
  ready: 'Ready',
  out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered ✓',
  completed: 'Picked Up ✓',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

function getOrderStepLabel(
  step: StorefrontOrderStatus,
  fulfillmentType: 'pickup' | 'delivery'
): string {
  if (fulfillmentType === 'pickup') {
    if (step === 'ready') return 'Ready for Pickup';
    if (step === 'completed') return 'Picked Up ✓';
  } else {
    if (step === 'ready') return 'Ready';
    if (step === 'delivered' || step === 'completed') return 'Delivered ✓';
  }
  return STATUS_LABELS[step] || step;
}

export const PublicStorefrontView: React.FC<PublicStorefrontViewProps> = ({
  slug,
  onExitStorefront,
  previewMode = false,
  authHeaders,
  canSwitchToOwnerPreview = false,
  onSwitchToOwnerPreview,
}) => {
  const [data, setData] = useState<StorefrontPayloadWithPreview | null>(null);
  const [unavailableInfo, setUnavailableInfo] = useState<PublicStorefrontUnavailablePayload | null>(null);
  const [errorState, setErrorState] = useState<{ kind: 'not_found' | 'network'; message: string } | null>(
    null
  );
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [storeUrl, setStoreUrl] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Catalog filter & sort
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [sortBy, setSortBy] = useState<'featured' | 'price_asc' | 'price_desc'>('featured');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});

  // Product detail modal
  const [detailProduct, setDetailProduct] = useState<StoreProductItem | null>(null);
  const [detailImageIdx, setDetailImageIdx] = useState(0);

  // Cart & Checkout states
  const cartStorageKey = `vv_store_cart_${slug}`;
  const [cart, setCart] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem(`vv_store_cart_${slug}`);
      return raw ? (JSON.parse(raw) as Record<string, number>) : {};
    } catch {
      return {};
    }
  });
  const [showCheckout, setShowCheckout] = useState(false);

  const [custName, setCustName] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      const saved = JSON.parse(window.localStorage.getItem(CUSTOMER_STORAGE_KEY) || '{}');
      return String(saved.name || '');
    } catch {
      return '';
    }
  });
  const [custPhone, setCustPhone] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      const saved = JSON.parse(window.localStorage.getItem(CUSTOMER_STORAGE_KEY) || '{}');
      return String(saved.phone || '');
    } catch {
      return '';
    }
  });
  const [custEmail, setCustEmail] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      const saved = JSON.parse(window.localStorage.getItem(CUSTOMER_STORAGE_KEY) || '{}');
      return String(saved.email || '');
    } catch {
      return '';
    }
  });
  const [custAddress, setCustAddress] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      const saved = JSON.parse(window.localStorage.getItem(CUSTOMER_STORAGE_KEY) || '{}');
      return String(saved.address || '');
    } catch {
      return '';
    }
  });
  const [custLandmark, setCustLandmark] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      const saved = JSON.parse(window.localStorage.getItem(CUSTOMER_STORAGE_KEY) || '{}');
      return String(saved.landmark || '');
    } catch {
      return '';
    }
  });
  const [saveDetailsDevice, setSaveDetailsDevice] = useState(true);
  const [fulfillmentType, setFulfillmentType] = useState<'pickup' | 'delivery'>('pickup');
  const [paymentMethod, setPaymentMethod] = useState<'pay_at_store' | 'cash_on_pickup' | 'cash_on_delivery'>(
    'pay_at_store'
  );
  const [orderNotes, setOrderNotes] = useState('');
  const [orderBusy, setOrderBusy] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [placedOrder, setPlacedOrder] = useState<StorefrontOrderRecord | null>(null);
  const [copiedTrackLink, setCopiedTrackLink] = useState(false);

  // Order Tracker states
  const [showTracker, setShowTracker] = useState(false);
  const [trackCode, setTrackCode] = useState('');
  const [trackPhone, setTrackPhone] = useState('');
  const [trackToken, setTrackToken] = useState('');
  const [trackBusy, setTrackBusy] = useState(false);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [trackedOrder, setTrackedOrder] = useState<StorefrontOrderRecord | null>(null);
  const [previewTestOrders, setPreviewTestOrders] = useState<StorefrontOrderRecord[]>(() =>
    loadPreviewTestOrders(slug)
  );
  const [cartToast, setCartToast] = useState<string | null>(null);
  const orderLockRef = useRef(false);
  const trackLockRef = useRef(false);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    setPreviewTestOrders(loadPreviewTestOrders(slug));
  }, [slug]);

  useEffect(() => {
    if (!cartToast) return;
    const t = window.setTimeout(() => setCartToast(null), 1800);
    return () => window.clearTimeout(t);
  }, [cartToast]);

  useEffect(() => {
    if (!detailProduct && !showCheckout) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (showCheckout && !orderBusy) setShowCheckout(false);
        else if (detailProduct) setDetailProduct(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailProduct, showCheckout, orderBusy]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(cartStorageKey, JSON.stringify(cart));
    } catch {
      // Ignore storage quota error
    }
  }, [cart, cartStorageKey]);

  const resolveStoreQr = useCallback(async (targetSlug: string, seq: number) => {
    try {
      let verifiedOrigin = '';
      const [cfgRes, urlStatusRes] = await Promise.all([
        fetch(resolveApiRequestUrl('/api/public-config'), { cache: 'no-store' }),
        fetch(resolveApiRequestUrl('/api/public/url-status'), { cache: 'no-store' }),
      ]);
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json()) as { appUrl?: string; publicAppUrl?: string };
        if (cfg.appUrl) setRuntimeAppUrl(cfg.appUrl);
        if (cfg.publicAppUrl) setRuntimePublicAppUrl(cfg.publicAppUrl);
      }
      if (urlStatusRes.ok) {
        const st = (await urlStatusRes.json()) as {
          publicAppUrl?: string;
          externallyAccessible?: boolean;
        };
        if (st.externallyAccessible && st.publicAppUrl && isPublicHttpsOrigin(st.publicAppUrl)) {
          setRuntimePublicAppUrl(st.publicAppUrl);
          verifiedOrigin = st.publicAppUrl;
        }
      }
      if (seq !== loadSeqRef.current) return;

      const resolvedPublicOrigin = verifiedOrigin || getPublicStorefrontOrigin() || '';
      if (verifiedOrigin && isPublicHttpsOrigin(resolvedPublicOrigin)) {
        const canonicalUrl = `${resolvedPublicOrigin}${buildAppRoutePath('store', targetSlug)}`;
        setStoreUrl(canonicalUrl);
        const qrMod = await import('qrcode');
        const qr = await qrMod.default.toDataURL(canonicalUrl, { width: 220, margin: 1 });
        if (seq === loadSeqRef.current) {
          setQrDataUrl(qr);
        }
      } else {
        setStoreUrl('');
        setQrDataUrl('');
      }
    } catch {
      // Non-fatal QR / public URL resolution fallback
    }
  }, []);

  const loadStorefront = useCallback(
    async (isManualRefresh = false) => {
      const seq = ++loadSeqRef.current;
      if (isManualRefresh) setRefreshing(true);
      else setLoading(true);
      setErrorState(null);
      setUnavailableInfo(null);

      try {
        const hasOwnerAuth = Boolean(
          authHeaders && (authHeaders.Authorization || authHeaders['X-Demo-Mode'] === 'true')
        );
        const endpoint =
          previewMode && hasOwnerAuth
            ? `/api/storefront/preview/${encodeURIComponent(slug)}`
            : `/api/public/store/${encodeURIComponent(slug)}`;

        // Fetch storefront catalogue immediately without blocking on url-status probes
        const res = await fetch(resolveApiRequestUrl(endpoint), {
          headers:
            previewMode && hasOwnerAuth
              ? { Accept: 'application/json', ...authHeaders }
              : { Accept: 'application/json' },
        });
        const text = await res.text();
        if (seq !== loadSeqRef.current) return;

        let parsed: Record<string, unknown> | null = null;
        if (text) {
          try {
            const rawJson = JSON.parse(text) as unknown;
            if (rawJson && typeof rawJson === 'object') {
              parsed = rawJson as Record<string, unknown>;
            }
          } catch {
            parsed = null;
          }
        }

        if ((res.status === 503 || parsed?.unavailable === true) && !(previewMode && hasOwnerAuth)) {
          setData(null);
          setUnavailableInfo({
            unavailable: true,
            business: (parsed?.business as PublicStorefrontUnavailablePayload['business']) || {
              name: slug,
              phone: '',
            },
          });
          return;
        }

        if (res.status === 404) {
          setData(null);
          setErrorState({
            kind: 'not_found',
            message: String(parsed?.error || 'We could not find an active store for this link or QR code.'),
          });
          return;
        }

        if (!res.ok) {
          throw new Error(String(parsed?.error || `Unable to open store (HTTP ${res.status}).`));
        }

        if (!parsed) {
          throw new Error(
            'The storefront endpoint returned an unexpected non-JSON response. Please refresh or retry.'
          );
        }

        const payload = normalizeStorefrontPayload(parsed, slug);
        if (!payload) {
          throw new Error(
            'Store configuration is incomplete or unavailable right now. Please try again shortly.'
          );
        }

        setData(payload);

        const safeCard = payload.card;
        if (safeCard?.allowPickup === false && safeCard?.allowDelivery !== false) {
          setFulfillmentType('delivery');
          setPaymentMethod('cash_on_delivery');
        } else {
          setFulfillmentType((prev) => {
            if (prev === 'delivery' && safeCard?.allowDelivery === false) {
              setPaymentMethod((pm) => (pm === 'cash_on_delivery' ? 'pay_at_store' : pm));
              return 'pickup';
            }
            return prev;
          });
        }

        // Resolve verified public URL & generate QR code in the background without delaying catalogue paint
        void resolveStoreQr(payload.business.slug || slug, seq);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setData(null);
        setErrorState({
          kind: 'network',
          message:
            err instanceof Error
              ? err.message
              : 'Network connection error while loading the store. Please check your internet and retry.',
        });
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [slug, previewMode, authHeaders, resolveStoreQr]
  );

  // Auto-load storefront + optional deep-link order tracking (?track=ORD-...&token=...)
  useEffect(() => {
    void loadStorefront(false);
  }, [loadStorefront]);

  const persistLastTrackedRef = useCallback(
    (orderCodeVal: string, tokenVal?: string, phoneVal?: string) => {
      if (typeof window === 'undefined' || !orderCodeVal.trim()) return;
      try {
        window.localStorage.setItem(
          getLastTrackStorageKey(slug),
          JSON.stringify({
            orderCode: orderCodeVal.trim(),
            token: (tokenVal || '').trim(),
            phone: (phoneVal || '').trim(),
          })
        );
      } catch {
        // Ignore storage errors
      }
    },
    [slug]
  );

  const fetchTrackedOrderStatus = useCallback(
    async (
      codeArg: string,
      tokenArg?: string,
      phoneArg?: string,
      options: { silent?: boolean } = {}
    ) => {
      const cleanCode = codeArg.trim();
      const cleanToken = (tokenArg || '').trim();
      const cleanPhone = (phoneArg || '').trim();
      if (!cleanCode || (!cleanToken && cleanPhone.replace(/\D/g, '').length < 4)) return;
      if (trackLockRef.current) return;

      trackLockRef.current = true;
      if (!options.silent) {
        setTrackBusy(true);
        setTrackError(null);
      }
      try {
        const query = cleanToken
          ? `token=${encodeURIComponent(cleanToken)}`
          : `phone=${encodeURIComponent(cleanPhone)}`;
        const res = await fetch(
          resolveApiRequestUrl(
            `/api/public/store/${encodeURIComponent(slug)}/orders/${encodeURIComponent(cleanCode)}?${query}`
          ),
          { cache: 'no-store' }
        );
        const json = (await res.json().catch(() => ({}))) as {
          order?: StorefrontOrderRecord;
          error?: string;
        };
        if (!res.ok || !json.order) {
          if (!options.silent) {
            throw new Error(json.error || 'Unable to load tracked order.');
          }
          return;
        }
        setTrackedOrder(json.order);
        setTrackError(null);
        persistLastTrackedRef(cleanCode, cleanToken, cleanPhone);
      } catch (err) {
        if (!options.silent) {
          setTrackError(err instanceof Error ? err.message : 'Order not found.');
        }
      } finally {
        trackLockRef.current = false;
        if (!options.silent) {
          setTrackBusy(false);
        }
      }
    },
    [slug, persistLastTrackedRef]
  );

  const isOwnerPreviewMode = Boolean(previewMode || data?.isPreview);
  const isDraftTestCheckout = Boolean(
    isOwnerPreviewMode && (!data?.card?.isPublished || data?.card?.isTemporarilyUnavailable)
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const qTrack = sp.get('track')?.trim() || '';
    const qToken = sp.get('token')?.trim() || '';
    if (qTrack && qToken) {
      setShowTracker(true);
      setTrackCode(qTrack);
      setTrackToken(qToken);
      void fetchTrackedOrderStatus(qTrack, qToken, '', { silent: false });
      return;
    }

    if (isDraftTestCheckout) return;
    try {
      const savedRaw = window.localStorage.getItem(getLastTrackStorageKey(slug));
      if (!savedRaw) return;
      const saved = JSON.parse(savedRaw) as { orderCode?: string; token?: string; phone?: string };
      const sCode = (saved.orderCode || '').trim();
      const sToken = (saved.token || '').trim();
      const sPhone = (saved.phone || '').trim();
      if (sCode && (sToken || sPhone.replace(/\D/g, '').length >= 4)) {
        setTrackCode(sCode);
        setTrackToken(sToken);
        setTrackPhone(sPhone);
        setShowTracker(true);
        void fetchTrackedOrderStatus(sCode, sToken, sPhone, { silent: false });
      }
    } catch {
      // Ignore invalid localStorage payload
    }
  }, [slug, isDraftTestCheckout, fetchTrackedOrderStatus]);

  // Live background sync while tracking a non-terminal real order
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !trackedOrder ||
      isPreviewTestOrder(trackedOrder) ||
      isTerminalOrderStatus(trackedOrder.status)
    ) {
      return;
    }
    const activeCode = trackedOrder.orderCode || trackCode;
    const activeToken = trackedOrder.trackingToken || trackToken;
    const activePhone = trackPhone;
    const syncNow = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchTrackedOrderStatus(activeCode, activeToken, activePhone, { silent: true });
    };
    const timer = window.setInterval(syncNow, 8000);
    window.addEventListener('focus', syncNow);
    document.addEventListener('visibilitychange', syncNow);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncNow);
      document.removeEventListener('visibilitychange', syncNow);
    };
  }, [trackedOrder, trackCode, trackToken, trackPhone, fetchTrackedOrderStatus]);

  const selectFulfillmentType = (next: 'pickup' | 'delivery') => {
    setFulfillmentType(next);
    if (next === 'delivery') {
      setPaymentMethod('cash_on_delivery');
    } else {
      setPaymentMethod((prev) => (prev === 'cash_on_delivery' ? 'pay_at_store' : prev));
    }
  };

  const allStoreProducts = useMemo(() => {
    if (!data) return [];
    return data.products;
  }, [data]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const p of allStoreProducts) {
      if (p.category) set.add(p.category);
    }
    return ['All', ...Array.from(set)];
  }, [allStoreProducts]);

  const filteredProducts = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = allStoreProducts.filter((p) => {
      if (inStockOnly && (!p.inStock || p.availableStock <= 0 || p.availableForOrdering === false)) {
        return false;
      }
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

    if (sortBy === 'price_asc') {
      return [...list].sort((a, b) => a.sellingPrice - b.sellingPrice);
    }
    if (sortBy === 'price_desc') {
      return [...list].sort((a, b) => b.sellingPrice - a.sellingPrice);
    }
    // Featured: orderable in-stock first
    return [...list].sort((a, b) => {
      const aReady = a.inStock && a.availableStock > 0 && a.availableForOrdering !== false ? 1 : 0;
      const bReady = b.inStock && b.availableStock > 0 && b.availableForOrdering !== false ? 1 : 0;
      return bReady - aReady;
    });
  }, [allStoreProducts, selectedCategory, searchTerm, sortBy, inStockOnly]);

  const cartLines = useMemo(() => {
    const map = new Map(allStoreProducts.map((p) => [p.id, p]));
    return Object.entries(cart)
      .map(([productId, qty]) => {
        const prod = map.get(productId);
        if (!prod || qty <= 0 || !prod.inStock || prod.availableStock <= 0 || prod.availableForOrdering === false) {
          return null;
        }
        const safeQty = Math.min(qty, prod.availableStock);
        return {
          product: prod,
          quantity: safeQty,
          lineTotal: Math.round(safeQty * prod.sellingPrice * 100) / 100,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [cart, allStoreProducts]);

  const cartItemCount = cartLines.reduce((sum, l) => sum + l.quantity, 0);
  const cartSubtotal = Math.round(cartLines.reduce((sum, l) => sum + l.lineTotal, 0) * 100) / 100;
  const deliveryFee =
    fulfillmentType === 'delivery' ? Math.max(0, Number(data?.card.deliveryFee || 0)) : 0;
  const payableTotal = Math.round((cartSubtotal + deliveryFee) * 100) / 100;

  const setProductCartQty = (
    productId: string,
    nextQty: number,
    maxStock: number,
    productName?: string
  ) => {
    setCart((prev) => {
      const prevQty = prev[productId] || 0;
      const clamped = Math.max(0, Math.min(maxStock, Math.round(nextQty * 100) / 100));
      if (clamped > prevQty && productName) {
        setCartToast(`Added ${productName} to cart`);
      }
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
    if (orderBusy || orderLockRef.current) return;
    setOrderError(null);
    const validationError = validateStorefrontCheckoutInput({
      itemCount: cartLines.length,
      customerName: custName,
      customerPhone: custPhone,
      customerEmail: custEmail,
      fulfillmentType,
      customerAddress: custAddress,
      allowPickup: data?.card?.allowPickup,
      allowDelivery: data?.card?.allowDelivery,
    });
    if (validationError) {
      setOrderError(validationError);
      return;
    }

    if (saveDetailsDevice && typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(
          CUSTOMER_STORAGE_KEY,
          JSON.stringify({
            name: custName.trim(),
            phone: custPhone.trim(),
            email: custEmail.trim(),
            address: custAddress.trim(),
            landmark: custLandmark.trim(),
          })
        );
      } catch {
        // Ignore storage error
      }
    }

    // Isolated Owner Draft/Paused Preview Test Checkout: never touches real orders, stock, ledger, P&L, or notifications
    if (isDraftTestCheckout && data) {
      orderLockRef.current = true;
      setOrderBusy(true);
      try {
        const testOrder = buildDraftPreviewTestOrder({
          slug,
          businessId: data.card.businessId,
          customerName: custName,
          customerPhone: custPhone,
          customerEmail: custEmail,
          customerAddress: custAddress,
          landmark: custLandmark,
          fulfillmentType,
          paymentMethod,
          notes: orderNotes,
          deliveryFee: data.card.deliveryFee,
          items: cartLines.map((l) => {
            const resolved = resolveProductPrimaryImage(l.product);
            return {
              productId: l.product.id,
              productName: l.product.name,
              imageUrl: isSafeImageUrl(resolved.url) ? resolved.url : undefined,
              quantity: l.quantity,
              unit: l.product.unit,
              unitPrice: l.product.sellingPrice,
              lineTotal: l.lineTotal,
            };
          }),
        });
        const nextList = savePreviewTestOrder(slug, testOrder);
        setPreviewTestOrders(nextList);
        setPlacedOrder(testOrder);
        setTrackCode(testOrder.orderCode);
        setTrackPhone(custPhone.trim());
        setTrackToken(testOrder.trackingToken || '');
        setTrackError(null);
        setTrackedOrder(testOrder);
        setShowTracker(true);
        setCart({});
        setShowCheckout(false);
        setOrderNotes('');
      } finally {
        orderLockRef.current = false;
        setOrderBusy(false);
      }
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOrderError('You appear to be offline. Please reconnect to place your order.');
      return;
    }

    orderLockRef.current = true;
    setOrderBusy(true);
    try {
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `ord_${Date.now()}`;
      const res = await fetch(resolveApiRequestUrl(`/api/public/store/${encodeURIComponent(slug)}/orders`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          customerName: custName.trim(),
          customerPhone: custPhone.trim(),
          customerEmail: custEmail.trim() || undefined,
          customerAddress: fulfillmentType === 'delivery' ? custAddress.trim() : '',
          landmark: fulfillmentType === 'delivery' ? custLandmark.trim() || undefined : undefined,
          fulfillmentType,
          paymentMethod,
          notes: orderNotes.trim(),
          idempotencyKey,
          items: cartLines.map((l) => ({ productId: l.product.id, quantity: l.quantity })),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        order?: StorefrontOrderRecord;
        error?: string;
      };
      if (!res.ok || !json.order) {
        throw new Error(json.error || `Order could not be placed (HTTP ${res.status}).`);
      }

      setPlacedOrder(json.order);
      setTrackCode(json.order.orderCode);
      setTrackPhone(custPhone.trim());
      setTrackToken(json.order.trackingToken || '');
      setTrackedOrder(json.order);
      persistLastTrackedRef(json.order.orderCode, json.order.trackingToken || '', custPhone.trim());
      setShowTracker(true);
      setCart({});
      setShowCheckout(false);
      setOrderNotes('');
      await loadStorefront(true);
    } catch (err) {
      setOrderError(err instanceof Error ? err.message : 'Unable to place order.');
    } finally {
      orderLockRef.current = false;
      setOrderBusy(false);
    }
  };

  const handleTrackOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (trackBusy || trackLockRef.current) return;
    setTrackError(null);
    setTrackedOrder(null);
    if (!trackCode.trim() || (!trackToken.trim() && trackPhone.replace(/\D/g, '').length < 4)) {
      setTrackError('Enter your Order Code and at least 4 digits of your phone number.');
      return;
    }

    if (isDraftTestCheckout || (isOwnerPreviewMode && isPreviewTestOrderCode(trackCode))) {
      const localTestOrder = findPreviewTestOrder(slug, trackCode, trackPhone, trackToken);
      if (localTestOrder) {
        setTrackedOrder(localTestOrder);
        return;
      }
      if (isDraftTestCheckout || isPreviewTestOrderCode(trackCode)) {
        setTrackError(
          'Test order not found in this preview session. Place a test order or check the TEST-ORD code and mobile number.'
        );
        return;
      }
    }

    trackLockRef.current = true;
    setTrackBusy(true);
    try {
      const query = trackToken.trim()
        ? `token=${encodeURIComponent(trackToken.trim())}`
        : `phone=${encodeURIComponent(trackPhone.trim())}`;
      const res = await fetch(
        resolveApiRequestUrl(
          `/api/public/store/${encodeURIComponent(slug)}/orders/${encodeURIComponent(trackCode.trim())}?${query}`
        ),
        { cache: 'no-store' }
      );
      const json = (await res.json().catch(() => ({}))) as {
        order?: StorefrontOrderRecord;
        error?: string;
      };
      if (!res.ok || !json.order) throw new Error(json.error || 'Order not found.');
      setTrackedOrder(json.order);
      persistLastTrackedRef(json.order.orderCode, trackToken.trim(), trackPhone.trim());
    } catch (err) {
      setTrackError(err instanceof Error ? err.message : 'Order not found.');
    } finally {
      trackLockRef.current = false;
      setTrackBusy(false);
    }
  };

  const buildOrderTrackingShareUrl = (ord: StorefrontOrderRecord): string => {
    const origin =
      storeUrl
        ? new URL(storeUrl).origin
        : getPublicStorefrontOrigin() || (typeof window !== 'undefined' ? window.location.origin : '');
    const base = `${origin}${buildAppRoutePath('store', slug)}`;
    if (ord.trackingToken) {
      return `${base}?track=${encodeURIComponent(ord.orderCode)}&token=${encodeURIComponent(ord.trackingToken)}`;
    }
    return `${base}?track=${encodeURIComponent(ord.orderCode)}`;
  };

  if (loading) {
    return (
      <div className="min-h-screen vv-page-canvas p-4 sm:p-8" aria-busy="true" aria-label="Loading Mini Storefront">
        <div className="max-w-6xl mx-auto space-y-6">
          <div className="h-16 rounded-2xl vv-skeleton" />
          <div className="h-44 rounded-3xl vv-skeleton" />
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <div key={n} className="h-72 rounded-2xl vv-skeleton" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (unavailableInfo) {
    const b = unavailableInfo.business;
    const waDigits = normalizePhoneForWhatsApp(b.whatsappNumber || b.phone);
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center p-6">
        <div className="vv-surface-3d rounded-3xl max-w-md w-full p-8 text-center space-y-5 border border-amber-300">
          {isSafeImageUrl(b.logoUrl) ? (
            <img
              src={resolveApiAssetUrl(b.logoUrl)}
              alt={b.name}
              referrerPolicy="no-referrer"
              className="w-16 h-16 rounded-2xl object-cover border border-amber-300 mx-auto"
            />
          ) : (
            <div className="w-14 h-14 rounded-2xl bg-amber-100 text-orange-700 flex items-center justify-center mx-auto">
              <Store className="w-7 h-7" />
            </div>
          )}
          <div className="space-y-1.5">
            <h1 className="text-xl font-bold text-[#291D14]">{b.name}</h1>
            <p className="text-sm font-semibold text-orange-700">Store Temporarily Unavailable</p>
            <p className="text-xs text-[#4A321F] leading-relaxed">
              This mini store has temporarily paused online orders. You can still reach the shop directly using the details below.
            </p>
          </div>
          <div className="text-xs text-[#3B2313] bg-[#FFFDF5] border border-amber-200 rounded-2xl p-4 space-y-1.5 text-left">
            {b.ownerName && (
              <div>
                <strong>Shopkeeper:</strong> {b.ownerName}
              </div>
            )}
            {b.openingHours && (
              <div>
                <strong>Hours:</strong> {b.openingHours}
              </div>
            )}
            {b.address && (
              <div>
                <strong>Address:</strong> {b.address}
              </div>
            )}
            {b.phone && (
              <div>
                <strong>Phone:</strong>{' '}
                <a href={`tel:${b.phone}`} className="text-orange-700 font-semibold underline">
                  {b.phone}
                </a>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {waDigits && (
              <a
                href={`https://wa.me/${waDigits}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[42px] text-xs font-semibold bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 whitespace-nowrap"
              >
                <MessageCircle className="w-4 h-4" />
                <span>WhatsApp Shop</span>
              </a>
            )}
            <button
              type="button"
              onClick={() => void loadStorefront(false)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[42px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Check Again</span>
            </button>
            {canSwitchToOwnerPreview && onSwitchToOwnerPreview && (
              <button
                type="button"
                onClick={onSwitchToOwnerPreview}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[42px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300 text-[#291D14] rounded-xl hover:bg-amber-50 whitespace-nowrap"
              >
                <Store className="w-4 h-4 text-orange-600" />
                <span>Open Private Owner Preview</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (errorState || !data) {
    const isNetwork = errorState?.kind === 'network';
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center p-6">
        <div className="vv-surface-3d rounded-3xl max-w-md w-full p-8 text-center space-y-4 border border-amber-300">
          {isNetwork ? (
            <WifiOff className="w-10 h-10 text-orange-600 mx-auto" />
          ) : (
            <Store className="w-10 h-10 text-orange-600 mx-auto" />
          )}
          <h1 className="text-xl font-bold text-[#291D14]">
            {isNetwork ? 'Unable to Reach Store' : 'Store Not Found'}
          </h1>
          <p className="text-sm text-[#4A321F]">
            {errorState?.message || 'This mini store link is not active or does not exist.'}
          </p>
          <button
            type="button"
            onClick={() => void loadStorefront(false)}
            className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[44px] text-sm font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry</span>
          </button>
        </div>
      </div>
    );
  }

  const safeCard = data.card;
  const allowPickup = safeCard?.allowPickup !== false;
  const allowDelivery = safeCard?.allowDelivery !== false;
  const isOwnerPreview = Boolean(previewMode || data.isPreview);
  const openingState = getShopOpeningState(safeCard?.openingHours);
  const shopPhone = safeCard?.contactNumber || data.business.phone;
  const waNumber = normalizePhoneForWhatsApp(safeCard?.whatsappNumber || data.business.whatsappNumber || shopPhone);
  const storeAddress = safeCard?.address || data.business.address || data.business.location;
  const mapsSearchUrl = storeAddress
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${data.business.name} ${storeAddress}`)}`
    : '';
  const shopInitial = (data.business.name || 'S').trim().charAt(0).toUpperCase();
  const safeWebsiteUrl = getSafeExternalHttpUrl(safeCard?.websiteUrl);
  const safeInstagramUrl = getSafeExternalHttpUrl(safeCard?.instagramUrl);
  const safeFacebookUrl = getSafeExternalHttpUrl(safeCard?.facebookUrl);

  const timelineSteps: StorefrontOrderStatus[] =
    trackedOrder?.fulfillmentType === 'delivery'
      ? ORDER_PROGRESS_STEPS_DELIVERY
      : ORDER_PROGRESS_STEPS_PICKUP;

  const detailGallery = detailProduct ? buildProductImageGallery(detailProduct) : [];
  const resolveOrderItemImage = (item: { productId?: string | null; productName: string; imageUrl?: string }) => {
    if (isSafeImageUrl(item.imageUrl)) return resolveApiAssetUrl(item.imageUrl!.trim());
    const matched = data.products.find(
      (p) => (item.productId && p.id === item.productId) || p.name.toLowerCase() === item.productName.toLowerCase()
    );
    const resolved = resolveProductPrimaryImage(matched);
    return isSafeImageUrl(resolved.url) ? resolveApiAssetUrl(resolved.url) : '';
  };

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] overflow-x-hidden pb-28">
      {/* 3-Zone Customer-Only Storefront Top Bar */}
      <header className="vv-warm-header px-3.5 sm:px-8 h-16 flex items-center justify-between gap-3 sticky top-0 z-30">
        <div className="flex items-center gap-2.5 min-w-0">
          {isSafeImageUrl(data.business.logoUrl) && !brokenImages['__logo__'] ? (
            <img
              src={resolveApiAssetUrl(data.business.logoUrl)}
              alt={`${data.business.name} logo`}
              referrerPolicy="no-referrer"
              onError={() => setBrokenImages((prev) => ({ ...prev, __logo__: true }))}
              className="w-9 h-9 rounded-xl object-cover border border-amber-300/80 shrink-0"
            />
          ) : (
            <div className="w-9 h-9 rounded-xl vv-amber-glow text-white font-bold text-sm flex items-center justify-center shrink-0">
              {shopInitial}
            </div>
          )}
          <div className="min-w-0">
            <div className="font-bold text-[#291D14] truncate text-sm sm:text-base leading-tight">
              {data.business.name}
            </div>
            <div className="text-[11px] text-[#7C2D12] truncate">{data.business.businessType}</div>
          </div>
        </div>

        <nav className="hidden md:flex items-center gap-5 text-xs font-semibold text-[#4A321F] shrink-0">
          <button
            type="button"
            onClick={() => {
              setShowTracker(false);
              document.getElementById('vv-store-catalog')?.scrollIntoView({ behavior: 'smooth' });
            }}
            className="hover:text-[#C2410C] whitespace-nowrap"
          >
            Catalogue
          </button>
          <button
            type="button"
            onClick={() => setShowTracker((v) => !v)}
            className="hover:text-[#C2410C] whitespace-nowrap"
          >
            Track Order
          </button>
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowTracker((v) => !v)}
            className="md:hidden inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
          >
            <PackageSearch className="w-3.5 h-3.5 text-orange-600" />
            <span>Track</span>
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadStorefront(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold text-[#3B2313] bg-[#FFFDF4] border border-amber-300/80 rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
            title="Refresh live stock"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setShowCheckout(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-bold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
          >
            <ShoppingCart className="w-3.5 h-3.5" />
            <span>Cart</span>
            <span className="font-mono tabular-nums">({cartItemCount})</span>
          </button>
        </div>
      </header>

      {isOwnerPreview && (
        <div className="bg-[#291D14] text-[#FFFDF5] px-4 sm:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs border-b border-amber-500/40">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="px-2 py-0.5 rounded-md bg-orange-600 text-white font-bold uppercase tracking-wide text-[10px] shrink-0">
              Private Owner Preview
            </span>
            <span className="font-semibold text-amber-200">
              {!safeCard?.isPublished
                ? 'Draft (Hidden from public customers) · Test Checkout Active'
                : safeCard?.isTemporarilyUnavailable
                  ? 'Temporarily Paused · Test Checkout Active'
                  : 'Live Publicly'}
            </span>
            <span className="text-amber-100/80 hidden sm:inline">
              · {isDraftTestCheckout
                ? 'Test orders here simulate checkout without modifying inventory, sales, P&L, or real orders.'
                : 'Previewing your live customer storefront view.'}
            </span>
          </div>
          {onExitStorefront && (
            <button
              type="button"
              onClick={onExitStorefront}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 text-[#291D14] font-semibold hover:bg-white whitespace-nowrap shrink-0"
            >
              <span>Back to Dashboard</span>
            </button>
          )}
        </div>
      )}

      <main className="max-w-6xl mx-auto p-4 sm:p-8 space-y-8">
        {/* Shop Closed / Outside Hours Friendly Notice */}
        {(openingState.isClosedExplicit || openingState.outsideHoursNow) && (
          <div className="bg-amber-50 border border-amber-400 rounded-2xl px-4 py-3 flex items-start gap-2.5 text-xs text-amber-950">
            <AlertCircle className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
            <div>
              <strong>
                {openingState.isClosedExplicit ? 'Shop is Currently Closed' : 'Currently Outside Opening Hours'}
              </strong>{' '}
              ({openingState.label}). You can browse products and submit an order request for confirmation when the shop opens, or call the store directly.
            </div>
          </div>
        )}

        {/* Order Confirmation Banner */}
        {placedOrder && (
          <div
            className={`vv-surface-3d vv-animate-pop rounded-3xl p-6 space-y-3 border ${
              isPreviewTestOrder(placedOrder) ? 'border-amber-500 bg-amber-50/70' : 'border-emerald-500'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className={`flex items-center gap-2 font-bold text-base ${
                    isPreviewTestOrder(placedOrder) ? 'text-[#9A3412]' : 'text-emerald-800'
                  }`}
                >
                  <CheckCircle2
                    className={`w-5 h-5 ${
                      isPreviewTestOrder(placedOrder) ? 'text-orange-600' : 'text-emerald-600'
                    }`}
                  />
                  <span>
                    {isPreviewTestOrder(placedOrder) ? 'Test Order Simulated!' : 'Order Placed!'} Order Code:{' '}
                    {placedOrder.orderCode}
                  </span>
                </div>
                {isPreviewTestOrder(placedOrder) && (
                  <span className="px-2 py-0.5 rounded-md bg-orange-600 text-white text-[10px] font-bold uppercase tracking-wide">
                    Preview Test Order Only
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!isPreviewTestOrder(placedOrder) && (
                  <button
                    type="button"
                    onClick={() => {
                      const url = buildOrderTrackingShareUrl(placedOrder);
                      void navigator.clipboard.writeText(url).then(() => {
                        setCopiedTrackLink(true);
                        setTimeout(() => setCopiedTrackLink(false), 2000);
                      });
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-300 rounded-xl hover:bg-amber-50 whitespace-nowrap"
                  >
                    <Copy className="w-3.5 h-3.5 text-orange-600" />
                    <span>{copiedTrackLink ? 'Copied Tracking Link' : 'Copy Tracking Link'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    downloadOrderSlipPdf(
                      {
                        ...data.business,
                        id: data.card.businessId,
                        ownerId: '',
                        ownerName: data.business.ownerName || '',
                        preferredLanguage: 'en',
                        currency: 'INR',
                        gstRegistered: false,
                      },
                      placedOrder
                    )
                  }
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isPreviewTestOrder(placedOrder) ? 'Download Test Receipt PDF' : 'Download Receipt PDF'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPlacedOrder(null)}
                  className="p-1.5 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
                  aria-label="Dismiss order confirmation"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            {isPreviewTestOrder(placedOrder) && (
              <div className="text-xs text-[#7C2D12] bg-amber-100/80 border border-amber-300 rounded-xl px-3 py-2">
                Simulated Draft Preview checkout only — no live storefront order, stock deduction, sale, P&amp;L entry, or real notification was created.
              </div>
            )}
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {placedOrder.items.map((it) => {
                  const thumbUrl = resolveOrderItemImage(it);
                  const showThumb = thumbUrl && !brokenImages[`ord_item_${it.id}`];
                  return (
                    <div
                      key={it.id}
                      className="inline-flex items-center gap-2 px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl text-xs"
                    >
                      {showThumb ? (
                        <img
                          src={thumbUrl}
                          alt={it.productName}
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setBrokenImages((prev) => ({ ...prev, [`ord_item_${it.id}`]: true }))
                          }
                          className="w-7 h-7 rounded-md object-cover border border-amber-200 shrink-0"
                        />
                      ) : (
                        <div className="w-7 h-7 rounded-md bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                          <Package className="w-3.5 h-3.5 text-amber-700/60" />
                        </div>
                      )}
                      <span className="font-medium text-[#291D14]">
                        {it.productName} × {it.quantity} {it.unit}
                      </span>
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-[#4A321F]">
                Subtotal ₹{(placedOrder.subtotalAmount ?? placedOrder.totalAmount).toLocaleString('en-IN')}
                {placedOrder.deliveryFee ? ` + Delivery ₹${placedOrder.deliveryFee.toLocaleString('en-IN')}` : ''} ={' '}
                <strong className="font-mono tabular-nums">₹{placedOrder.totalAmount.toLocaleString('en-IN')}</strong> ·{' '}
                {placedOrder.paymentMethod.replace(/_/g, ' ')}. Keep order code{' '}
                <strong className="font-mono">{placedOrder.orderCode}</strong> to track updates.
              </p>
            </div>
          </div>
        )}

        {/* Order Tracker Panel */}
        {showTracker && (
          <div className="vv-surface-3d vv-animate-pop rounded-3xl p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-bold text-[#291D14] flex items-center gap-2">
                <PackageSearch className="w-4 h-4 text-orange-600" />
                <span>{isDraftTestCheckout ? 'Track Your Order / Preview Test Orders' : 'Track Your Order Status'}</span>
              </h2>
              <button
                type="button"
                onClick={() => setShowTracker(false)}
                className="text-xs font-semibold text-[#6E4E37] hover:text-[#291D14]"
              >
                Close
              </button>
            </div>
            {isDraftTestCheckout && previewTestOrders.length > 0 && (
              <div className="p-3 bg-amber-50 border border-amber-300/80 rounded-2xl text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#7C2D12]">
                    Session Test Orders ({previewTestOrders.length}) — Isolated to Preview Only
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      clearPreviewTestOrders(slug);
                      setPreviewTestOrders([]);
                      if (trackedOrder && isPreviewTestOrder(trackedOrder)) setTrackedOrder(null);
                      if (placedOrder && isPreviewTestOrder(placedOrder)) setPlacedOrder(null);
                    }}
                    className="text-[11px] font-semibold text-red-700 hover:underline"
                  >
                    Clear Test Orders
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {previewTestOrders.map((testOrd) => (
                    <button
                      key={testOrd.id}
                      type="button"
                      onClick={() => {
                        setTrackCode(testOrd.orderCode);
                        setTrackPhone(testOrd.customerPhone);
                        setTrackToken(testOrd.trackingToken || '');
                        setTrackError(null);
                        setTrackedOrder(testOrd);
                      }}
                      className={`px-2.5 py-1.5 rounded-lg border font-mono text-[11px] font-semibold ${
                        trackedOrder?.id === testOrd.id
                          ? 'vv-amber-glow text-white border-transparent'
                          : 'bg-[#FFFDF5] border-amber-300 text-[#291D14] hover:bg-amber-100'
                      }`}
                    >
                      {testOrd.orderCode} · ₹{testOrd.totalAmount.toLocaleString('en-IN')}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <form onSubmit={handleTrackOrder} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                required
                value={trackCode}
                onChange={(e) => setTrackCode(e.target.value)}
                placeholder={isDraftTestCheckout ? 'Test Code (e.g. TEST-ORD-123456)' : 'Order Code (e.g. ORD-4821)'}
                className="px-3.5 py-2 min-h-[42px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
              <input
                type="tel"
                value={trackPhone}
                onChange={(e) => {
                  setTrackPhone(e.target.value);
                  setTrackToken('');
                }}
                placeholder="Your Mobile Number (last 4+ digits)"
                className="px-3.5 py-2 min-h-[42px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
              <button
                type="submit"
                disabled={trackBusy}
                className="px-4 py-2 min-h-[42px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap"
              >
                {trackBusy ? 'Checking...' : 'Check Order Status'}
              </button>
            </form>
            {trackError && <div className="text-xs text-red-700">{trackError}</div>}
            {trackedOrder && (
              <div className="p-4 bg-[#FFFDF5] border border-amber-300/80 rounded-2xl text-xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-sm text-[#291D14]">{trackedOrder.orderCode}</span>
                    {isPreviewTestOrder(trackedOrder) && (
                      <span className="px-2 py-0.5 rounded-md bg-orange-600 text-white text-[10px] font-bold uppercase">
                        Preview Test Order
                      </span>
                    )}
                    <span className="text-[#6E4E37]">
                      · {new Date(trackedOrder.createdAt).toLocaleString('en-IN')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`font-bold uppercase ${
                        trackedOrder.status === 'delivered' || trackedOrder.status === 'completed'
                          ? 'text-emerald-700'
                          : 'text-orange-700'
                      }`}
                    >
                      {getOrderStepLabel(trackedOrder.status, trackedOrder.fulfillmentType)}
                    </span>
                    {!isPreviewTestOrder(trackedOrder) && (
                      <button
                        type="button"
                        disabled={trackBusy}
                        onClick={() =>
                          void fetchTrackedOrderStatus(
                            trackedOrder.orderCode || trackCode,
                            trackedOrder.trackingToken || trackToken,
                            trackPhone,
                            { silent: false }
                          )
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-100/80 hover:bg-amber-200 text-[#7C2D12] font-semibold text-[11px] disabled:opacity-60"
                        title="Refresh live order status"
                      >
                        <RefreshCw className={`w-3 h-3 ${trackBusy ? 'animate-spin' : ''}`} />
                        <span>Refresh</span>
                      </button>
                    )}
                  </div>
                </div>

                {trackedOrder.status === 'out_for_delivery' && (
                  <div className="p-3 bg-amber-50 border border-orange-300 rounded-xl text-[#7C2D12] font-semibold flex items-center gap-2">
                    <Truck className="w-4 h-4 text-orange-600 shrink-0" />
                    <div>
                      <div>Your order is out for delivery!</div>
                      <div className="text-[11px] font-normal text-[#6E4E37]">
                        Last updated {new Date(trackedOrder.updatedAt).toLocaleString('en-IN')}
                      </div>
                    </div>
                  </div>
                )}

                {(trackedOrder.status === 'delivered' || Boolean(trackedOrder.deliveredAt)) && (
                  <div className="p-3 bg-emerald-50 border border-emerald-300 rounded-xl text-emerald-900 font-semibold flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                    <div>
                      <div>Your order has been successfully delivered!</div>
                      <div className="text-[11px] font-normal text-emerald-800">
                        Status: Delivered ·{' '}
                        {new Date(trackedOrder.deliveredAt || trackedOrder.updatedAt).toLocaleString('en-IN')}
                      </div>
                    </div>
                  </div>
                )}

                {/* Timeline Stepper */}
                {trackedOrder.status === 'rejected' || trackedOrder.status === 'cancelled' ? (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-800 font-medium">
                    Order {trackedOrder.status === 'rejected' ? 'Rejected' : 'Cancelled'}
                    {trackedOrder.statusHistory && trackedOrder.statusHistory.length > 0
                      ? `: ${trackedOrder.statusHistory[trackedOrder.statusHistory.length - 1]?.note || ''}`
                      : ''}
                  </div>
                ) : (
                  <div
                    className={`grid grid-cols-2 ${
                      trackedOrder.fulfillmentType === 'delivery' ? 'sm:grid-cols-6' : 'sm:grid-cols-5'
                    } gap-2`}
                  >
                    {timelineSteps.map((step, idx) => {
                      const effectiveStatus =
                        trackedOrder.fulfillmentType === 'delivery' && trackedOrder.status === 'completed'
                          ? 'delivered'
                          : trackedOrder.status;
                      const activeIdx = timelineSteps.indexOf(effectiveStatus);
                      const reached = activeIdx >= idx;
                      return (
                        <div
                          key={step}
                          className={`p-2 rounded-xl border text-[11px] font-semibold ${
                            reached
                              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                              : 'bg-stone-50 border-stone-200 text-stone-400'
                          }`}
                        >
                          {idx + 1}. {getOrderStepLabel(step, trackedOrder.fulfillmentType)}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="space-y-1.5">
                  {trackedOrder.items.map((it, idx) => {
                    const thumbUrl = resolveOrderItemImage(it);
                    const key = `trk_${it.id || idx}`;
                    const showThumb = thumbUrl && !brokenImages[key];
                    return (
                      <div
                        key={it.id || `${it.productName}-${idx}`}
                        className="flex items-center justify-between gap-2 text-[#5C4328] py-1"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {showThumb ? (
                            <img
                              src={thumbUrl}
                              alt={it.productName}
                              referrerPolicy="no-referrer"
                              onError={() => setBrokenImages((prev) => ({ ...prev, [key]: true }))}
                              className="w-8 h-8 rounded-lg object-cover border border-amber-200 shrink-0"
                            />
                          ) : (
                            <div className="w-8 h-8 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                              <Package className="w-3.5 h-3.5 text-amber-700/60" />
                            </div>
                          )}
                          <span className="truncate font-medium text-[#291D14]">
                            {it.productName} × {it.quantity} {it.unit}
                          </span>
                        </div>
                        <span className="font-mono font-semibold text-[#291D14] tabular-nums shrink-0">
                          ₹{it.lineTotal.toLocaleString('en-IN')}
                        </span>
                      </div>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-amber-200/60">
                  <div className="font-mono font-bold text-[#C2410C] tabular-nums">
                    Total: ₹{trackedOrder.totalAmount.toLocaleString('en-IN')}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      downloadOrderSlipPdf(
                        {
                          ...data.business,
                          id: data.card.businessId,
                          ownerId: '',
                          ownerName: data.business.ownerName || '',
                          preferredLanguage: 'en',
                          currency: 'INR',
                          gstRegistered: false,
                        },
                        trackedOrder
                      )
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-950 font-semibold rounded-lg"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save Receipt PDF</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Store Hero Digital Business Card */}
        <section className="vv-golden-banner rounded-3xl overflow-hidden">
          {isSafeImageUrl(data.card.coverImageUrl) && !brokenImages['__cover__'] && (
            <div className="w-full h-40 sm:h-52 border-b border-amber-300/70 bg-amber-100/60 overflow-hidden">
              <img
                src={resolveApiAssetUrl(data.card.coverImageUrl)}
                alt={`${data.business.name} banner`}
                referrerPolicy="no-referrer"
                onError={() => setBrokenImages((prev) => ({ ...prev, __cover__: true }))}
                className="w-full h-full object-cover"
              />
            </div>
          )}
          <div className="p-6 sm:p-8 grid grid-cols-1 md:grid-cols-12 gap-6 items-center">
          <div className="md:col-span-8 space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs font-bold uppercase tracking-wide text-[#9A3412]">
              <span>{data.business.businessType}</span>
              <span>·</span>
              <span className={openingState.isClosedExplicit ? 'text-red-700' : 'text-emerald-800'}>
                {openingState.isClosedExplicit ? 'Closed' : 'Accepting Orders'}
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold text-[#291D14]">{data.business.name}</h1>
            {data.card.tagline && <p className="text-base text-[#7C2D12] font-semibold">{data.card.tagline}</p>}
            {data.card.description && <p className="text-sm text-[#4A321F] leading-relaxed">{data.card.description}</p>}
            <div className="pt-2 flex flex-wrap gap-x-5 gap-y-2 text-xs text-[#3B2313]">
              {(data.card.shopkeeperName || data.business.ownerName) && (
                <span className="inline-flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5 text-orange-600" />
                  {data.card.shopkeeperName || data.business.ownerName}
                </span>
              )}
              {data.card.openingHours && (
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-orange-600" />
                  {data.card.openingHours}
                </span>
              )}
              {storeAddress && (
                <a
                  href={mapsSearchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 hover:text-[#C2410C] underline-offset-2 hover:underline"
                >
                  <MapPin className="w-3.5 h-3.5 text-orange-600" />
                  <span>{storeAddress}</span>
                </a>
              )}
              {shopPhone && (
                <a
                  href={`tel:${shopPhone}`}
                  className="inline-flex items-center gap-1.5 font-semibold hover:text-[#C2410C]"
                >
                  <Phone className="w-3.5 h-3.5 text-orange-600" />
                  <span>{shopPhone}</span>
                </a>
              )}
            </div>

            <div className="pt-2 flex flex-wrap items-center gap-2.5">
              {waNumber && (
                <a
                  href={`https://wa.me/${waNumber}?text=${encodeURIComponent(
                    `Hello ${data.business.name}, I visited your Mini Store.`
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 whitespace-nowrap"
                >
                  <MessageCircle className="w-3.5 h-3.5" />
                  <span>Chat on WhatsApp</span>
                </a>
              )}
              {safeWebsiteUrl && (
                <a
                  href={safeWebsiteUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-amber-50 whitespace-nowrap"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-orange-600" />
                  <span>Website / Map</span>
                </a>
              )}
              {safeInstagramUrl && (
                <a
                  href={safeInstagramUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-amber-50 whitespace-nowrap"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-orange-600" />
                  <span>Instagram</span>
                </a>
              )}
              {safeFacebookUrl && (
                <a
                  href={safeFacebookUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-amber-50 whitespace-nowrap"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-orange-600" />
                  <span>Facebook</span>
                </a>
              )}
            </div>
          </div>

          <div className="md:col-span-4 flex flex-col items-center justify-center bg-[#FFFDF5] border border-amber-300/80 rounded-2xl p-4 text-[#291D14] shadow-sm">
            {qrDataUrl && storeUrl ? (
              <>
                <img src={qrDataUrl} alt="Storefront QR Code" className="w-36 h-36" />
                <div className="text-[11px] font-semibold text-[#6E4E37] mt-2 text-center">
                  Scan to share this Mini Store
                </div>
                <button
                  type="button"
                  onClick={() => void navigator.clipboard.writeText(storeUrl)}
                  className="mt-1 text-[11px] font-semibold text-[#C2410C] hover:underline"
                >
                  Copy Store Link
                </button>
              </>
            ) : (
              <>
                <QrCode className="w-16 h-16 text-amber-700/70" />
                <div className="text-[11px] font-semibold text-[#6E4E37] mt-2 text-center">
                  Your public storefront URL will be available after production deployment.
                </div>
              </>
            )}
          </div>
          </div>
        </section>

        {/* Product Catalogue */}
        <section id="vv-store-catalog" className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-bold text-[#291D14] flex items-center gap-2">
              <ShoppingBag className="w-5 h-5 text-orange-600" />
              <span>Store Catalogue</span>
            </h2>
            <span className="text-xs font-medium text-[#6E4E37] tabular-nums">
              Showing {filteredProducts.length} of {allStoreProducts.length} item{allStoreProducts.length === 1 ? '' : 's'}
            </span>
          </div>

          {allStoreProducts.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-col md:flex-row gap-3">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-[#8A6743] absolute left-3.5 top-3" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Search products, brands, or categories..."
                    aria-label="Search store catalogue"
                    className="w-full pl-9 pr-9 py-2 min-h-[42px] text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm('')}
                      aria-label="Clear product search"
                      className="absolute right-2.5 top-2.5 p-1 rounded-md text-[#8A6743] hover:text-[#291D14] hover:bg-amber-100"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[42px] bg-[#FFFDF5] border border-amber-300/80 rounded-xl text-xs">
                    <ArrowUpDown className="w-3.5 h-3.5 text-orange-600" />
                    <select
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value as 'featured' | 'price_asc' | 'price_desc')}
                      aria-label="Sort products"
                      className="bg-transparent focus:outline-none font-medium text-[#291D14]"
                    >
                      <option value="featured">Sort: Featured</option>
                      <option value="price_asc">Price: Low to High</option>
                      <option value="price_desc">Price: High to Low</option>
                    </select>
                  </div>
                  <label className="inline-flex items-center gap-2 px-3 py-2 min-h-[42px] bg-[#FFFDF5] border border-amber-300/80 rounded-xl text-xs font-semibold text-[#3B2313] cursor-pointer whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={inStockOnly}
                      onChange={(e) => setInStockOnly(e.target.checked)}
                    />
                    <span>In-stock only</span>
                  </label>
                </div>
              </div>

              {categories.length > 2 && (
                <div className="flex flex-wrap gap-2">
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setSelectedCategory(cat)}
                      className={`px-3.5 py-2 min-h-[38px] text-xs font-semibold rounded-xl border whitespace-nowrap ${
                        selectedCategory === cat
                          ? 'vv-amber-glow text-white border-transparent'
                          : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F] hover:bg-amber-50'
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
            <div className="vv-surface-3d rounded-2xl p-10 text-center space-y-3">
              <Package className="w-8 h-8 text-orange-600 mx-auto" />
              <div className="text-sm font-semibold text-[#291D14]">
                {allStoreProducts.length === 0 ? 'No Products Listed Yet' : 'No Matching Products'}
              </div>
              <p className="text-xs text-[#6E4E37]">
                {allStoreProducts.length === 0
                  ? 'This shop has not published products to its Mini Store yet. Please check back soon or call the shop.'
                  : 'Try clearing your search or category filter to view more items.'}
              </p>
              {allStoreProducts.length > 0 && (searchTerm || selectedCategory !== 'All' || inStockOnly) && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchTerm('');
                    setSelectedCategory('All');
                    setInStockOnly(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300 text-[#9A3412] rounded-xl hover:bg-amber-50"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Clear Filters</span>
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {filteredProducts.map((prod) => {
                const qtyInCart = cart[prod.id] || 0;
                const isOutOfStock = !prod.inStock || prod.availableStock <= 0;
                const isOrderingPaused = prod.availableForOrdering === false;
                const canOrder = !isOutOfStock && !isOrderingPaused;
                const resolvedImg = resolveProductPrimaryImage(prod);
                const hasImg = isSafeImageUrl(resolvedImg.url) && !brokenImages[prod.id];
                const discountPct =
                  prod.originalPrice && prod.originalPrice > prod.sellingPrice
                    ? Math.round(((prod.originalPrice - prod.sellingPrice) / prod.originalPrice) * 100)
                    : 0;

                return (
                  <div
                    key={prod.id}
                    className={`vv-surface-3d rounded-2xl overflow-hidden flex flex-col justify-between border border-amber-200/80 ${
                      isOutOfStock ? 'opacity-80' : ''
                    }`}
                  >
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          setDetailProduct(prod);
                          setDetailImageIdx(0);
                        }}
                        className="w-full block text-left group focus:outline-none"
                      >
                        <div className="aspect-[4/3] w-full bg-gradient-to-br from-amber-50 to-orange-100/70 overflow-hidden relative border-b border-amber-200/60">
                          {hasImg ? (
                            <>
                              <img
                                src={resolveApiAssetUrl(resolvedImg.url)}
                                alt={prod.name}
                                loading="lazy"
                                decoding="async"
                                referrerPolicy="no-referrer"
                                onError={() => setBrokenImages((prev) => ({ ...prev, [prod.id]: true }))}
                                className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                              />
                              {(resolvedImg.source === 'library' || resolvedImg.source === 'ai_illustration') && (
                                <span className="absolute bottom-2 left-2 px-2 py-0.5 text-[10px] font-medium bg-[#FFFDF5]/90 border border-amber-300/80 text-[#6E4E37] rounded-md">
                                  Illustrative preview
                                </span>
                              )}
                            </>
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-amber-800/60">
                              <Package className="w-9 h-9" />
                              <span className="text-[11px] font-medium">{prod.category}</span>
                            </div>
                          )}
                        </div>
                      </button>

                      <div className="p-4 space-y-2">
                        <div className="text-[11px] font-medium text-[#7C2D12] truncate">
                          {prod.brand ? `${prod.brand} · ` : ''}
                          {prod.category}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setDetailProduct(prod);
                            setDetailImageIdx(0);
                          }}
                          className="text-left block font-bold text-[#291D14] hover:text-[#C2410C] text-base leading-snug line-clamp-2"
                        >
                          {prod.name}
                        </button>
                        {prod.description && (
                          <p className="text-xs text-[#4A321F] line-clamp-2">{prod.description}</p>
                        )}
                        <div className="flex items-baseline justify-between pt-1">
                          <div className="flex items-baseline gap-2">
                            <span className="font-mono font-bold text-lg text-[#C2410C] tabular-nums">
                              ₹{prod.sellingPrice.toLocaleString('en-IN')}
                            </span>
                            {prod.originalPrice && prod.originalPrice > prod.sellingPrice && (
                              <span className="font-mono text-xs text-stone-400 line-through tabular-nums">
                                ₹{prod.originalPrice.toLocaleString('en-IN')}
                              </span>
                            )}
                            {discountPct > 0 && (
                              <span className="text-[11px] font-bold text-emerald-700">{discountPct}% OFF</span>
                            )}
                          </div>
                          <span className="text-[11px] text-[#6E4E37]">per {prod.unit}</span>
                        </div>
                        <div
                          className={`text-[11px] font-semibold tabular-nums ${
                            isOutOfStock
                              ? 'text-red-700'
                              : isOrderingPaused
                                ? 'text-amber-800'
                                : 'text-emerald-700'
                          }`}
                        >
                          {isOutOfStock
                            ? 'Out of Stock'
                            : isOrderingPaused
                              ? 'Available in Store Only (Online ordering paused)'
                              : `${prod.availableStock} ${prod.unit} in stock`}
                        </div>
                      </div>
                    </div>

                    <div className="p-4 pt-2 border-t border-amber-200/60">
                      {!canOrder ? (
                        <button
                          type="button"
                          disabled
                          className="w-full py-2 min-h-[40px] text-xs font-semibold bg-stone-200 text-stone-600 rounded-xl cursor-not-allowed"
                        >
                          {isOutOfStock ? 'Out of Stock' : 'In-Store Only'}
                        </button>
                      ) : qtyInCart <= 0 ? (
                        <button
                          type="button"
                          onClick={() => setProductCartQty(prod.id, 1, prod.availableStock, prod.name)}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[42px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add to Cart</span>
                        </button>
                      ) : (
                        <div className="w-full flex items-center justify-between gap-2 bg-amber-100/80 border border-amber-300 rounded-xl px-2 py-1">
                          <button
                            type="button"
                            onClick={() => setProductCartQty(prod.id, qtyInCart - 1, prod.availableStock)}
                            className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center bg-[#FFFDF5] rounded-lg text-[#291D14]"
                            aria-label="Decrease quantity"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <span className="font-mono font-bold text-xs text-[#291D14] tabular-nums">
                            {qtyInCart} {prod.unit}
                          </span>
                          <button
                            type="button"
                            disabled={qtyInCart >= prod.availableStock}
                            onClick={() =>
                              setProductCartQty(prod.id, qtyInCart + 1, prod.availableStock, prod.name)
                            }
                            className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center bg-[#FFFDF5] rounded-lg text-[#291D14] disabled:opacity-40"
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
        </section>
      </main>

      {cartToast && !showCheckout && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-1/2 -translate-x-1/2 z-40 px-4 py-2 rounded-xl bg-[#291D14] text-[#FFFDF5] text-xs font-semibold shadow-lg flex items-center gap-2 vv-animate-pop whitespace-nowrap"
        >
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span>{cartToast}</span>
        </div>
      )}

      {/* Sticky Bottom Cart Bar */}
      {cartLines.length > 0 && !showCheckout && (
        <div className="fixed bottom-4 left-4 right-4 z-40 max-w-2xl mx-auto vv-animate-pop">
          <div className="vv-amber-glow text-white rounded-2xl px-4 py-3 shadow-xl flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <ShoppingCart className="w-5 h-5 shrink-0" />
              <div className="text-xs sm:text-sm font-bold truncate tabular-nums">
                {cartLines.length} item{cartLines.length > 1 ? 's' : ''} ({cartItemCount} qty) · ₹
                {cartSubtotal.toLocaleString('en-IN')}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowCheckout(true)}
              className="px-4 py-2 min-h-[40px] bg-[#FFFDF5] text-[#9A3412] font-bold text-xs rounded-xl shrink-0 whitespace-nowrap"
            >
              {isDraftTestCheckout ? 'Review Cart & Test Checkout' : 'Review Cart & Checkout'}
            </button>
          </div>
        </div>
      )}

      {/* Product Detail Modal */}
      {detailProduct && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={detailProduct.name}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDetailProduct(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#291D14]/50 backdrop-blur-xs"
        >
          <div className="vv-surface-3d vv-animate-modal rounded-3xl max-w-xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
              <div className="text-xs font-bold text-[#9A3412] truncate">
                {detailProduct.brand ? `${detailProduct.brand} · ` : ''}
                {detailProduct.category}
              </div>
              <button
                type="button"
                onClick={() => setDetailProduct(null)}
                className="p-1.5 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
                aria-label="Close product detail"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div className="relative aspect-[4/3] w-full rounded-2xl overflow-hidden bg-amber-50 border border-amber-200 flex items-center justify-center">
                {detailGallery[detailImageIdx] ? (
                  <>
                    <img
                      src={resolveApiAssetUrl(detailGallery[detailImageIdx])}
                      alt={detailProduct.name}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                    {detailImageIdx === 0 &&
                      (() => {
                        const resolvedDetail = resolveProductPrimaryImage(detailProduct);
                        return (
                          resolvedDetail.source === 'library' || resolvedDetail.source === 'ai_illustration'
                        );
                      })() && (
                        <span className="absolute bottom-2.5 left-2.5 px-2.5 py-1 text-[10px] font-medium bg-[#FFFDF5]/95 border border-amber-300 text-[#6E4E37] rounded-lg">
                          Illustrative preview
                        </span>
                      )}
                  </>
                ) : (
                  <Package className="w-12 h-12 text-amber-700/50" />
                )}
              </div>

              {detailGallery.length > 1 && (
                <div className="flex flex-wrap gap-2">
                  {detailGallery.map((imgUrl, idx) => (
                    <button
                      key={`${imgUrl}-${idx}`}
                      type="button"
                      onClick={() => setDetailImageIdx(idx)}
                      className={`w-14 h-14 rounded-xl overflow-hidden border-2 ${
                        detailImageIdx === idx ? 'border-orange-600' : 'border-amber-200'
                      }`}
                    >
                      <img src={resolveApiAssetUrl(imgUrl)} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    </button>
                  ))}
                </div>
              )}

              <div className="space-y-1">
                <h3 className="text-xl font-bold text-[#291D14]">{detailProduct.name}</h3>
                {detailProduct.description && (
                  <p className="text-xs text-[#4A321F] leading-relaxed">{detailProduct.description}</p>
                )}
              </div>

              <div className="flex items-baseline justify-between pt-2 border-t border-amber-200/60">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono font-bold text-2xl text-[#C2410C] tabular-nums">
                    ₹{detailProduct.sellingPrice.toLocaleString('en-IN')}
                  </span>
                  {detailProduct.originalPrice && detailProduct.originalPrice > detailProduct.sellingPrice && (
                    <span className="font-mono text-sm text-stone-400 line-through tabular-nums">
                      ₹{detailProduct.originalPrice.toLocaleString('en-IN')}
                    </span>
                  )}
                  <span className="text-xs text-[#6E4E37]">/ {detailProduct.unit}</span>
                </div>
                <span className="text-xs font-semibold text-emerald-700 tabular-nums">
                  {detailProduct.inStock && detailProduct.availableStock > 0
                    ? `${detailProduct.availableStock} ${detailProduct.unit} left`
                    : 'Out of stock'}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              {detailProduct.inStock &&
              detailProduct.availableStock > 0 &&
              detailProduct.availableForOrdering !== false ? (
                <button
                  type="button"
                  onClick={() => {
                    const current = cart[detailProduct.id] || 0;
                    setProductCartQty(
                      detailProduct.id,
                      Math.max(1, current + 1),
                      detailProduct.availableStock,
                      detailProduct.name
                    );
                    setDetailProduct(null);
                  }}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 min-h-[42px] text-xs font-bold text-white vv-amber-glow rounded-xl"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add to Cart</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled
                  className="px-5 py-2.5 min-h-[42px] text-xs font-semibold bg-stone-200 text-stone-600 rounded-xl cursor-not-allowed"
                >
                  Currently Unavailable for Ordering
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Cart & Checkout Modal */}
      {showCheckout && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={isDraftTestCheckout ? 'Your Cart & Preview Test Checkout' : 'Your Cart & Checkout'}
          onClick={(e) => {
            if (e.target === e.currentTarget && !orderBusy) setShowCheckout(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#291D14]/45 backdrop-blur-xs"
        >
          <div className="vv-surface-3d vv-animate-modal rounded-3xl max-w-lg w-full max-h-[92vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg font-bold text-[#291D14]">
                  {isDraftTestCheckout ? 'Test Checkout (Draft Preview)' : 'Your Cart & Checkout'}
                </h3>
                {isDraftTestCheckout && (
                  <span className="px-2 py-0.5 rounded-md bg-orange-600 text-white text-[10px] font-bold uppercase">
                    Simulation
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={orderBusy}
                onClick={() => setShowCheckout(false)}
                className="p-1.5 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
                aria-label="Close checkout"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isDraftTestCheckout && (
              <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-[#7C2D12]">
                <strong>Draft Preview Test Checkout:</strong> Use this form to verify your storefront cart, delivery fee, and confirmation flow. Submitting creates a simulated <span className="font-mono font-semibold">TEST-ORD</span> receipt only — real orders, inventory stock, ledger, P&amp;L, and customer notifications remain untouched.
              </div>
            )}

            {orderError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{orderError}</div>
            )}

            {cartLines.length === 0 ? (
              <div className="py-8 text-center text-xs text-[#6E4E37] space-y-2">
                <ShoppingCart className="w-7 h-7 mx-auto text-orange-600" />
                <p>Your cart is empty. Add items from the catalogue to place an order.</p>
              </div>
            ) : (
              <>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {cartLines.map((l) => {
                    const resolvedCartImg = resolveProductPrimaryImage(l.product);
                    const showCartThumb =
                      isSafeImageUrl(resolvedCartImg.url) && !brokenImages[`cart_${l.product.id}`];
                    return (
                    <div
                      key={l.product.id}
                      className="flex items-center justify-between gap-2 p-2.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl text-xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {showCartThumb ? (
                          <img
                            src={resolveApiAssetUrl(resolvedCartImg.url)}
                            alt={l.product.name}
                            referrerPolicy="no-referrer"
                            onError={() =>
                              setBrokenImages((prev) => ({ ...prev, [`cart_${l.product.id}`]: true }))
                            }
                            className="w-10 h-10 rounded-lg object-cover border border-amber-200 shrink-0"
                          />
                        ) : (
                          <div className="w-10 h-10 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                            <Package className="w-4 h-4 text-amber-700/60" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-[#291D14] truncate">{l.product.name}</div>
                          <div className="text-[#6E4E37] tabular-nums">
                            {l.quantity} {l.product.unit} × ₹{l.product.sellingPrice}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <div className="inline-flex items-center gap-1 border border-amber-300 rounded-lg px-1 py-0.5">
                          <button
                            type="button"
                            aria-label={`Decrease quantity for ${l.product.name}`}
                            onClick={() =>
                              setProductCartQty(l.product.id, l.quantity - 1, l.product.availableStock)
                            }
                            className="p-1.5 min-w-[30px] min-h-[30px] inline-flex items-center justify-center text-[#291D14] hover:bg-amber-100 rounded"
                          >
                            <Minus className="w-3 h-3" />
                          </button>
                          <span className="font-mono font-bold px-1 tabular-nums">{l.quantity}</span>
                          <button
                            type="button"
                            aria-label={`Increase quantity for ${l.product.name}`}
                            disabled={l.quantity >= l.product.availableStock}
                            onClick={() =>
                              setProductCartQty(l.product.id, l.quantity + 1, l.product.availableStock)
                            }
                            className="p-1.5 min-w-[30px] min-h-[30px] inline-flex items-center justify-center text-[#291D14] hover:bg-amber-100 rounded disabled:opacity-40"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        </div>
                        <span className="font-mono font-bold text-[#291D14] tabular-nums">
                          ₹{l.lineTotal.toLocaleString('en-IN')}
                        </span>
                        <button
                          type="button"
                          aria-label={`Remove ${l.product.name}`}
                          onClick={() => setProductCartQty(l.product.id, 0, l.product.availableStock)}
                          className="p-1.5 min-w-[32px] min-h-[32px] inline-flex items-center justify-center text-red-600 hover:bg-red-50 rounded"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>

                <form onSubmit={handlePlaceOrder} className="space-y-3 text-xs">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block font-medium text-[#5C4328] mb-1">Full Name *</label>
                      <input
                        type="text"
                        required
                        value={custName}
                        onChange={(e) => setCustName(e.target.value)}
                        placeholder="Ramesh Patil"
                        className="w-full px-3 py-2 min-h-[42px] bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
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
                        className="w-full px-3 py-2 min-h-[42px] bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block font-medium text-[#5C4328] mb-1">Email (Optional)</label>
                    <input
                      type="email"
                      value={custEmail}
                      onChange={(e) => setCustEmail(e.target.value)}
                      placeholder="customer@example.com"
                      className="w-full px-3 py-2 min-h-[42px] bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                    />
                  </div>

                  {(allowPickup || allowDelivery) && (
                    <div className="space-y-1">
                      <label className="block font-medium text-[#5C4328]">Fulfillment Method</label>
                      <div className="grid grid-cols-2 gap-2">
                        {allowPickup && (
                          <button
                            type="button"
                            onClick={() => selectFulfillmentType('pickup')}
                            className={`flex items-center justify-center gap-1.5 py-2.5 min-h-[42px] px-2 rounded-xl border font-semibold ${
                              fulfillmentType === 'pickup'
                                ? 'vv-amber-glow text-white border-transparent'
                                : 'bg-[#FFFDF5] border-amber-300/80 text-[#3B2313]'
                            }`}
                          >
                            <ShoppingBag className="w-3.5 h-3.5 shrink-0" />
                            <span>Store Pickup</span>
                          </button>
                        )}
                        {allowDelivery && (
                          <button
                            type="button"
                            onClick={() => selectFulfillmentType('delivery')}
                            className={`flex items-center justify-center gap-1.5 py-2.5 min-h-[42px] px-2 rounded-xl border font-semibold ${
                              fulfillmentType === 'delivery'
                                ? 'vv-amber-glow text-white border-transparent'
                                : 'bg-[#FFFDF5] border-amber-300/80 text-[#3B2313]'
                            }`}
                          >
                            <Truck className="w-3.5 h-3.5 shrink-0" />
                            <span>Home Delivery</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {fulfillmentType === 'delivery' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block font-medium text-[#5C4328] mb-1">Delivery Address *</label>
                        <input
                          type="text"
                          required
                          value={custAddress}
                          onChange={(e) => setCustAddress(e.target.value)}
                          placeholder="Flat / House No., Street"
                          className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                        />
                      </div>
                      <div>
                        <label className="block font-medium text-[#5C4328] mb-1">Nearby Landmark</label>
                        <input
                          type="text"
                          value={custLandmark}
                          onChange={(e) => setCustLandmark(e.target.value)}
                          placeholder="Near Temple / Bus Stop"
                          className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label className="block font-medium text-[#5C4328]">Payment Option</label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {fulfillmentType === 'pickup' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setPaymentMethod('pay_at_store')}
                            className={`py-2 px-3 rounded-xl border font-semibold text-left ${
                              paymentMethod === 'pay_at_store'
                                ? 'border-orange-600 bg-amber-50 text-[#9A3412]'
                                : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F]'
                            }`}
                          >
                            Pay at Store (Cash / UPI)
                          </button>
                          <button
                            type="button"
                            onClick={() => setPaymentMethod('cash_on_pickup')}
                            className={`py-2 px-3 rounded-xl border font-semibold text-left ${
                              paymentMethod === 'cash_on_pickup'
                                ? 'border-orange-600 bg-amber-50 text-[#9A3412]'
                                : 'bg-[#FFFDF5] border-amber-300/80 text-[#4A321F]'
                            }`}
                          >
                            Cash on Pickup
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setPaymentMethod('cash_on_delivery')}
                          className="py-2 px-3 rounded-xl border border-orange-600 bg-amber-50 text-[#9A3412] font-semibold text-left"
                        >
                          Cash on Delivery (COD)
                        </button>
                      )}
                      {!data.onlinePaymentConfigured && (
                        <div className="py-2 px-3 rounded-xl border border-stone-200 bg-stone-100 text-stone-500 text-[11px] flex items-center">
                          Online Payment (Gateway not configured)
                        </div>
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="block font-medium text-[#5C4328] mb-1">Order Notes (Optional)</label>
                    <input
                      type="text"
                      value={orderNotes}
                      onChange={(e) => setOrderNotes(e.target.value)}
                      placeholder="e.g., Pack items separately, call on arrival"
                      className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                    />
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs text-[#4A321F] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={saveDetailsDevice}
                      onChange={(e) => setSaveDetailsDevice(e.target.checked)}
                    />
                    <span>Save my details on this device for faster checkout</span>
                  </label>

                  <div className="p-3 bg-[#FFFDF5] border border-amber-200 rounded-2xl space-y-1 text-xs">
                    <div className="flex justify-between text-[#5C4328]">
                      <span>Items Subtotal</span>
                      <span className="font-mono tabular-nums">₹{cartSubtotal.toLocaleString('en-IN')}</span>
                    </div>
                    <div className="flex justify-between text-[#5C4328]">
                      <span>Delivery Fee</span>
                      <span className="font-mono tabular-nums">
                        {deliveryFee > 0 ? `₹${deliveryFee.toLocaleString('en-IN')}` : '₹0 (Free)'}
                      </span>
                    </div>
                    <div className="flex justify-between pt-1.5 border-t border-amber-200/70 font-bold text-[#291D14] text-sm">
                      <span>Payable Total</span>
                      <span className="font-mono text-[#C2410C] tabular-nums">
                        ₹{payableTotal.toLocaleString('en-IN')}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#6E4E37] pt-0.5">
                      No hidden charges · Payment: {paymentMethod.replace(/_/g, ' ')}
                    </div>
                  </div>

                  <div className="flex justify-end pt-1">
                    <button
                      type="submit"
                      disabled={orderBusy}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-6 py-2.5 min-h-[44px] text-xs font-bold text-white vv-amber-glow rounded-xl disabled:opacity-60"
                    >
                      {orderBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        {isDraftTestCheckout ? 'Place Test Order' : 'Place Order'} · ₹
                        {payableTotal.toLocaleString('en-IN')}
                      </span>
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
