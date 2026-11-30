import type {
  BusinessCardRecord,
  PublicStorefrontPayload,
} from './types.ts';

export interface StorefrontBusinessFallback {
  id?: string;
  name: string;
  ownerName?: string;
  businessType?: string;
  location?: string;
  phone?: string;
  whatsappNumber?: string;
  address?: string;
  logoUrl?: string;
  slug?: string;
}

export type StorefrontPreviewStatus = 'draft' | 'paused' | 'live';

export interface StorefrontPayloadWithPreview extends PublicStorefrontPayload {
  isPreview?: boolean;
  previewStatus?: StorefrontPreviewStatus;
}

function asTrimmedString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function asNonNegativeNumber(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

export function normalizeStorefrontCardConfig(
  rawCard: Partial<BusinessCardRecord> | null | undefined,
  businessFallback: StorefrontBusinessFallback,
  slugFallback = ''
): BusinessCardRecord {
  const card = rawCard && typeof rawCard === 'object' ? rawCard : {};
  const resolvedSlug =
    asTrimmedString(card.publicSlug) ||
    asTrimmedString(businessFallback.slug) ||
    asTrimmedString(slugFallback);

  const templateId =
    card.templateId === 'saffron-classic' || card.templateId === 'charcoal-amber'
      ? card.templateId
      : 'golden-3d';

  return {
    id: typeof card.id === 'string' && card.id.trim() ? card.id : undefined,
    businessId: asTrimmedString(card.businessId) || asTrimmedString(businessFallback.id),
    templateId,
    primaryColor: asTrimmedString(card.primaryColor) || '#EA580C',
    accentColor: asTrimmedString(card.accentColor) || '#F59E0B',
    tagline: asTrimmedString(card.tagline),
    description: asTrimmedString(card.description),
    openingHours: asTrimmedString(card.openingHours) || '9:00 AM - 9:00 PM',
    address:
      asTrimmedString(card.address) ||
      asTrimmedString(businessFallback.address) ||
      asTrimmedString(businessFallback.location),
    contactNumber: asTrimmedString(card.contactNumber) || asTrimmedString(businessFallback.phone),
    whatsappNumber:
      asTrimmedString(card.whatsappNumber) || asTrimmedString(businessFallback.whatsappNumber),
    shopkeeperName:
      asTrimmedString(card.shopkeeperName) || asTrimmedString(businessFallback.ownerName),
    logoUrl: asTrimmedString(card.logoUrl) || asTrimmedString(businessFallback.logoUrl),
    coverImageUrl: asTrimmedString(card.coverImageUrl),
    websiteUrl: asTrimmedString(card.websiteUrl),
    instagramUrl: asTrimmedString(card.instagramUrl),
    facebookUrl: asTrimmedString(card.facebookUrl),
    categories: Array.isArray(card.categories)
      ? card.categories.map((c) => String(c || '').trim()).filter(Boolean)
      : [],
    isPublished: card.isPublished === true,
    isTemporarilyUnavailable: card.isTemporarilyUnavailable === true,
    deliveryFee: asNonNegativeNumber(card.deliveryFee, 0),
    publicSlug: resolvedSlug,
    allowPickup: card.allowPickup !== false,
    allowDelivery: card.allowDelivery !== false,
  };
}

export function normalizeStorefrontPayload(
  raw: unknown,
  slugFallback = ''
): StorefrontPayloadWithPreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawBiz = obj.business;
  if (!rawBiz || typeof rawBiz !== 'object') return null;
  const biz = rawBiz as Record<string, unknown>;
  const bizName = asTrimmedString(biz.name);
  if (!bizName) return null;

  const business: PublicStorefrontPayload['business'] = {
    name: bizName,
    ownerName: asTrimmedString(biz.ownerName) || undefined,
    businessType: asTrimmedString(biz.businessType) || 'Kirana & General Store',
    location: asTrimmedString(biz.location),
    phone: asTrimmedString(biz.phone),
    whatsappNumber: asTrimmedString(biz.whatsappNumber) || undefined,
    address: asTrimmedString(biz.address) || asTrimmedString(biz.location),
    logoUrl: asTrimmedString(biz.logoUrl) || undefined,
    slug: asTrimmedString(biz.slug) || asTrimmedString(slugFallback),
  };

  const card = normalizeStorefrontCardConfig(
    (obj.card && typeof obj.card === 'object' ? obj.card : undefined) as
      | Partial<BusinessCardRecord>
      | undefined,
    business,
    slugFallback
  );

  const rawProducts = Array.isArray(obj.products) ? obj.products : [];
  const products: PublicStorefrontPayload['products'] = rawProducts
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((p) => {
      const stock = Math.max(0, Number(p.availableStock ?? 0) || 0);
      const imageSource: PublicStorefrontPayload['products'][number]['imageSource'] =
        p.imageSource === 'uploaded' ||
        p.imageSource === 'library' ||
        p.imageSource === 'ai_illustration' ||
        p.imageSource === 'placeholder'
          ? p.imageSource
          : undefined;
      return {
        id: asTrimmedString(p.id),
        name: asTrimmedString(p.name) || 'Unnamed Product',
        brand: asTrimmedString(p.brand) || undefined,
        description: asTrimmedString(p.description) || undefined,
        imageUrl: asTrimmedString(p.imageUrl) || undefined,
        imageSource,
        additionalImages: Array.isArray(p.additionalImages)
          ? p.additionalImages.filter((x): x is string => typeof x === 'string')
          : [],
        category: asTrimmedString(p.category) || 'General',
        unit: asTrimmedString(p.unit) || 'pcs',
        sellingPrice: asNonNegativeNumber(p.sellingPrice, 0),
        originalPrice:
          p.originalPrice !== null && p.originalPrice !== undefined && Number.isFinite(Number(p.originalPrice))
            ? asNonNegativeNumber(p.originalPrice, 0)
            : undefined,
        availableStock: stock,
        inStock: typeof p.inStock === 'boolean' ? p.inStock : stock > 0,
        availableForOrdering: p.availableForOrdering !== false,
      };
    })
    .filter((p) => Boolean(p.id));

  const previewStatus: StorefrontPreviewStatus | undefined =
    obj.previewStatus === 'draft' || obj.previewStatus === 'paused' || obj.previewStatus === 'live'
      ? obj.previewStatus
      : undefined;

  return {
    business,
    card,
    onlinePaymentConfigured: Boolean(obj.onlinePaymentConfigured),
    products,
    isPreview: obj.isPreview === true ? true : undefined,
    previewStatus,
  };
}
