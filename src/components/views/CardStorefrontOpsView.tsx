import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Globe,
  ImagePlus,
  Loader2,
  Lock,
  MapPin,
  MessageSquare,
  Pencil,
  Phone,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Shield,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  BusinessCardRecord,
  BusinessReminderRecord,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  NotificationPreferences,
  SupportTicketItem,
  SystemDiagnostics,
} from '../../../shared/types.ts';
import { NotificationSettingsSection } from '../NotificationSettingsSection.tsx';
import { CircularClockTimePicker } from '../CircularClockTimePicker.tsx';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../../i18n/translations.ts';
import { resolveProductPrimaryImage } from '../../../shared/productImageCatalog.ts';
import { apiFetchJson, resolveApiAssetUrl, resolveApiRequestUrl } from '../../lib/api.ts';
import {
  buildAppRoutePath,
  getPublicStorefrontOrigin,
  isPublicHttpsOrigin,
  setRuntimeAppUrl,
  setRuntimePublicAppUrl,
} from '../../lib/authHelpers.ts';
import { apiMutationWithOfflineQueue } from '../../lib/offlineSync.ts';
import { getSwRegistrationStatus, type SwRegistrationStatus } from '../../lib/swRegistration.ts';
import {
  downloadBusinessCardPdf,
  downloadBusinessCardPng,
  printTargetOnly,
} from '../../utils/pdfPrint.ts';
import {
  detectCurrentBrowserSiteSettingsGuide,
  getBrowserNotificationPermission,
  getExistingPushSubscription,
  isPushSupported,
  isReminderSoundMuted,
  playReminderChimeDetailed,
  requestNotificationPermission,
  sendTestPushNotification,
  setReminderSoundMuted,
  snoozeReminderForMinutes,
  subscribeBrowserToPush,
  subscribeNotificationPermissionChanges,
  unsubscribeBrowserPush,
} from '../../utils/notifications.ts';
import { formatDisplayClockTime } from '../../utils/clockTime.ts';

interface CardStorefrontOpsViewProps {
  mode: 'business_card' | 'storefront' | 'reminders' | 'feedback' | 'profile' | 'settings';
  snapshot: BusinessWorkspaceSnapshot;
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  t: TranslationPack;
  diagnostics: SystemDiagnostics | null;
  diagnosticsStatus?: 'checking' | 'connected' | 'error';
  onRetryDiagnostics?: () => void;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
  onOpenPublicStore: (slug: string, opts?: { preview?: boolean }) => void;
  highlightReminderId?: string | null;
  onClearHighlightReminder?: () => void;
  notificationPreferences?: NotificationPreferences | null;
  onUpdateNotificationPreferences?: (patch: Partial<NotificationPreferences>) => Promise<void>;
  onSendTestNotification?: () => Promise<void>;
  onOpenNotificationHistory?: () => void;
}

export const CardStorefrontOpsView: React.FC<CardStorefrontOpsViewProps> = ({
  mode,
  snapshot,
  language,
  onLanguageChange,
  t,
  diagnostics,
  diagnosticsStatus,
  onRetryDiagnostics,
  apiHeaders,
  onSnapshotUpdate,
  onOpenPublicStore,
  highlightReminderId,
  onClearHighlightReminder,
  notificationPreferences,
  onUpdateNotificationPreferences,
  onSendTestNotification,
  onOpenNotificationHistory,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [swStatus, setSwStatus] = useState<SwRegistrationStatus>(() => getSwRegistrationStatus());

  useEffect(() => {
    const onSwStatus = (evt: Event) => {
      const detail = (evt as CustomEvent<SwRegistrationStatus>).detail;
      if (detail) setSwStatus(detail);
    };
    window.addEventListener('vv-sw-status', onSwStatus);
    return () => window.removeEventListener('vv-sw-status', onSwStatus);
  }, []);

  // Digital Business Card states
  const [templateId, setTemplateId] = useState<BusinessCardRecord['templateId']>(
    snapshot.businessCard.templateId || 'golden-3d'
  );
  const [shopkeeperName, setShopkeeperName] = useState(
    snapshot.businessCard.shopkeeperName || snapshot.business.ownerName || ''
  );
  const [logoUrl, setLogoUrl] = useState(
    snapshot.businessCard.logoUrl || snapshot.business.logoUrl || ''
  );
  const [logoUploading, setLogoUploading] = useState(false);
  const [coverImageUrl, setCoverImageUrl] = useState(snapshot.businessCard.coverImageUrl || '');
  const [coverUploading, setCoverUploading] = useState(false);
  const [tagline, setTagline] = useState(snapshot.businessCard.tagline || '');
  const [description, setDescription] = useState(snapshot.businessCard.description || '');
  const [openingHours, setOpeningHours] = useState(snapshot.businessCard.openingHours || '8:00 AM - 9:30 PM');
  const [cardAddress, setCardAddress] = useState(snapshot.businessCard.address || snapshot.business.location || '');
  const [cardContact, setCardContact] = useState(snapshot.businessCard.contactNumber || snapshot.business.phone || '');
  const [whatsappNumber, setWhatsappNumber] = useState(
    snapshot.businessCard.whatsappNumber || snapshot.business.whatsappNumber || ''
  );
  const [websiteUrl, setWebsiteUrl] = useState(snapshot.businessCard.websiteUrl || '');
  const [instagramUrl, setInstagramUrl] = useState(snapshot.businessCard.instagramUrl || '');
  const [facebookUrl, setFacebookUrl] = useState(snapshot.businessCard.facebookUrl || '');
  const [deliveryFee, setDeliveryFee] = useState(String(snapshot.businessCard.deliveryFee ?? 0));
  const [isPublished, setIsPublished] = useState(Boolean(snapshot.businessCard.isPublished));
  const [isTemporarilyUnavailable, setIsTemporarilyUnavailable] = useState(
    Boolean(snapshot.businessCard.isTemporarilyUnavailable)
  );
  const [allowPickup, setAllowPickup] = useState(snapshot.businessCard.allowPickup !== false);
  const [allowDelivery, setAllowDelivery] = useState(snapshot.businessCard.allowDelivery !== false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [qrUrl, setQrUrl] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [publicUrlStatus, setPublicUrlStatus] = useState<{
    publicAppUrl: string;
    source: string;
    isPublicHost: boolean;
    externallyAccessible: boolean;
    reason: string;
  } | null>(null);
  const [checkingPublicUrl, setCheckingPublicUrl] = useState(false);

  // Reminder states
  const [remTitle, setRemTitle] = useState('');
  const [remCat, setRemCat] = useState<'Payment' | 'Supplier' | 'Stock' | 'General'>('Payment');
  const [remDate, setRemDate] = useState(new Date().toISOString().slice(0, 10));
  const [remTime, setRemTime] = useState('10:00');
  const [remFilter, setRemFilter] = useState<'pending' | 'completed'>('pending');
  const [editingRemId, setEditingRemId] = useState<string | null>(null);
  const [editRemTitle, setEditRemTitle] = useState('');
  const [editRemCat, setEditRemCat] = useState<'Payment' | 'Supplier' | 'Stock' | 'General'>('Payment');
  const [editRemDate, setEditRemDate] = useState('');
  const [editRemTime, setEditRemTime] = useState('10:00');
  const [soundMuted, setSoundMuted] = useState<boolean>(() => isReminderSoundMuted());
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [showRemSiteSettings, setShowRemSiteSettings] = useState(false);
  const [copiedRemOrigin, setCopiedRemOrigin] = useState(false);
  const [pushSupported] = useState<boolean>(() => isPushSupported());
  const [pushSubscribed, setPushSubscribed] = useState<boolean>(false);
  const [pushBusy, setPushBusy] = useState(false);
  const reminderRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null);
  const [confirmDeleteRemId, setConfirmDeleteRemId] = useState<string | null>(null);
  const confirmDeleteRemTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const copiedRemTimerRef = useRef<number | null>(null);
  const publicUrlFetchedRef = useRef(false);
  const submitLockRef = useRef(false);
  const rowLocksRef = useRef<Set<string>>(new Set());

  // Feedback & Issue states
  const [fbTitle, setFbTitle] = useState('');
  const [fbCategory, setFbCategory] = useState('General');
  const [fbPriority, setFbPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [fbDesc, setFbDesc] = useState('');
  const [issTitle, setIssTitle] = useState('');
  const [issCategory, setIssCategory] = useState('Bug / Defect');
  const [issSeverity, setIssSeverity] = useState<'low' | 'medium' | 'high'>('medium');
  const [issDesc, setIssDesc] = useState('');

  // Support Admin Inbox states (token held strictly in React state memory, never localStorage)
  const [showAdminInbox, setShowAdminInbox] = useState(false);
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminPasscode, setAdminPasscode] = useState('');
  const [adminActor, setAdminActor] = useState<string | null>(null);
  const [adminTickets, setAdminTickets] = useState<SupportTicketItem[]>([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminStatusFilter, setAdminStatusFilter] = useState('all');
  const [adminKindFilter, setAdminKindFilter] = useState('all');
  const [adminSearch, setAdminSearch] = useState('');
  const [adminEdits, setAdminEdits] = useState<
    Record<string, { status: string; priority: string; adminResponse: string; internalNote: string }>
  >({});

  // TEMPORARY NETWORK DIAGNOSTIC STATE — REMOVE AFTER VERIFICATION
  const [netDiagLoading, setNetDiagLoading] = useState(false);
  const [netDiagError, setNetDiagError] = useState<string | null>(null);
  const [netDiagResult, setNetDiagResult] = useState<Record<string, unknown> | null>(null);
  const [netDiagCopied, setNetDiagCopied] = useState(false);

  const activeBusinessRole = snapshot.authorizedBusinesses
    ?.find((b) => b.id === snapshot.business.id)
    ?.role?.toLowerCase();
  const isOwnerOrAdminAuthorized =
    Boolean(adminToken) ||
    (snapshot.mode === 'supabase' &&
      Boolean(apiHeaders.Authorization) &&
      (activeBusinessRole === 'owner' || activeBusinessRole === 'admin'));

  const handleRunTemporaryNetworkCheck = async () => {
    setNetDiagLoading(true);
    setNetDiagError(null);
    setNetDiagCopied(false);
    try {
      const headers: Record<string, string> = { ...apiHeaders };
      if (adminToken) {
        headers['x-admin-token'] = adminToken;
      }
      const res = await apiFetchJson<Record<string, unknown>>('/api/debug/network-egress', {
        headers,
      });
      setNetDiagResult(res);
    } catch (err) {
      setNetDiagError(err instanceof Error ? err.message : 'Unable to run network egress diagnostic.');
    } finally {
      setNetDiagLoading(false);
    }
  };

  // Business Profile states
  const [profName, setProfName] = useState(snapshot.business.name);
  const [profOwner, setProfOwner] = useState(snapshot.business.ownerName);
  const [profType, setProfType] = useState(snapshot.business.businessType);
  const [profLoc, setProfLoc] = useState(snapshot.business.location);
  const [profAddr, setProfAddr] = useState(snapshot.business.address);
  const [profPhone, setProfPhone] = useState(snapshot.business.phone);
  const [profWhatsapp, setProfWhatsapp] = useState(snapshot.business.whatsappNumber || '');
  const [profGstReg, setProfGstReg] = useState(snapshot.business.gstRegistered);
  const [profGstin, setProfGstin] = useState(snapshot.business.gstin || '');

  const storeSlug = snapshot.businessCard.publicSlug || snapshot.business.slug;
  const previewStorePath = buildAppRoutePath('store', storeSlug);

  const verifiedPublicOrigin =
    publicUrlStatus?.externallyAccessible && isPublicHttpsOrigin(publicUrlStatus.publicAppUrl)
      ? publicUrlStatus.publicAppUrl
      : '';
  const hasVerifiedPublicUrl = Boolean(verifiedPublicOrigin);
  const publicStoreUrl = hasVerifiedPublicUrl ? `${verifiedPublicOrigin}${previewStorePath}` : '';

  const refreshPublicUrlStatus = async (bypassCache = false) => {
    setCheckingPublicUrl(true);
    try {
      const [cfgRes, statusRes] = await Promise.all([
        fetch(resolveApiRequestUrl('/api/public-config'), { cache: 'no-store' }),
        fetch(resolveApiRequestUrl(`/api/public/url-status${bypassCache ? '?refresh=1' : ''}`), { cache: 'no-store' }),
      ]);
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json().catch(() => null)) as {
          appUrl?: string;
          publicAppUrl?: string;
        } | null;
        if (cfg?.appUrl) setRuntimeAppUrl(cfg.appUrl);
        if (cfg?.publicAppUrl) setRuntimePublicAppUrl(cfg.publicAppUrl);
      }
      if (statusRes.ok) {
        const st = (await statusRes.json().catch(() => null)) as {
          publicAppUrl?: string;
          source?: string;
          isPublicHost?: boolean;
          externallyAccessible?: boolean;
          reason?: string;
        } | null;
        if (st) {
          const cleanPublic = st.publicAppUrl && isPublicHttpsOrigin(st.publicAppUrl) ? st.publicAppUrl : '';
          if (cleanPublic) setRuntimePublicAppUrl(cleanPublic);
          const fallbackOrigin = getPublicStorefrontOrigin() || '';
          setPublicUrlStatus({
            publicAppUrl: cleanPublic || fallbackOrigin,
            source: st.source || 'none',
            isPublicHost: Boolean(st.isPublicHost && cleanPublic),
            externallyAccessible: Boolean(st.externallyAccessible && cleanPublic),
            reason:
              st.reason ||
              'Deploy the application to an external public HTTPS host (such as Google Cloud Run) and set PUBLIC_APP_URL.',
          });
        }
      }
    } catch {
      setPublicUrlStatus({
        publicAppUrl: '',
        source: 'none',
        isPublicHost: false,
        externallyAccessible: false,
        reason: 'Unable to verify external public HTTPS access for the storefront link right now.',
      });
    } finally {
      setCheckingPublicUrl(false);
    }
  };

  useEffect(() => {
    if ((mode === 'business_card' || mode === 'storefront') && !publicUrlFetchedRef.current) {
      publicUrlFetchedRef.current = true;
      void refreshPublicUrlStatus(false);
    }
  }, [mode]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (copiedRemTimerRef.current !== null) window.clearTimeout(copiedRemTimerRef.current);
      if (confirmDeleteRemTimerRef.current !== null) window.clearTimeout(confirmDeleteRemTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setTemplateId(snapshot.businessCard.templateId || 'golden-3d');
    setShopkeeperName(snapshot.businessCard.shopkeeperName || snapshot.business.ownerName || '');
    setLogoUrl(snapshot.businessCard.logoUrl || snapshot.business.logoUrl || '');
    setCoverImageUrl(snapshot.businessCard.coverImageUrl || '');
    setTagline(snapshot.businessCard.tagline || '');
    setDescription(snapshot.businessCard.description || '');
    setOpeningHours(snapshot.businessCard.openingHours || '8:00 AM - 9:30 PM');
    setCardAddress(snapshot.businessCard.address || snapshot.business.address || snapshot.business.location || '');
    setCardContact(snapshot.businessCard.contactNumber || snapshot.business.phone || '');
    setWhatsappNumber(snapshot.businessCard.whatsappNumber || snapshot.business.whatsappNumber || '');
    setWebsiteUrl(snapshot.businessCard.websiteUrl || '');
    setInstagramUrl(snapshot.businessCard.instagramUrl || '');
    setFacebookUrl(snapshot.businessCard.facebookUrl || '');
    setDeliveryFee(String(snapshot.businessCard.deliveryFee ?? 0));
    setIsPublished(Boolean(snapshot.businessCard.isPublished));
    setIsTemporarilyUnavailable(Boolean(snapshot.businessCard.isTemporarilyUnavailable));
    setAllowPickup(snapshot.businessCard.allowPickup !== false);
    setAllowDelivery(snapshot.businessCard.allowDelivery !== false);
  }, [
    snapshot.businessCard,
    snapshot.business.ownerName,
    snapshot.business.logoUrl,
    snapshot.business.address,
    snapshot.business.location,
    snapshot.business.phone,
    snapshot.business.whatsappNumber,
  ]);

  useEffect(() => {
    if (mode !== 'reminders') return;
    setNotifPerm(getBrowserNotificationPermission());
    if (pushSupported) {
      void getExistingPushSubscription().then((sub) => {
        setPushSubscribed(Boolean(sub));
      });
    }
    return subscribeNotificationPermissionChanges((nextPerm) => {
      setNotifPerm(nextPerm);
      if (nextPerm === 'granted') {
        setShowRemSiteSettings(false);
        setStatusMsg('Browser notifications enabled! Permission change detected automatically.');
        if (onUpdateNotificationPreferences) {
          void onUpdateNotificationPreferences({ onboardingStatus: 'enabled' });
        }
      }
      if (pushSupported) {
        void getExistingPushSubscription().then((sub) => {
          setPushSubscribed(Boolean(sub));
        });
      }
    });
  }, [mode, pushSupported, onUpdateNotificationPreferences]);

  useEffect(() => {
    if (mode !== 'reminders' || !highlightReminderId) return;
    const match = snapshot.reminders.find((r) => r.id === highlightReminderId);
    if (match?.isCompleted) {
      setRemFilter('completed');
    } else if (match) {
      setRemFilter('pending');
    }
    const timer = window.setTimeout(() => {
      const el = reminderRefs.current[highlightReminderId];
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [mode, highlightReminderId, snapshot.reminders]);

  useEffect(() => {
    setProfName(snapshot.business.name);
    setProfOwner(snapshot.business.ownerName);
    setProfType(snapshot.business.businessType);
    setProfLoc(snapshot.business.location);
    setProfAddr(snapshot.business.address);
    setProfPhone(snapshot.business.phone);
    setProfWhatsapp(snapshot.business.whatsappNumber || '');
    setProfGstReg(snapshot.business.gstRegistered);
    setProfGstin(snapshot.business.gstin || '');
  }, [snapshot.business]);

  useEffect(() => {
    if (
      (mode !== 'business_card' && mode !== 'storefront') ||
      !hasVerifiedPublicUrl ||
      !publicStoreUrl ||
      !isPublicHttpsOrigin(publicStoreUrl)
    ) {
      setQrUrl('');
      return;
    }
    let cancelled = false;
    void import('qrcode')
      .then((mod) => mod.default.toDataURL(publicStoreUrl, { width: 512, margin: 2 }))
      .then((url) => {
        if (!cancelled) setQrUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [mode, hasVerifiedPublicUrl, publicStoreUrl]);

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setStatusMsg(null);
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.type.toLowerCase())) {
      setError('Unsupported logo format. Please upload a JPEG, PNG, or WebP image.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('Logo image must be 2 MB or smaller.');
      return;
    }
    setLogoUploading(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read selected logo file.'));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.split(',')[1] || '';
      const uploaded = await apiFetchJson<{ url?: string; storage?: string }>('/api/storage/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          kind: 'logo',
          mimeType: file.type,
          fileBase64: base64,
          fileName: file.name,
        }),
      });
      if (!uploaded.url) throw new Error('Logo upload returned empty URL.');
      setLogoUrl(uploaded.url);
      setStatusMsg('Shop logo uploaded. Click "Save & Update Card" to publish it.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload shop logo.');
    } finally {
      setLogoUploading(false);
    }
  };

  const handleRemoveLogo = async () => {
    const prevUrl = logoUrl;
    setLogoUrl('');
    if (prevUrl && (prevUrl.startsWith('/api/storage/file/') || prevUrl.includes('/storage/v1/object/'))) {
      await apiFetchJson('/api/storage/asset', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ url: prevUrl }),
      }).catch(() => {});
    }
  };

  const handleCoverUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setStatusMsg(null);
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.type.toLowerCase())) {
      setError('Unsupported banner format. Please upload a JPEG, PNG, or WebP image.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('Cover banner image must be 2 MB or smaller.');
      return;
    }
    setCoverUploading(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read selected banner file.'));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.split(',')[1] || '';
      const uploaded = await apiFetchJson<{ url?: string }>('/api/storage/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          kind: 'cover',
          mimeType: file.type,
          fileBase64: base64,
          fileName: file.name,
        }),
      });
      if (!uploaded.url) throw new Error('Cover banner upload returned empty URL.');
      setCoverImageUrl(uploaded.url);
      setStatusMsg('Cover banner uploaded. Click "Save & Update Card" to publish it.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload cover banner.');
    } finally {
      setCoverUploading(false);
    }
  };

  const handleRemoveCover = async () => {
    const prevUrl = coverImageUrl;
    setCoverImageUrl('');
    if (prevUrl && (prevUrl.startsWith('/api/storage/file/') || prevUrl.includes('/storage/v1/object/'))) {
      await apiFetchJson('/api/storage/asset', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ url: prevUrl }),
      }).catch(() => {});
    }
  };

  const handleDownloadQrPng = () => {
    if (!qrUrl) return;
    const safeSlug = storeSlug.replace(/[^a-zA-Z0-9._-]/g, '_');
    const link = document.createElement('a');
    link.href = qrUrl;
    link.download = `StoreQR_${safeSlug}.png`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleShareCard = async () => {
    if (!publicStoreUrl) return;
    const shareTitle = snapshot.business.name;
    const shareText = `${snapshot.business.name}${tagline ? ` — ${tagline}` : ''}. Browse our live products & place your order online:`;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: shareTitle, text: shareText, url: publicStoreUrl });
        return;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
      }
    }
    await navigator.clipboard.writeText(publicStoreUrl).catch(() => {});
    setCopiedLink(true);
    setStatusMsg('Store link copied to clipboard for sharing.');
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleAiDraftCard = async () => {
    if (!aiPrompt.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{
        draft?: { tagline: string; description: string; templateId: BusinessCardRecord['templateId'] };
      }>('/api/business-card/ai-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ promptText: aiPrompt.trim(), language }),
      });
      if (!json.draft) throw new Error('AI draft failed.');
      setTagline(json.draft.tagline);
      setDescription(json.draft.description);
      setTemplateId(json.draft.templateId || 'golden-3d');
      setStatusMsg('AI drafted tagline and shop description. Review and save your card.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate AI card draft.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleSaveCard = async (
    e?: React.FormEvent,
    overrides?: { isPublished?: boolean; isTemporarilyUnavailable?: boolean }
  ) => {
    e?.preventDefault();
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    const nextPublish = overrides?.isPublished !== undefined ? overrides.isPublished : isPublished;
    const nextUnavailable =
      overrides?.isTemporarilyUnavailable !== undefined
        ? overrides.isTemporarilyUnavailable
        : isTemporarilyUnavailable;
    const parsedDeliveryFee = Math.max(0, Number(deliveryFee) || 0);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/business-card', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          templateId,
          shopkeeperName: shopkeeperName.trim(),
          logoUrl: logoUrl.trim(),
          coverImageUrl: coverImageUrl.trim(),
          tagline: tagline.trim(),
          description: description.trim(),
          openingHours: openingHours.trim(),
          address: cardAddress.trim(),
          contactNumber: cardContact.trim(),
          whatsappNumber: whatsappNumber.trim(),
          websiteUrl: websiteUrl.trim(),
          instagramUrl: instagramUrl.trim(),
          facebookUrl: facebookUrl.trim(),
          deliveryFee: parsedDeliveryFee,
          isPublished: nextPublish,
          isTemporarilyUnavailable: nextUnavailable,
          publicSlug: storeSlug,
          allowPickup,
          allowDelivery,
        }),
      });
      if (!json.snapshot) throw new Error('Failed to save business card.');
      onSnapshotUpdate(json.snapshot);
      setIsPublished(nextPublish);
      setIsTemporarilyUnavailable(nextUnavailable);
      setStatusMsg('Digital Business Card & Storefront updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remTitle.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'POST',
        url: '/api/reminders',
        body: { title: remTitle.trim(), category: remCat, dueDate: remDate, dueTime: remTime },
        label: `Create reminder: ${remTitle.trim()}`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to create reminder.');
      }
      if (queuedOffline) {
        setStatusMsg('Reminder saved offline — it will sync when back online.');
      } else {
        setStatusMsg('Reminder added to your schedule.');
      }
      setRemTitle('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create reminder.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleToggleReminder = async (id: string) => {
    if (rowLocksRef.current.has(id)) return;
    rowLocksRef.current.add(id);
    setBusyReminderId(id);
    setError(null);
    setStatusMsg(null);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'PATCH',
        url: `/api/reminders/${id}/toggle`,
        label: 'Toggle reminder completion',
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to update reminder.');
      }
      setStatusMsg(queuedOffline ? 'Reminder toggle queued offline.' : 'Reminder status updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update reminder.');
    } finally {
      rowLocksRef.current.delete(id);
      setBusyReminderId((curr) => (curr === id ? null : curr));
    }
  };

  const handleStartEditReminder = (r: BusinessReminderRecord) => {
    setEditingRemId(r.id);
    setEditRemTitle(r.title);
    setEditRemCat(r.category);
    setEditRemDate(r.dueDate);
    setEditRemTime(r.dueTime || '10:00');
    setError(null);
  };

  const handleSaveEditReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRemId || !editRemTitle.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'PATCH',
        url: `/api/reminders/${editingRemId}`,
        body: {
          title: editRemTitle.trim(),
          category: editRemCat,
          dueDate: editRemDate,
          dueTime: editRemTime,
        },
        label: `Edit reminder: ${editRemTitle.trim()}`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to update reminder.');
      }
      setEditingRemId(null);
      setStatusMsg(queuedOffline ? 'Reminder update queued offline.' : 'Reminder updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update reminder.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleSnoozeReminder = async (r: BusinessReminderRecord, minutes: number) => {
    if (rowLocksRef.current.has(r.id)) return;
    rowLocksRef.current.add(r.id);
    setBusyReminderId(r.id);
    setError(null);
    setStatusMsg(null);
    try {
      const base = new Date();
      base.setMinutes(base.getMinutes() + minutes);
      const pad = (n: number) => String(n).padStart(2, '0');
      const nextDate = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
      const nextTime = `${pad(base.getHours())}:${pad(base.getMinutes())}`;

      snoozeReminderForMinutes(r.id, minutes);
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'PATCH',
        url: `/api/reminders/${r.id}`,
        body: {
          dueDate: nextDate,
          dueTime: nextTime,
        },
        label: `Snooze reminder "${r.title}"`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to snooze reminder.');
      }
      const friendly = minutes >= 1440 ? '1 day' : minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
      setStatusMsg(`Snoozed "${r.title}" by ${friendly} (${nextDate} at ${nextTime}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to snooze reminder.');
    } finally {
      rowLocksRef.current.delete(r.id);
      setBusyReminderId((curr) => (curr === r.id ? null : curr));
    }
  };

  const handleDeleteReminder = async (id: string) => {
    if (confirmDeleteRemId !== id) {
      setConfirmDeleteRemId(id);
      if (confirmDeleteRemTimerRef.current !== null) {
        window.clearTimeout(confirmDeleteRemTimerRef.current);
      }
      confirmDeleteRemTimerRef.current = window.setTimeout(() => {
        setConfirmDeleteRemId((curr) => (curr === id ? null : curr));
      }, 4000);
      return;
    }
    if (confirmDeleteRemTimerRef.current !== null) {
      window.clearTimeout(confirmDeleteRemTimerRef.current);
      confirmDeleteRemTimerRef.current = null;
    }
    setConfirmDeleteRemId(null);
    if (rowLocksRef.current.has(id)) return;
    rowLocksRef.current.add(id);
    setBusyReminderId(id);
    setError(null);
    setStatusMsg(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(`/api/reminders/${id}`, {
        method: 'DELETE',
        headers: { ...apiHeaders },
      });
      if (json.snapshot) onSnapshotUpdate(json.snapshot);
      setStatusMsg('Reminder removed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete reminder.');
    } finally {
      rowLocksRef.current.delete(id);
      setBusyReminderId((curr) => (curr === id ? null : curr));
    }
  };

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fbTitle.trim() || !fbDesc.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ referenceCode?: string; snapshot?: BusinessWorkspaceSnapshot }>(
        '/api/feedback',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            title: fbTitle.trim(),
            description: fbDesc.trim(),
            category: fbCategory,
            priority: fbPriority,
          }),
        }
      );
      if (!json.snapshot) throw new Error('Submission failed.');
      onSnapshotUpdate(json.snapshot);
      setFbTitle('');
      setFbDesc('');
      setStatusMsg(
        `Feedback submitted and stored in Support Inbox.${json.referenceCode ? ` Reference: ${json.referenceCode}` : ''}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit feedback.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const handleSubmitIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issTitle.trim() || !issDesc.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ referenceCode?: string; snapshot?: BusinessWorkspaceSnapshot }>('/api/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          title: issTitle.trim(),
          severity: issSeverity,
          category: issCategory,
          description: issDesc.trim(),
        }),
      });
      if (!json.snapshot) throw new Error('Issue submission failed.');
      onSnapshotUpdate(json.snapshot);
      setIssTitle('');
      setIssDesc('');
      setStatusMsg(
        `Issue report submitted.${json.referenceCode ? ` Ticket Reference: ${json.referenceCode}` : ''}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit issue.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  const fetchAdminInbox = async (tokenOverride?: string | null) => {
    setAdminLoading(true);
    setError(null);
    try {
      const activeTok = tokenOverride !== undefined ? tokenOverride : adminToken;
      const headers: Record<string, string> = { ...apiHeaders };
      if (activeTok) headers['X-Admin-Token'] = activeTok;

      const params = new URLSearchParams();
      if (adminStatusFilter !== 'all') params.set('status', adminStatusFilter);
      if (adminKindFilter !== 'all') params.set('kind', adminKindFilter);
      if (adminSearch.trim()) params.set('search', adminSearch.trim());

      const json = await apiFetchJson<{ tickets: SupportTicketItem[]; adminActor: string }>(
        `/api/admin/support?${params.toString()}`,
        { headers }
      );
      setAdminTickets(json.tickets || []);
      setAdminActor(json.adminActor || 'Admin');
      const nextEdits: Record<string, { status: string; priority: string; adminResponse: string; internalNote: string }> = {};
      for (const tk of json.tickets || []) {
        nextEdits[`${tk.kind}:${tk.id}`] = {
          status: tk.status,
          priority: tk.priority,
          adminResponse: tk.adminResponse || '',
          internalNote: tk.internalNote || '',
        };
      }
      setAdminEdits(nextEdits);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Support Admin Inbox.');
    } finally {
      setAdminLoading(false);
    }
  };

  const handleAdminUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminPasscode.trim() || submitLockRef.current) return;
    submitLockRef.current = true;
    setAdminLoading(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ adminToken: string }>('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: adminPasscode.trim() }),
      });
      setAdminToken(json.adminToken);
      setAdminPasscode('');
      await fetchAdminInbox(json.adminToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid admin passcode.');
    } finally {
      submitLockRef.current = false;
      setAdminLoading(false);
    }
  };

  const handleAdminSaveTicket = async (tk: SupportTicketItem) => {
    const key = `${tk.kind}:${tk.id}`;
    const draft = adminEdits[key];
    if (!draft || submitLockRef.current) return;
    submitLockRef.current = true;
    setAdminLoading(true);
    setError(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...apiHeaders };
      if (adminToken) headers['X-Admin-Token'] = adminToken;
      await apiFetchJson(`/api/admin/support/${tk.kind}/${tk.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(draft),
      });
      setStatusMsg(`Updated ticket ${tk.referenceCode}.`);
      await fetchAdminInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update ticket.');
    } finally {
      submitLockRef.current = false;
      setAdminLoading(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/business', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          name: profName.trim(),
          ownerName: profOwner.trim(),
          businessType: profType.trim(),
          location: profLoc.trim(),
          address: profAddr.trim(),
          phone: profPhone.trim(),
          whatsappNumber: profWhatsapp.trim(),
          gstRegistered: profGstReg,
          gstin: profGstin.trim(),
          preferredLanguage: language,
        }),
      });
      if (!json.snapshot) throw new Error('Update failed.');
      onSnapshotUpdate(json.snapshot);
      setStatusMsg('Business Profile updated successfully.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile.');
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  };

  if (mode === 'business_card') {
    const cardBg =
      templateId === 'charcoal-amber'
        ? 'bg-gradient-to-br from-[#9A3412] via-[#C2410C] to-[#D97706] text-[#FFFDF5] border-amber-300/70'
        : templateId === 'saffron-classic'
          ? 'bg-gradient-to-br from-orange-500 via-amber-400 to-yellow-300 text-[#291D14] border-amber-300'
          : 'bg-gradient-to-br from-[#FDE7B2] via-[#FDD399] to-[#FBB876] text-[#291D14] border-amber-400/90';

    const cardDraftRecord: BusinessCardRecord = {
      ...snapshot.businessCard,
      templateId,
      shopkeeperName: shopkeeperName.trim(),
      logoUrl: logoUrl.trim(),
      coverImageUrl: coverImageUrl.trim(),
      tagline: tagline.trim(),
      description: description.trim(),
      openingHours: openingHours.trim(),
      address: cardAddress.trim(),
      contactNumber: cardContact.trim(),
      whatsappNumber: whatsappNumber.trim(),
      websiteUrl: websiteUrl.trim(),
      instagramUrl: instagramUrl.trim(),
      facebookUrl: facebookUrl.trim(),
      deliveryFee: Math.max(0, Number(deliveryFee) || 0),
      isPublished,
      isTemporarilyUnavailable,
      allowPickup,
      allowDelivery,
    };

    const whatsappShareHref =
      hasVerifiedPublicUrl && publicStoreUrl
        ? `https://wa.me/?text=${encodeURIComponent(
            `${snapshot.business.name}${tagline ? ` — ${tagline}` : ''}\nOrder online directly from our Mini Store: ${publicStoreUrl}`
          )}`
        : '#';

    const shopInitial = (snapshot.business.name || 'S').trim().charAt(0).toUpperCase();

    return (
      <div className="space-y-6">
        {error && <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="no-print p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <form onSubmit={(e) => handleSaveCard(e)} className="lg:col-span-7 vv-surface-3d rounded-2xl p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-3">
              <div className="flex items-center gap-2">
                <QrCode className="w-5 h-5 text-orange-600" />
                <h2 className="text-lg font-bold text-stone-900">{t.nav.business_card}</h2>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs font-semibold text-stone-800">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isPublished}
                    onChange={(e) => setIsPublished(e.target.checked)}
                  />
                  <span>Published Publicly</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer text-amber-900">
                  <input
                    type="checkbox"
                    checked={isTemporarilyUnavailable}
                    onChange={(e) => setIsTemporarilyUnavailable(e.target.checked)}
                  />
                  <span>Temporarily Unavailable</span>
                </label>
              </div>
            </div>

            <div className="p-3.5 bg-amber-50/80 border border-amber-200 rounded-xl space-y-2">
              <div className="text-xs font-bold text-orange-800 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>AI Business Card Copy Assistant</span>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={aiPrompt}
                  onChange={(e) => setAiPrompt(e.target.value)}
                  placeholder="Describe your shop (e.g. Fast grocery delivery & organic grains in Pune)..."
                  className="flex-1 px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-lg focus:outline-none focus:border-orange-500"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAiDraftCard}
                  className="px-3.5 py-2 text-xs font-semibold text-white vv-amber-glow rounded-lg whitespace-nowrap shrink-0"
                >
                  Generate
                </button>
              </div>
            </div>

            {/* Shop Logo Uploader */}
            <div className="p-3.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 min-w-0">
                {logoUrl ? (
                  <img
                    src={resolveApiAssetUrl(logoUrl)}
                    alt={`${snapshot.business.name} logo`}
                    referrerPolicy="no-referrer"
                    className="w-12 h-12 rounded-xl object-cover border border-amber-300 shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-xl bg-amber-100 border border-amber-300 text-orange-800 font-bold text-lg flex items-center justify-center shrink-0">
                    {shopInitial}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="font-semibold text-[#291D14]">Shop Logo</div>
                  <div className="text-[11px] text-[#6E4E37]">
                    JPEG, PNG or WebP up to 2 MB · Shown on Digital Card &amp; Mini Store
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <label className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] bg-amber-100 hover:bg-amber-200 text-amber-950 font-semibold rounded-xl cursor-pointer whitespace-nowrap shrink-0">
                  {logoUploading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ImagePlus className="w-3.5 h-3.5" />
                  )}
                  <span>{logoUploading ? 'Uploading...' : logoUrl ? 'Replace Logo' : 'Upload Logo'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleLogoUpload}
                    disabled={logoUploading}
                    className="hidden"
                  />
                </label>
                {logoUrl && (
                  <button
                    type="button"
                    onClick={() => void handleRemoveLogo()}
                    className="p-2 text-stone-500 hover:text-red-600 rounded-xl border border-amber-200"
                    title="Remove logo"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Cover Banner Uploader */}
            <div className="p-3.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 min-w-0">
                {coverImageUrl ? (
                  <img
                    src={resolveApiAssetUrl(coverImageUrl)}
                    alt={`${snapshot.business.name} cover banner`}
                    referrerPolicy="no-referrer"
                    className="w-20 h-12 rounded-xl object-cover border border-amber-300 shrink-0"
                  />
                ) : (
                  <div className="w-20 h-12 rounded-xl bg-amber-50 border border-dashed border-amber-300 text-orange-700 flex items-center justify-center shrink-0">
                    <ImagePlus className="w-4 h-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="font-semibold text-[#291D14]">Shop Cover Banner (Optional)</div>
                  <div className="text-[11px] text-[#6E4E37]">
                    Storefront header banner · JPEG, PNG or WebP up to 2 MB
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <label className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] bg-amber-100 hover:bg-amber-200 text-amber-950 font-semibold rounded-xl cursor-pointer whitespace-nowrap shrink-0">
                  {coverUploading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ImagePlus className="w-3.5 h-3.5" />
                  )}
                  <span>{coverUploading ? 'Uploading...' : coverImageUrl ? 'Replace Banner' : 'Upload Banner'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleCoverUpload}
                    disabled={coverUploading}
                    className="hidden"
                  />
                </label>
                {coverImageUrl && (
                  <button
                    type="button"
                    onClick={() => void handleRemoveCover()}
                    className="p-2 text-stone-500 hover:text-red-600 rounded-xl border border-amber-200"
                    title="Remove cover banner"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Shopkeeper Name</label>
                <input
                  type="text"
                  value={shopkeeperName}
                  onChange={(e) => setShopkeeperName(e.target.value)}
                  placeholder="Rajesh Sharma"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Template Style</label>
                <select
                  value={templateId}
                  onChange={(e) => setTemplateId(e.target.value as BusinessCardRecord['templateId'])}
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                >
                  <option value="golden-3d">Golden Cream 3D</option>
                  <option value="saffron-classic">Saffron Sunburst</option>
                  <option value="charcoal-amber">Rich Terracotta &amp; Amber</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Opening Hours</label>
                <input
                  type="text"
                  value={openingHours}
                  onChange={(e) => setOpeningHours(e.target.value)}
                  placeholder="8:00 AM - 9:30 PM"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Delivery Fee (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={deliveryFee}
                  onChange={(e) => setDeliveryFee(e.target.value)}
                  placeholder="0 for free delivery"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl font-mono tabular-nums"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block font-medium text-[#5C4328] mb-1">Tagline</label>
                <input
                  type="text"
                  value={tagline}
                  onChange={(e) => setTagline(e.target.value)}
                  placeholder="Fresh Groceries & Trusted Kirana Since 2012"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block font-medium text-[#5C4328] mb-1">Business Description</label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Quality groceries, staples, and same-day neighborhood delivery."
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Contact Number</label>
                <input
                  type="tel"
                  value={cardContact}
                  onChange={(e) => setCardContact(e.target.value)}
                  placeholder="9823000000"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">WhatsApp Number</label>
                <input
                  type="tel"
                  value={whatsappNumber}
                  onChange={(e) => setWhatsappNumber(e.target.value)}
                  placeholder="9823000000"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Shop Address</label>
                <input
                  type="text"
                  value={cardAddress}
                  onChange={(e) => setCardAddress(e.target.value)}
                  placeholder="Shop 14, Laxmi Market Road, Pune"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">
                  Business Location / Maps Link (Optional)
                </label>
                <input
                  type="url"
                  value={websiteUrl}
                  onChange={(e) => setWebsiteUrl(e.target.value)}
                  placeholder="https://maps.google.com/?q=..."
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">
                  Instagram Profile URL (Optional)
                </label>
                <input
                  type="url"
                  value={instagramUrl}
                  onChange={(e) => setInstagramUrl(e.target.value)}
                  placeholder="https://instagram.com/yourshop"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">
                  Facebook Page URL (Optional)
                </label>
                <input
                  type="url"
                  value={facebookUrl}
                  onChange={(e) => setFacebookUrl(e.target.value)}
                  placeholder="https://facebook.com/yourshop"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div className="sm:col-span-2 flex flex-wrap items-center gap-5 pt-1">
                <label className="inline-flex items-center gap-2 font-semibold text-stone-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowPickup}
                    onChange={(e) => setAllowPickup(e.target.checked)}
                  />
                  <span>Allow Store Pickup on Storefront</span>
                </label>
                <label className="inline-flex items-center gap-2 font-semibold text-stone-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowDelivery}
                    onChange={(e) => setAllowDelivery(e.target.checked)}
                  />
                  <span>Allow Home Delivery Orders</span>
                </label>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Save &amp; Update Card</span>
              </button>
            </div>
          </form>

          {/* Live Business Card + Scannable QR Preview */}
          <div className="lg:col-span-5 space-y-4">
            <div
              id="vv-card-print"
              className={`vv-print-keep-colors rounded-3xl p-6 border shadow-xl space-y-5 ${cardBg}`}
            >
              {coverImageUrl && (
                <div className="-mx-2 -mt-2 mb-1 overflow-hidden rounded-2xl border border-current/15 max-h-36">
                  <img
                    src={resolveApiAssetUrl(coverImageUrl)}
                    alt={`${snapshot.business.name} banner`}
                    referrerPolicy="no-referrer"
                    className="w-full h-32 object-cover"
                  />
                </div>
              )}

              <div className="flex items-start gap-3.5">
                {logoUrl ? (
                  <img
                    src={resolveApiAssetUrl(logoUrl)}
                    alt={`${snapshot.business.name} logo`}
                    referrerPolicy="no-referrer"
                    className="w-14 h-14 rounded-2xl object-cover border border-current/25 shrink-0 bg-white/80"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-2xl border border-current/25 bg-white/25 flex items-center justify-center font-bold text-xl shrink-0">
                    {shopInitial}
                  </div>
                )}
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider opacity-80">
                    {snapshot.business.businessType}
                  </div>
                  <div className="text-xl font-bold leading-snug">{snapshot.business.name}</div>
                  {shopkeeperName && (
                    <div className="text-xs font-medium opacity-85">Shopkeeper: {shopkeeperName}</div>
                  )}
                </div>
              </div>

              {(tagline || description) && (
                <div className="space-y-1">
                  {tagline && <div className="text-sm font-semibold opacity-95">{tagline}</div>}
                  {description && <div className="text-xs opacity-85 leading-relaxed">{description}</div>}
                </div>
              )}

              <div className="flex items-end justify-between gap-4 pt-3 border-t border-current/15">
                <div className="space-y-1.5 text-xs opacity-90 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{openingHours}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Phone className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {cardContact || snapshot.business.phone || 'Contact on visit'}
                      {whatsappNumber ? ` · WA: ${whatsappNumber}` : ''}
                    </span>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <MapPin className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="line-clamp-2">{cardAddress || snapshot.business.location}</span>
                  </div>
                  {(instagramUrl || facebookUrl) && (
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] font-medium">
                      {instagramUrl && <span>Instagram</span>}
                      {facebookUrl && <span>Facebook</span>}
                    </div>
                  )}
                </div>
                {qrUrl ? (
                  <div className="bg-[#FFFDF5] p-2 rounded-xl shrink-0 shadow-sm text-center">
                    <img src={qrUrl} alt="Business Card QR Code" className="w-24 h-24" />
                    <div className="text-[10px] font-semibold text-[#4A321F] mt-1">Scan to Order</div>
                  </div>
                ) : (
                  <div className="bg-[#FFFDF5]/95 border border-amber-300/80 p-2 rounded-xl shrink-0 shadow-sm text-center w-28">
                    <div className="w-16 h-16 mx-auto flex items-center justify-center rounded-lg bg-amber-100/80 text-amber-800">
                      <Lock className="w-6 h-6" />
                    </div>
                    <div className="text-[10px] font-semibold text-[#6E4E37] mt-1 leading-tight">
                      Public QR Locked
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="no-print vv-surface-3d rounded-2xl p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[#291D14]">Share, Print &amp; Export Card</span>
                <span className="text-[11px] text-[#6E4E37]">
                  {isPublished
                    ? isTemporarilyUnavailable
                      ? 'Store Paused'
                      : 'Store Live'
                    : 'Draft'}
                </span>
              </div>
              {hasVerifiedPublicUrl ? (
                <div className="space-y-1.5">
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-300 px-2.5 py-1 rounded-lg">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Public HTTPS Storefront URL Verified</span>
                  </div>
                  <div className="font-mono text-[11px] vv-surface-butter px-3 py-2 rounded-lg truncate text-[#4A2511]">
                    {publicStoreUrl}
                  </div>
                </div>
              ) : (
                <div className="p-3 bg-amber-50 border border-amber-400 rounded-xl space-y-2 text-[11px] text-amber-950">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-bold">
                        {checkingPublicUrl
                          ? 'Checking external public storefront accessibility...'
                          : 'Your public storefront URL will be available after production deployment.'}
                      </div>
                      <p className="leading-relaxed">
                        {publicUrlStatus?.reason ||
                          'Google AI Studio preview/shared URLs require login and cannot be opened by customers on another phone.'}{' '}
                        Deploy to a public HTTPS host (such as Google Cloud Run with unauthenticated access) and configure{' '}
                        <code className="font-mono font-semibold">PUBLIC_APP_URL</code> before sharing or printing QR stickers.
                      </p>
                      <div className="font-mono text-[10px] text-[#5C4328]">
                        Preserved Store Route: {previewStorePath}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={checkingPublicUrl}
                    onClick={() => void refreshPublicUrlStatus(true)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300 text-[#291D14] font-semibold rounded-lg hover:bg-amber-100/70 disabled:opacity-60"
                  >
                    <RefreshCw className={`w-3 h-3 ${checkingPublicUrl ? 'animate-spin' : ''}`} />
                    <span>Re-check Public URL</span>
                  </button>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!hasVerifiedPublicUrl}
                  onClick={async () => {
                    if (!publicStoreUrl) return;
                    await navigator.clipboard.writeText(publicStoreUrl).catch(() => {});
                    setCopiedLink(true);
                    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
                    copiedTimerRef.current = window.setTimeout(() => setCopiedLink(false), 2000);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-amber-100 text-amber-950 font-semibold rounded-xl whitespace-nowrap shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLink ? 'Copied' : 'Copy Public Link'}</span>
                </button>
                <button
                  type="button"
                  disabled={!hasVerifiedPublicUrl}
                  onClick={() => void handleShareCard()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Share2 className="w-3.5 h-3.5 text-orange-600" />
                  <span>Share</span>
                </button>
                {hasVerifiedPublicUrl ? (
                  <a
                    href={whatsappShareHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0"
                  >
                    <Send className="w-3.5 h-3.5 text-emerald-700" />
                    <span>WhatsApp</span>
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl whitespace-nowrap shrink-0 opacity-45 cursor-not-allowed"
                  >
                    <Send className="w-3.5 h-3.5 text-emerald-700" />
                    <span>WhatsApp</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!qrUrl}
                  onClick={handleDownloadQrPng}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <QrCode className="w-3.5 h-3.5 text-orange-600" />
                  <span>Download QR PNG</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void downloadBusinessCardPng(snapshot.business, cardDraftRecord, qrUrl)
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5 text-orange-600" />
                  <span>Download Card PNG</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void downloadBusinessCardPdf(snapshot.business, cardDraftRecord, qrUrl)
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5 text-orange-600" />
                  <span>Save PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    const res = printTargetOnly('vv-card-print');
                    if (!res.ok) setError(res.error || 'Unable to print business card.');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70 whitespace-nowrap shrink-0"
                >
                  <Printer className="w-3.5 h-3.5 text-orange-600" />
                  <span>Print Card</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenPublicStore(storeSlug, { preview: true })}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] vv-amber-glow text-white font-semibold rounded-xl whitespace-nowrap shrink-0"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Preview Mini Store</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'storefront') {
    const activeItems = snapshot.products.filter((p) => p.isActive && p.showInStorefront !== false);
    const inStockCount = activeItems.filter((p) => p.availableStock > 0).length;
    const orderableCount = activeItems.filter(
      (p) => p.availableStock > 0 && p.availableForOrdering !== false
    ).length;
    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <ShoppingBag className="w-5 h-5 text-orange-600 shrink-0" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.storefront}</h2>
                <p className="text-xs text-stone-600 tabular-nums">
                  {snapshot.businessCard.isPublished
                    ? snapshot.businessCard.isTemporarilyUnavailable
                      ? 'Temporarily Unavailable'
                      : 'Live Publicly'
                    : 'Draft (Hidden)'}{' '}
                  · Slug: {storeSlug} · {inStockCount} in stock · {orderableCount} orderable online · Delivery Fee: ₹
                  {Number(snapshot.businessCard.deliveryFee || 0).toLocaleString('en-IN')}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void handleSaveCard(undefined, {
                    isPublished: !snapshot.businessCard.isPublished,
                  })
                }
                className="px-4 py-2 min-h-[40px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl whitespace-nowrap shrink-0"
              >
                {snapshot.businessCard.isPublished ? 'Unpublish Storefront' : 'Publish Storefront'}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void handleSaveCard(undefined, {
                    isTemporarilyUnavailable: !snapshot.businessCard.isTemporarilyUnavailable,
                  })
                }
                className="px-4 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300 text-[#291D14] rounded-xl whitespace-nowrap shrink-0"
              >
                {snapshot.businessCard.isTemporarilyUnavailable ? 'Resume Orders' : 'Pause Store Temporarily'}
              </button>
              <button
                type="button"
                onClick={() => onOpenPublicStore(storeSlug, { preview: true })}
                className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Preview Customer Storefront</span>
              </button>
            </div>
          </div>
          {hasVerifiedPublicUrl ? (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-amber-200/60 text-xs">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-300 px-2 py-1 rounded-lg">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Public URL Verified</span>
              </span>
              <span className="font-mono text-[11px] vv-surface-butter px-3 py-1.5 rounded-lg truncate max-w-full text-[#4A2511]">
                {publicStoreUrl}
              </span>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(publicStoreUrl).catch(() => {});
                  setCopiedLink(true);
                  if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
                  copiedTimerRef.current = window.setTimeout(() => setCopiedLink(false), 2000);
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 bg-amber-100 text-amber-950 font-semibold rounded-lg whitespace-nowrap shrink-0"
              >
                {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedLink ? 'Copied' : 'Copy Public URL'}</span>
              </button>
            </div>
          ) : (
            <div className="p-3 bg-amber-50 border border-amber-400 rounded-xl flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-950">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
                <span>
                  <strong>Your public storefront URL will be available after production deployment.</strong>{' '}
                  {publicUrlStatus?.reason ||
                    'This environment uses a private/login-gated preview host.'}{' '}
                  Store route <code className="font-mono">{previewStorePath}</code> is preserved once deployed with{' '}
                  <code className="font-mono">PUBLIC_APP_URL</code>.
                </span>
              </div>
              <button
                type="button"
                disabled={checkingPublicUrl}
                onClick={() => void refreshPublicUrlStatus(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300 text-[#291D14] font-semibold rounded-lg hover:bg-amber-100/70 shrink-0"
              >
                <RefreshCw className={`w-3 h-3 ${checkingPublicUrl ? 'animate-spin' : ''}`} />
                <span>Re-check URL</span>
              </button>
            </div>
          )}
        </div>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-bold text-stone-900">
              Synchronized Product Catalogue ({activeItems.length})
            </h3>
            <span className="text-xs text-[#6E4E37]">
              Synced automatically from Inventory Management
            </span>
          </div>
          {activeItems.length === 0 ? (
            <p className="text-sm text-stone-500 py-6">{t.empty.noProducts}</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {activeItems.map((p) => {
                const resolvedImg = resolveProductPrimaryImage(p);
                return (
                <div
                  key={p.id}
                  className="p-4 bg-[#FFFDF5] border border-amber-300/75 rounded-xl flex justify-between items-center gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {resolvedImg.url ? (
                      <img
                        src={resolveApiAssetUrl(resolvedImg.url)}
                        alt={p.name}
                        referrerPolicy="no-referrer"
                        className="w-11 h-11 rounded-lg object-cover border border-amber-200 shrink-0"
                      />
                    ) : (
                      <div className="w-11 h-11 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center text-orange-600 shrink-0">
                        <Store className="w-4 h-4" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="font-semibold text-sm text-[#291D14] truncate">{p.name}</div>
                      <div className="text-xs text-[#6E4E37]">
                        {p.category} ·{' '}
                        {p.availableStock <= 0
                          ? 'Out of stock'
                          : p.availableForOrdering === false
                            ? `${p.availableStock} ${p.unit} · Store display only`
                            : `${p.availableStock} ${p.unit} available`}
                      </div>
                    </div>
                  </div>
                  <div className="text-right font-mono font-bold text-orange-700 text-sm tabular-nums shrink-0">
                    {p.originalPrice && p.originalPrice > p.sellingPrice && (
                      <div className="text-[11px] font-normal text-stone-400 line-through">
                        ₹{p.originalPrice}
                      </div>
                    )}
                    <div>
                      ₹{p.sellingPrice}/{p.unit}
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'reminders') {
    const shownReminders = snapshot.reminders.filter((r) =>
      remFilter === 'pending' ? !r.isCompleted : r.isCompleted
    );
    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        {/* Alert Sound & Notification Controls */}
        <div className="vv-surface-3d rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <BellRing className="w-4 h-4 text-orange-600" />
              <div>
                <div className="text-sm font-bold text-[#291D14]">Alert Sound &amp; Browser Notifications</div>
                <div className="text-[11px] text-[#6E4E37]">
                  Browser permission: <strong className="uppercase">{notifPerm}</strong> · Alerts chime and pop up automatically when due reminders fire.
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  const res = await playReminderChimeDetailed(true);
                  setStatusMsg(
                    res.played
                      ? 'Played reminder chime.'
                      : res.reason || 'Audio playback was blocked by browser autoplay policy.'
                  );
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>Test Sound</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !soundMuted;
                  setSoundMuted(next);
                  setReminderSoundMuted(next);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              >
                {soundMuted ? <VolumeX className="w-3.5 h-3.5 text-red-600" /> : <Volume2 className="w-3.5 h-3.5 text-orange-600" />}
                <span>{soundMuted ? 'Sound Muted' : 'Sound On'}</span>
              </button>
              {notifPerm === 'default' && (
                <button
                  type="button"
                  onClick={async () => {
                    const perm = await requestNotificationPermission();
                    setNotifPerm(perm);
                    if (perm === 'granted') {
                      setStatusMsg('Browser notification permission granted.');
                      if (onUpdateNotificationPreferences) {
                        void onUpdateNotificationPreferences({ onboardingStatus: 'enabled' });
                      }
                    } else if (perm === 'denied') {
                      setShowRemSiteSettings(true);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                >
                  <Bell className="w-3.5 h-3.5" />
                  <span>Enable Browser Alerts</span>
                </button>
              )}
              {notifPerm === 'denied' && (
                <button
                  type="button"
                  onClick={() => {
                    const latest = getBrowserNotificationPermission();
                    setNotifPerm(latest);
                    if (latest === 'granted') {
                      setShowRemSiteSettings(false);
                      setStatusMsg('Browser notification permission granted.');
                    } else {
                      setShowRemSiteSettings((v) => !v);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold bg-red-50 border border-red-300 text-red-800 rounded-xl hover:bg-red-100"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>Open Site Settings</span>
                </button>
              )}
            </div>
          </div>

          {notifPerm === 'denied' && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-[11px] text-red-900 space-y-2">
              <div className="font-semibold">
                Browser notifications are blocked for this site ({detectCurrentBrowserSiteSettingsGuide().browserLabel}).
              </div>
              {showRemSiteSettings ? (
                <div className="space-y-2 pt-1">
                  {detectCurrentBrowserSiteSettingsGuide().origin && (
                    <div className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-white border border-red-200">
                      <span className="font-mono text-[#291D14] truncate">
                        {detectCurrentBrowserSiteSettingsGuide().origin}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard
                            .writeText(detectCurrentBrowserSiteSettingsGuide().origin)
                            .catch(() => {});
                          setCopiedRemOrigin(true);
                          if (copiedRemTimerRef.current !== null) window.clearTimeout(copiedRemTimerRef.current);
                          copiedRemTimerRef.current = window.setTimeout(() => setCopiedRemOrigin(false), 2000);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 font-semibold text-[#9A3412]"
                      >
                        {copiedRemOrigin ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedRemOrigin ? 'Copied' : 'Copy Site URL'}</span>
                      </button>
                    </div>
                  )}
                  <ol className="list-decimal list-inside space-y-1">
                    {detectCurrentBrowserSiteSettingsGuide().shortSteps.map((s) => (
                      <li key={s}>{s}</li>
                    ))}
                  </ol>
                </div>
              ) : (
                <div>
                  Click <strong>Open Site Settings</strong> above to view the shortest unblock steps — updates apply automatically without logging out.
                </div>
              )}
            </div>
          )}

          {/* Background Web Push (VAPID) Controls */}
          <div className="pt-3 border-t border-amber-200/70 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-bold text-[#291D14]">
                Background Web Push Alerts (Closed-Browser / PWA)
              </div>
              <div className="text-[11px] text-[#6E4E37]">
                {!pushSupported
                  ? 'Web Push is unavailable in this browser/session (requires HTTPS/localhost with Push API).'
                  : diagnostics?.pushStatus === 'configuration_error'
                    ? `Server Web Push has a VAPID configuration error (${diagnostics.pushError || 'check server VAPID keys'}). In-app & foreground alerts still work.`
                    : diagnostics?.pushStatus === 'not_configured'
                      ? 'Background Web Push is not configured on the server yet. In-app chimes & open-tab alerts remain active.'
                      : pushSubscribed
                        ? 'Active: This device receives background push notifications even when VyapaarVoice tab is closed.'
                        : 'Not subscribed on this device yet. Enable to receive due-reminder pushes in background.'}
              </div>
            </div>
            {pushSupported && (
              <div className="flex flex-wrap items-center gap-2">
                {!pushSubscribed ? (
                  <button
                    type="button"
                    disabled={pushBusy}
                    onClick={async () => {
                      setPushBusy(true);
                      setError(null);
                      const res = await subscribeBrowserToPush(apiHeaders);
                      setNotifPerm(res.permission);
                      setPushSubscribed(res.subscribed);
                      setPushBusy(false);
                      if (res.subscribed) {
                        setStatusMsg('Background Web Push enabled on this browser.');
                      } else if (res.error) {
                        setError(res.error);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
                  >
                    {pushBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BellRing className="w-3.5 h-3.5" />}
                    <span>Enable Background Web Push</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={pushBusy}
                      onClick={async () => {
                        setPushBusy(true);
                        setError(null);
                        try {
                          const res = await sendTestPushNotification(apiHeaders);
                          setStatusMsg(
                            res.sent > 0
                              ? `Test push delivered to ${res.sent} subscribed device(s).`
                              : 'Push triggered, but no active push subscription acknowledged delivery.'
                          );
                        } catch (err) {
                          setError(err instanceof Error ? err.message : 'Test push failed.');
                        } finally {
                          setPushBusy(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Send Test Push</span>
                    </button>
                    <button
                      type="button"
                      disabled={pushBusy}
                      onClick={async () => {
                        setPushBusy(true);
                        await unsubscribeBrowserPush(apiHeaders);
                        setPushSubscribed(false);
                        setPushBusy(false);
                        setStatusMsg('Background Web Push disabled on this device.');
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-stone-700 rounded-xl hover:bg-red-50 hover:text-red-700"
                    >
                      <span>Disable Push</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        <form onSubmit={handleCreateReminder} className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
            <Bell className="w-5 h-5 text-orange-600" />
            <h2 className="text-lg font-bold text-[#291D14]">{t.nav.reminders}</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <input
              type="text"
              required
              value={remTitle}
              onChange={(e) => setRemTitle(e.target.value)}
              placeholder="e.g., Collect payment from Ramesh Patil"
              className="lg:col-span-2 px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <select
              value={remCat}
              onChange={(e) => setRemCat(e.target.value as 'Payment' | 'Supplier' | 'Stock' | 'General')}
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            >
              <option value="Payment">Payment</option>
              <option value="Supplier">Supplier</option>
              <option value="Stock">Stock</option>
              <option value="General">General</option>
            </select>
            <input
              type="date"
              value={remDate}
              onChange={(e) => setRemDate(e.target.value)}
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <CircularClockTimePicker
              value={remTime}
              onChange={setRemTime}
              ariaLabel="New reminder time"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-5 py-2.5 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>Add Reminder</span>
            </button>
          </div>
        </form>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-base font-bold text-[#291D14]">Your Reminders</h3>
              {highlightReminderId && (
                <button
                  type="button"
                  onClick={onClearHighlightReminder}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold bg-orange-100 text-orange-800 rounded-md"
                >
                  <span>Opened from notification</span>
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="inline-flex p-1 bg-amber-100/80 rounded-xl text-xs">
              <button
                type="button"
                onClick={() => setRemFilter('pending')}
                className={`px-3 py-1 rounded-lg font-medium ${remFilter === 'pending' ? 'bg-[#FFFDF5] text-[#291D14] shadow-sm' : 'text-[#6E4E37]'}`}
              >
                Pending ({snapshot.reminders.filter((r) => !r.isCompleted).length})
              </button>
              <button
                type="button"
                onClick={() => setRemFilter('completed')}
                className={`px-3 py-1 rounded-lg font-medium ${remFilter === 'completed' ? 'bg-[#FFFDF5] text-[#291D14] shadow-sm' : 'text-[#6E4E37]'}`}
              >
                Completed ({snapshot.reminders.filter((r) => r.isCompleted).length})
              </button>
            </div>
          </div>

          {shownReminders.length === 0 ? (
            <p className="text-xs text-[#6E4E37] py-6 text-center">No {remFilter} reminders.</p>
          ) : (
            <div className="space-y-2.5">
              {shownReminders.map((r) => {
                const isHighlighted = highlightReminderId === r.id;
                const isEditing = editingRemId === r.id;
                return (
                  <div
                    key={r.id}
                    ref={(el) => {
                      reminderRefs.current[r.id] = el;
                    }}
                    className={`p-3.5 rounded-xl border transition-all ${
                      isHighlighted
                        ? 'bg-amber-50 border-orange-500 ring-2 ring-orange-300/70'
                        : 'bg-[#FFFDF5] border-amber-200/80'
                    }`}
                  >
                    {isEditing ? (
                      <form onSubmit={handleSaveEditReminder} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-center">
                        <input
                          type="text"
                          required
                          value={editRemTitle}
                          onChange={(e) => setEditRemTitle(e.target.value)}
                          className="lg:col-span-2 px-2.5 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
                        />
                        <select
                          value={editRemCat}
                          onChange={(e) => setEditRemCat(e.target.value as 'Payment' | 'Supplier' | 'Stock' | 'General')}
                          className="px-2.5 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
                        >
                          <option value="Payment">Payment</option>
                          <option value="Supplier">Supplier</option>
                          <option value="Stock">Stock</option>
                          <option value="General">General</option>
                        </select>
                        <input
                          type="date"
                          value={editRemDate}
                          onChange={(e) => setEditRemDate(e.target.value)}
                          className="px-2.5 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
                        />
                        <CircularClockTimePicker
                          compact
                          value={editRemTime}
                          onChange={setEditRemTime}
                          ariaLabel="Edit reminder time"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="submit"
                            disabled={busy}
                            className="px-3 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-lg"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingRemId(null)}
                            className="px-2.5 py-1.5 text-xs font-semibold text-stone-600 bg-stone-100 rounded-lg"
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            disabled={busyReminderId === r.id}
                            onClick={() => void handleToggleReminder(r.id)}
                            className={`w-6 h-6 rounded-md border flex items-center justify-center shrink-0 disabled:opacity-50 ${
                              r.isCompleted ? 'bg-orange-600 border-orange-600 text-white' : 'border-stone-300'
                            }`}
                          >
                            {busyReminderId === r.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-orange-600" />
                            ) : (
                              r.isCompleted && <Check className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <div>
                            <div className={`text-xs font-semibold ${r.isCompleted ? 'line-through text-stone-400' : 'text-stone-900'}`}>
                              {r.title}
                            </div>
                            <div className="text-[11px] text-stone-500 tabular-nums">
                              {r.category} · Due {r.dueDate} {r.dueTime ? formatDisplayClockTime(r.dueTime, '12h') : ''}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {!r.isCompleted && (
                            <>
                              <button
                                type="button"
                                disabled={busyReminderId === r.id}
                                onClick={() => void handleSnoozeReminder(r, 10)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg disabled:opacity-50"
                                title="Snooze 10 minutes"
                              >
                                <Clock className="w-3 h-3" />
                                <span>+10m</span>
                              </button>
                              <button
                                type="button"
                                disabled={busyReminderId === r.id}
                                onClick={() => void handleSnoozeReminder(r, 60)}
                                className="px-2.5 py-1.5 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg disabled:opacity-50"
                                title="Snooze 1 hour"
                              >
                                +1h
                              </button>
                              <button
                                type="button"
                                disabled={busyReminderId === r.id}
                                onClick={() => void handleSnoozeReminder(r, 1440)}
                                className="px-2.5 py-1.5 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg disabled:opacity-50"
                                title="Snooze until tomorrow"
                              >
                                Tomorrow
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            disabled={busyReminderId === r.id}
                            onClick={() => handleStartEditReminder(r)}
                            className="p-2 text-stone-700 hover:bg-amber-100 rounded-lg disabled:opacity-50"
                            title="Edit Reminder"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busyReminderId === r.id}
                            onClick={() => void handleDeleteReminder(r.id)}
                            className={`rounded-lg text-[11px] font-semibold disabled:opacity-50 ${
                              confirmDeleteRemId === r.id
                                ? 'px-2.5 py-1.5 bg-red-600 text-white'
                                : 'p-2 text-red-600 hover:bg-red-50'
                            }`}
                            title={confirmDeleteRemId === r.id ? 'Click again to confirm deletion' : 'Delete Reminder'}
                          >
                            {confirmDeleteRemId === r.id ? 'Confirm?' : <Trash2 className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'feedback') {
    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={handleSubmitFeedback} className="vv-surface-3d rounded-2xl p-6 space-y-3">
            <div className="flex items-center gap-2 border-b border-amber-200/60 pb-2">
              <MessageSquare className="w-4 h-4 text-orange-600" />
              <h3 className="text-base font-bold text-stone-900">Request Feature / Feedback</h3>
            </div>
            <input
              type="text"
              required
              value={fbTitle}
              onChange={(e) => setFbTitle(e.target.value)}
              placeholder="Feature title"
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={fbCategory}
                onChange={(e) => setFbCategory(e.target.value)}
                className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              >
                <option value="General">General</option>
                <option value="Billing & GST">Billing &amp; GST</option>
                <option value="Voice & AI">Voice &amp; AI</option>
                <option value="Inventory">Inventory</option>
                <option value="Udhaar & Payments">Udhaar &amp; Payments</option>
                <option value="Storefront & QR">Storefront &amp; QR</option>
              </select>
              <select
                value={fbPriority}
                onChange={(e) => setFbPriority(e.target.value as 'low' | 'medium' | 'high')}
                className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              >
                <option value="low">Low Priority</option>
                <option value="medium">Medium Priority</option>
                <option value="high">High Priority</option>
              </select>
            </div>
            <textarea
              rows={3}
              required
              value={fbDesc}
              onChange={(e) => setFbDesc(e.target.value)}
              placeholder="Describe how this would help your business..."
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Submit Feedback</span>
            </button>
          </form>

          <form onSubmit={handleSubmitIssue} className="vv-surface-3d rounded-2xl p-6 space-y-3">
            <div className="flex items-center gap-2 border-b border-amber-200/60 pb-2">
              <MessageSquare className="w-4 h-4 text-orange-600" />
              <h3 className="text-base font-bold text-[#291D14]">Report Bug / Support Issue</h3>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                required
                value={issTitle}
                onChange={(e) => setIssTitle(e.target.value)}
                placeholder="Issue summary"
                className="flex-1 min-w-[160px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
              <select
                value={issCategory}
                onChange={(e) => setIssCategory(e.target.value)}
                className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              >
                <option value="Bug / Defect">Bug / Defect</option>
                <option value="Login & OAuth">Login &amp; OAuth</option>
                <option value="Voice Mic">Voice Mic</option>
                <option value="Print / PDF">Print / PDF</option>
                <option value="Billing Support">Billing Support</option>
              </select>
              <select
                value={issSeverity}
                onChange={(e) => setIssSeverity(e.target.value as 'low' | 'medium' | 'high')}
                className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </div>
            <textarea
              rows={3}
              required
              value={issDesc}
              onChange={(e) => setIssDesc(e.target.value)}
              placeholder="Steps to reproduce or what went wrong..."
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold bg-[#7C2D12] hover:bg-[#5E210C] text-[#FFF8EB] rounded-xl disabled:opacity-60"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Report Issue</span>
            </button>
          </form>
        </div>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-3">
          <h3 className="text-base font-bold text-[#291D14]">
            Your Support Tickets &amp; Feedback ({snapshot.feedbackRequests.length + snapshot.issueReports.length})
          </h3>
          {snapshot.feedbackRequests.length === 0 && snapshot.issueReports.length === 0 ? (
            <p className="text-xs text-[#6E4E37]">No feedback or support tickets submitted yet.</p>
          ) : (
            <div className="space-y-2.5 text-xs">
              {snapshot.feedbackRequests.map((f) => (
                <div key={f.id} className="p-3.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-[#291D14]">
                      {f.referenceCode && (
                        <span className="font-mono text-[11px] bg-amber-100 text-amber-950 px-1.5 py-0.5 rounded mr-2">
                          {f.referenceCode}
                        </span>
                      )}
                      [Feedback{f.category ? ` · ${f.category}` : ''}] {f.title}
                    </div>
                    <span className="font-semibold text-orange-700 uppercase text-[11px]">{f.status}</span>
                  </div>
                  <div className="text-[#6E4E37]">{f.description}</div>
                  {f.adminResponse && (
                    <div className="mt-1.5 p-2.5 bg-amber-50 border border-amber-300/70 rounded-lg text-[#291D14]">
                      <span className="font-bold text-[#9A3412]">Support Reply: </span>
                      {f.adminResponse}
                    </div>
                  )}
                </div>
              ))}
              {snapshot.issueReports.map((i) => (
                <div key={i.id} className="p-3.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-[#291D14]">
                      {i.referenceCode && (
                        <span className="font-mono text-[11px] bg-amber-100 text-amber-950 px-1.5 py-0.5 rounded mr-2">
                          {i.referenceCode}
                        </span>
                      )}
                      [Issue · {i.severity}] {i.title}
                    </div>
                    <span className="font-semibold text-orange-700 uppercase text-[11px]">{i.status}</span>
                  </div>
                  <div className="text-[#6E4E37]">{i.description}</div>
                  {i.adminResponse && (
                    <div className="mt-1.5 p-2.5 bg-amber-50 border border-amber-300/70 rounded-lg text-[#291D14]">
                      <span className="font-bold text-[#9A3412]">Support Reply: </span>
                      {i.adminResponse}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Authenticated Admin Support Inbox */}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-orange-600" />
              <div>
                <h3 className="text-base font-bold text-[#291D14]">Support Admin Inbox (Staff Review)</h3>
                <p className="text-[11px] text-[#6E4E37]">
                  Protected by server-side admin verification (<code>ADMIN_EMAILS</code> or <code>ADMIN_SUPPORT_PASSCODE</code>).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                const next = !showAdminInbox;
                setShowAdminInbox(next);
                if (next && adminToken) {
                  void fetchAdminInbox();
                }
              }}
              className="px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200"
            >
              {showAdminInbox ? 'Hide Admin Inbox' : 'Open Admin Inbox'}
            </button>
          </div>

          {showAdminInbox && (
            <div className="space-y-4 pt-2 border-t border-amber-200/70">
              {!diagnostics?.adminSupportConfigured ? (
                <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950">
                  Admin Support Inbox is locked because neither <code>ADMIN_EMAILS</code> nor{' '}
                  <code>ADMIN_SUPPORT_PASSCODE</code> is configured in server environment variables.
                </div>
              ) : !adminActor ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={adminLoading}
                      onClick={() => void fetchAdminInbox(null)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                    >
                      <Shield className="w-3.5 h-3.5 text-orange-600" />
                      <span>Verify Signed-In Admin Email</span>
                    </button>
                    <span className="text-[11px] text-[#6E4E37]">or enter staff passcode:</span>
                  </div>
                  <form onSubmit={handleAdminUnlock} className="flex flex-wrap gap-2 max-w-md">
                    <input
                      type="password"
                      value={adminPasscode}
                      onChange={(e) => setAdminPasscode(e.target.value)}
                      placeholder="ADMIN_SUPPORT_PASSCODE"
                      className="flex-1 min-w-[180px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                    />
                    <button
                      type="submit"
                      disabled={adminLoading || !adminPasscode.trim()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>Unlock Inbox</span>
                    </button>
                  </form>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#9A3412]">Authenticated Admin: {adminActor}</span>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={adminKindFilter}
                        onChange={(e) => setAdminKindFilter(e.target.value)}
                        className="px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg text-xs"
                      >
                        <option value="all">All Types</option>
                        <option value="feedback">Feedback</option>
                        <option value="issue">Issues</option>
                      </select>
                      <select
                        value={adminStatusFilter}
                        onChange={(e) => setAdminStatusFilter(e.target.value)}
                        className="px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg text-xs"
                      >
                        <option value="all">All Statuses</option>
                        <option value="submitted">Submitted</option>
                        <option value="open">Open</option>
                        <option value="in_progress">In Progress</option>
                        <option value="resolved">Resolved</option>
                        <option value="closed">Closed</option>
                      </select>
                      <input
                        type="text"
                        value={adminSearch}
                        onChange={(e) => setAdminSearch(e.target.value)}
                        placeholder="Search ref or business..."
                        className="px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => void fetchAdminInbox()}
                        disabled={adminLoading}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-amber-100 text-amber-950 font-semibold rounded-lg"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${adminLoading ? 'animate-spin' : ''}`} />
                        <span>Refresh</span>
                      </button>
                    </div>
                  </div>

                  {adminTickets.length === 0 ? (
                    <p className="text-xs text-[#6E4E37] py-4">No support tickets match your current filter.</p>
                  ) : (
                    <div className="space-y-3 text-xs">
                      {adminTickets.map((tk) => {
                        const key = `${tk.kind}:${tk.id}`;
                        const draft = adminEdits[key] || {
                          status: tk.status,
                          priority: tk.priority,
                          adminResponse: tk.adminResponse || '',
                          internalNote: tk.internalNote || '',
                        };
                        return (
                          <div key={key} className="p-4 bg-[#FFFDF5] border border-amber-300/80 rounded-xl space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="font-bold text-[#291D14]">
                                <span className="font-mono text-[11px] bg-amber-100 px-1.5 py-0.5 rounded mr-2">
                                  {tk.referenceCode}
                                </span>
                                [{tk.kind.toUpperCase()} · {tk.category}] {tk.title}
                              </div>
                              <div className="text-[11px] text-[#6E4E37]">
                                {tk.businessName || tk.businessId} {tk.userEmail ? `· ${tk.userEmail}` : ''}
                              </div>
                            </div>
                            <p className="text-[#4A321F]">{tk.description}</p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-1">
                              <select
                                value={draft.status}
                                onChange={(e) =>
                                  setAdminEdits((prev) => ({
                                    ...prev,
                                    [key]: { ...draft, status: e.target.value },
                                  }))
                                }
                                className="px-2.5 py-1.5 bg-white border border-amber-300 rounded-lg"
                              >
                                <option value="submitted">Submitted</option>
                                <option value="open">Open</option>
                                <option value="in_progress">In Progress</option>
                                <option value="resolved">Resolved</option>
                                <option value="closed">Closed</option>
                              </select>
                              <select
                                value={draft.priority}
                                onChange={(e) =>
                                  setAdminEdits((prev) => ({
                                    ...prev,
                                    [key]: { ...draft, priority: e.target.value },
                                  }))
                                }
                                className="px-2.5 py-1.5 bg-white border border-amber-300 rounded-lg"
                              >
                                <option value="low">Low</option>
                                <option value="medium">Medium</option>
                                <option value="high">High</option>
                              </select>
                              <input
                                type="text"
                                value={draft.adminResponse}
                                onChange={(e) =>
                                  setAdminEdits((prev) => ({
                                    ...prev,
                                    [key]: { ...draft, adminResponse: e.target.value },
                                  }))
                                }
                                placeholder="Public response to shop owner..."
                                className="lg:col-span-2 px-2.5 py-1.5 bg-white border border-amber-300 rounded-lg"
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="text"
                                value={draft.internalNote}
                                onChange={(e) =>
                                  setAdminEdits((prev) => ({
                                    ...prev,
                                    [key]: { ...draft, internalNote: e.target.value },
                                  }))
                                }
                                placeholder="Internal staff note (hidden from shop owner)..."
                                className="flex-1 min-w-[200px] px-2.5 py-1.5 bg-white border border-amber-300 rounded-lg"
                              />
                              <button
                                type="button"
                                disabled={adminLoading}
                                onClick={() => void handleAdminSaveTicket(tk)}
                                className="px-3.5 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-lg"
                              >
                                Save Update
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'profile') {
    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}
        <form onSubmit={handleSaveProfile} className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
            <Store className="w-5 h-5 text-orange-600" />
            <h2 className="text-lg font-bold text-[#291D14]">{t.nav.profile}</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">Business Name</label>
              <input
                type="text"
                required
                value={profName}
                onChange={(e) => setProfName(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">Owner Name</label>
              <input
                type="text"
                required
                value={profOwner}
                onChange={(e) => setProfOwner(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">Business Type</label>
              <input
                type="text"
                value={profType}
                onChange={(e) => setProfType(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">Phone</label>
              <input
                type="text"
                value={profPhone}
                onChange={(e) => setProfPhone(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">WhatsApp Number</label>
              <input
                type="text"
                value={profWhatsapp}
                onChange={(e) => setProfWhatsapp(e.target.value)}
                placeholder="9823000000"
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">City / Location</label>
              <input
                type="text"
                value={profLoc}
                onChange={(e) => setProfLoc(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div>
              <label className="block font-medium text-[#5C4328] mb-1">Full Shop Address</label>
              <input
                type="text"
                value={profAddr}
                onChange={(e) => setProfAddr(e.target.value)}
                className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
            </div>
            <div className="flex items-center gap-2 pt-2">
              <input
                id="gstCheck"
                type="checkbox"
                checked={profGstReg}
                onChange={(e) => setProfGstReg(e.target.checked)}
              />
              <label htmlFor="gstCheck" className="font-medium text-[#291D14]">
                GST Registered Business
              </label>
            </div>
            {profGstReg && (
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">GSTIN</label>
                <input
                  type="text"
                  value={profGstin}
                  onChange={(e) => setProfGstin(e.target.value)}
                  placeholder="27ABCDE1234F1Z5"
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl font-mono"
                />
              </div>
            )}
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Save Profile</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  // SETTINGS MODE
  return (
    <div className="space-y-6">
      <div className="vv-surface-3d rounded-2xl p-6 space-y-5">
        <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
          <Settings className="w-5 h-5 text-orange-600" />
          <h2 className="text-lg font-bold text-[#291D14]">{t.nav.settings}</h2>
        </div>

        <div className="space-y-3 text-xs">
          <div className="font-bold text-[#291D14] flex items-center gap-1.5">
            <Globe className="w-4 h-4 text-orange-600" />
            <span>Preferred App &amp; Voice Language</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {SUPPORTED_LANGUAGES.map((l) => (
              <button
                key={l.code}
                type="button"
                onClick={() => onLanguageChange(l.code)}
                className={`p-3 rounded-xl border text-left ${
                  language === l.code ? 'vv-surface-butter border-orange-500 font-bold text-[#291D14]' : 'bg-[#FFFDF5] border-amber-200/80 text-[#4A321F]'
                }`}
              >
                <div>{l.nativeName}</div>
                <div className="text-[11px] text-[#6E4E37]">{l.englishName}</div>
              </button>
            ))}
          </div>
        </div>

        {notificationPreferences && onUpdateNotificationPreferences && (
          <NotificationSettingsSection
            apiHeaders={apiHeaders}
            preferences={notificationPreferences}
            diagnostics={diagnostics}
            onUpdatePreferences={onUpdateNotificationPreferences}
            onSendTestInAppNotification={onSendTestNotification || (async () => {})}
            onOpenNotificationHistory={onOpenNotificationHistory || (() => {})}
          />
        )}

        <div className="pt-4 border-t border-amber-200/60 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold text-[#291D14]">Environment &amp; Database Diagnostics</div>
            <div className="flex flex-wrap items-center gap-3">
              {isOwnerOrAdminAuthorized && (
                <button
                  type="button"
                  disabled={netDiagLoading}
                  onClick={() => void handleRunTemporaryNetworkCheck()}
                  className="text-[11px] font-semibold text-[#9A3412] underline hover:text-[#291D14] disabled:opacity-50"
                >
                  {netDiagLoading ? 'Checking Network Egress...' : 'Check Server Network Egress (Temporary)'}
                </button>
              )}
              {onRetryDiagnostics && (
                <button
                  type="button"
                  onClick={onRetryDiagnostics}
                  className="text-[11px] font-semibold text-[#9A3412] underline hover:text-[#291D14]"
                >
                  Recheck Services
                </button>
              )}
            </div>
          </div>
          {isOwnerOrAdminAuthorized && (netDiagError || netDiagResult) && (
            <div className="p-3 bg-[#FFFDF5] border border-amber-300/80 rounded-xl space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#291D14]">
                  Temporary Server Network Egress Output (Read-Only, Zero Keys)
                </span>
                {netDiagResult && (
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(JSON.stringify(netDiagResult, null, 2))
                        .then(() => setNetDiagCopied(true));
                    }}
                    className="text-[11px] font-semibold text-[#9A3412] underline hover:text-[#291D14]"
                  >
                    {netDiagCopied ? 'Copied Output' : 'Copy Output'}
                  </button>
                )}
              </div>
              {netDiagError && <div className="text-red-700">{netDiagError}</div>}
              {netDiagResult && (
                <pre className="p-2.5 bg-amber-50/70 border border-amber-200 rounded-lg overflow-x-auto text-[11px] text-[#291D14] leading-relaxed">
                  {JSON.stringify(netDiagResult, null, 2)}
                </pre>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between gap-2">
              <span>Supabase Auth</span>
              <span
                className={`font-semibold ${
                  diagnostics?.supabaseConfigured && diagnostics?.supabaseAuthReachable !== false
                    ? 'text-emerald-700'
                    : 'text-orange-700'
                }`}
              >
                {diagnosticsStatus === 'checking' && !diagnostics
                  ? 'Checking...'
                  : !diagnostics
                    ? 'Service Unavailable'
                    : !diagnostics.supabaseConfigured
                      ? 'Configuration Missing'
                      : diagnostics.supabaseAuthReachable === false
                        ? 'Service Unavailable'
                        : 'Connected'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between gap-2">
              <span>
                {diagnostics?.activeDatabaseBackend === 'mongodb' ? 'MongoDB Database' : 'PostgreSQL Schema'}
              </span>
              <span
                className={`font-semibold ${
                  diagnostics?.databaseReady || diagnostics?.supabaseSchemaReady
                    ? 'text-emerald-700'
                    : 'text-orange-700'
                }`}
              >
                {diagnosticsStatus === 'checking' && !diagnostics
                  ? 'Checking...'
                  : !diagnostics
                    ? 'Service Unavailable'
                    : diagnostics.databaseReady || diagnostics.supabaseSchemaReady
                      ? 'Connected'
                      : diagnostics.activeDatabaseBackend === 'mongodb'
                        ? diagnostics.mongodb?.configured
                          ? 'Service Unavailable'
                          : 'Configuration Missing'
                        : !diagnostics.supabaseAdminConfigured || (diagnostics.missingTables?.length ?? 0) > 0
                          ? 'Configuration Missing'
                          : 'Service Unavailable'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between gap-2">
              <span>Gemini AI &amp; Voice</span>
              <span
                className={`font-semibold ${
                  diagnostics?.geminiConfigured ? 'text-emerald-700' : 'text-orange-700'
                }`}
              >
                {diagnosticsStatus === 'checking' && !diagnostics
                  ? 'Checking...'
                  : !diagnostics
                    ? 'Service Unavailable'
                    : diagnostics.geminiConfigured
                      ? 'Connected'
                      : 'Configuration Missing'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between gap-2">
              <span>Background Web Push</span>
              <span
                className={`font-semibold ${
                  diagnostics?.pushStatus === 'configuration_error'
                    ? 'text-red-700'
                    : diagnostics?.vapidPublicKeyConfigured
                      ? 'text-emerald-700'
                      : 'text-orange-700'
                }`}
                title={diagnostics?.pushError || undefined}
              >
                {diagnosticsStatus === 'checking' && !diagnostics
                  ? 'Checking...'
                  : !diagnostics
                    ? 'Service Unavailable'
                    : diagnostics.pushStatus === 'configuration_error'
                      ? 'Config Error'
                      : diagnostics.vapidPublicKeyConfigured
                        ? 'Connected'
                        : 'Configuration Missing'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between sm:col-span-2 lg:col-span-4">
              <span>
                PWA Offline Worker (<code>{swStatus.scriptUrl}</code>)
              </span>
              <span
                className={`font-semibold ${
                  swStatus.phase === 'error'
                    ? 'text-red-700'
                    : swStatus.phase === 'active'
                      ? 'text-emerald-700'
                      : 'text-orange-700'
                }`}
              >
                {swStatus.phase === 'active'
                  ? 'Active & Offline Ready'
                  : swStatus.phase === 'registered' || swStatus.phase === 'installing'
                    ? 'Registered'
                    : swStatus.phase === 'dev-disabled'
                      ? 'Disabled in Dev Server'
                      : swStatus.phase === 'error'
                        ? `Failed: ${swStatus.error || 'Registration error'}`
                        : swStatus.phase === 'unsupported'
                          ? 'Unsupported Context'
                          : 'Initializing...'}
              </span>
            </div>
          </div>
          {swStatus.phase === 'error' && swStatus.error && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-red-800">
              Service Worker registration failed for <code>{swStatus.scriptUrl}</code> (scope{' '}
              <code>{swStatus.scope}</code>): {swStatus.error}
            </div>
          )}
          {diagnostics && !diagnostics.supabaseSchemaReady && (
            <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-950 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
              <span>
                To persist real business accounts in Supabase PostgreSQL, run{' '}
                <code>supabase/migrations/001_initial_schema.sql</code> in your Supabase SQL Editor.
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
