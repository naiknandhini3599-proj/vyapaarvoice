import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  MessageSquare,
  Pencil,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Send,
  Settings,
  Shield,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import type {
  BusinessCardRecord,
  BusinessReminderRecord,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  SupportTicketItem,
  SystemDiagnostics,
} from '../../../shared/types.ts';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';
import { apiMutationWithOfflineQueue } from '../../lib/offlineSync.ts';
import { getSwRegistrationStatus, type SwRegistrationStatus } from '../../lib/swRegistration.ts';
import { downloadBusinessCardPdf, printTargetOnly } from '../../utils/pdfPrint.ts';
import {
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
  unsubscribeBrowserPush,
} from '../../utils/notifications.ts';

interface CardStorefrontOpsViewProps {
  mode: 'business_card' | 'storefront' | 'reminders' | 'feedback' | 'profile' | 'settings';
  snapshot: BusinessWorkspaceSnapshot;
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  t: TranslationPack;
  diagnostics: SystemDiagnostics | null;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
  onOpenPublicStore: (slug: string) => void;
  highlightReminderId?: string | null;
  onClearHighlightReminder?: () => void;
}

export const CardStorefrontOpsView: React.FC<CardStorefrontOpsViewProps> = ({
  mode,
  snapshot,
  language,
  onLanguageChange,
  t,
  diagnostics,
  apiHeaders,
  onSnapshotUpdate,
  onOpenPublicStore,
  highlightReminderId,
  onClearHighlightReminder,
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
  const [tagline, setTagline] = useState(snapshot.businessCard.tagline || '');
  const [description, setDescription] = useState(snapshot.businessCard.description || '');
  const [openingHours, setOpeningHours] = useState(snapshot.businessCard.openingHours || '8:00 AM - 9:30 PM');
  const [cardAddress, setCardAddress] = useState(snapshot.businessCard.address || snapshot.business.location || '');
  const [cardContact, setCardContact] = useState(snapshot.businessCard.contactNumber || snapshot.business.phone || '');
  const [isPublished, setIsPublished] = useState(Boolean(snapshot.businessCard.isPublished));
  const [allowPickup, setAllowPickup] = useState(snapshot.businessCard.allowPickup !== false);
  const [allowDelivery, setAllowDelivery] = useState(snapshot.businessCard.allowDelivery !== false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [qrUrl, setQrUrl] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);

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
  const [pushSupported] = useState<boolean>(() => isPushSupported());
  const [pushSubscribed, setPushSubscribed] = useState<boolean>(false);
  const [pushBusy, setPushBusy] = useState(false);
  const reminderRefs = useRef<Record<string, HTMLDivElement | null>>({});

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

  // Business Profile states
  const [profName, setProfName] = useState(snapshot.business.name);
  const [profOwner, setProfOwner] = useState(snapshot.business.ownerName);
  const [profType, setProfType] = useState(snapshot.business.businessType);
  const [profLoc, setProfLoc] = useState(snapshot.business.location);
  const [profAddr, setProfAddr] = useState(snapshot.business.address);
  const [profPhone, setProfPhone] = useState(snapshot.business.phone);
  const [profGstReg, setProfGstReg] = useState(snapshot.business.gstRegistered);
  const [profGstin, setProfGstin] = useState(snapshot.business.gstin || '');

  const storeSlug = snapshot.businessCard.publicSlug || snapshot.business.slug;
  const publicStoreUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/store/${encodeURIComponent(storeSlug)}` : '';

  useEffect(() => {
    setTemplateId(snapshot.businessCard.templateId || 'golden-3d');
    setTagline(snapshot.businessCard.tagline || '');
    setDescription(snapshot.businessCard.description || '');
    setOpeningHours(snapshot.businessCard.openingHours || '8:00 AM - 9:30 PM');
    setCardAddress(snapshot.businessCard.address || snapshot.business.location || '');
    setCardContact(snapshot.businessCard.contactNumber || snapshot.business.phone || '');
    setIsPublished(Boolean(snapshot.businessCard.isPublished));
    setAllowPickup(snapshot.businessCard.allowPickup !== false);
    setAllowDelivery(snapshot.businessCard.allowDelivery !== false);
  }, [snapshot.businessCard, snapshot.business.location, snapshot.business.phone]);

  useEffect(() => {
    if (mode !== 'reminders' || !pushSupported) return;
    void getExistingPushSubscription().then((sub) => {
      setPushSubscribed(Boolean(sub));
    });
  }, [mode, pushSupported]);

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
    setProfGstReg(snapshot.business.gstRegistered);
    setProfGstin(snapshot.business.gstin || '');
  }, [snapshot.business]);

  useEffect(() => {
    if (!publicStoreUrl) return;
    QRCode.toDataURL(publicStoreUrl, { width: 170, margin: 1 })
      .then((url) => setQrUrl(url))
      .catch(() => {});
  }, [publicStoreUrl]);

  const handleAiDraftCard = async () => {
    if (!aiPrompt.trim()) return;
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
      setBusy(false);
    }
  };

  const handleSaveCard = async (e?: React.FormEvent, publishOverride?: boolean) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    const nextPublish = publishOverride !== undefined ? publishOverride : isPublished;
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/business-card', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          templateId,
          tagline: tagline.trim(),
          description: description.trim(),
          openingHours: openingHours.trim(),
          address: cardAddress.trim(),
          contactNumber: cardContact.trim(),
          isPublished: nextPublish,
          publicSlug: storeSlug,
          allowPickup,
          allowDelivery,
        }),
      });
      if (!json.snapshot) throw new Error('Failed to save business card.');
      onSnapshotUpdate(json.snapshot);
      setIsPublished(nextPublish);
      setStatusMsg('Digital Business Card & Storefront updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remTitle.trim()) return;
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
      }
      setRemTitle('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create reminder.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleReminder = async (id: string) => {
    setBusy(true);
    setError(null);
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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update reminder.');
    } finally {
      setBusy(false);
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
    if (!editingRemId || !editRemTitle.trim()) return;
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
      setBusy(false);
    }
  };

  const handleSnoozeReminder = async (r: BusinessReminderRecord, minutes: number) => {
    setBusy(true);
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
      setBusy(false);
    }
  };

  const handleDeleteReminder = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(`/api/reminders/${id}`, {
        method: 'DELETE',
        headers: { ...apiHeaders },
      });
      if (json.snapshot) onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete reminder.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fbTitle.trim() || !fbDesc.trim()) return;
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
      setBusy(false);
    }
  };

  const handleSubmitIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issTitle.trim() || !issDesc.trim()) return;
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
    if (!adminPasscode.trim()) return;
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
      setAdminLoading(false);
    }
  };

  const handleAdminSaveTicket = async (tk: SupportTicketItem) => {
    const key = `${tk.kind}:${tk.id}`;
    const draft = adminEdits[key];
    if (!draft) return;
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
      setAdminLoading(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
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

    return (
      <div className="space-y-6">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>}
        {statusMsg && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form onSubmit={(e) => handleSaveCard(e)} className="lg:col-span-7 vv-surface-3d rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-amber-200/60 pb-3">
              <div className="flex items-center gap-2">
                <QrCode className="w-5 h-5 text-orange-600" />
                <h2 className="text-lg font-bold text-stone-900">{t.nav.business_card}</h2>
              </div>
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-stone-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isPublished}
                  onChange={(e) => setIsPublished(e.target.checked)}
                />
                <span>Published Publicly</span>
              </label>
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
                  className="px-3.5 py-2 text-xs font-semibold text-white vv-amber-glow rounded-lg shrink-0"
                >
                  Generate
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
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
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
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
                <label className="block font-medium text-[#5C4328] mb-1">Description</label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Contact Phone</label>
                <input
                  type="text"
                  value={cardContact}
                  onChange={(e) => setCardContact(e.target.value)}
                  className="w-full px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
                />
              </div>
              <div>
                <label className="block font-medium text-[#5C4328] mb-1">Shop Address</label>
                <input
                  type="text"
                  value={cardAddress}
                  onChange={(e) => setCardAddress(e.target.value)}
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
                className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Save &amp; Update Card</span>
              </button>
            </div>
          </form>

          {/* Live 3D Card + Scannable QR Preview */}
          <div className="lg:col-span-5 space-y-4">
            <div
              id="vv-card-print"
              className={`rounded-3xl p-6 border shadow-xl space-y-5 ${cardBg}`}
            >
              <div className="space-y-1">
                <div className="text-xs font-semibold uppercase tracking-wider opacity-80">
                  {snapshot.business.businessType}
                </div>
                <div className="text-2xl font-bold">{snapshot.business.name}</div>
                {tagline && <div className="text-sm font-medium opacity-90">{tagline}</div>}
                {description && <div className="text-xs opacity-80 pt-1 leading-relaxed">{description}</div>}
              </div>

              <div className="flex items-center justify-between gap-4 pt-3 border-t border-current/15">
                <div className="space-y-1 text-xs opacity-90">
                  <div>{openingHours}</div>
                  <div>{cardContact || snapshot.business.phone || 'Contact on visit'}</div>
                  <div>{cardAddress || snapshot.business.location}</div>
                </div>
                {qrUrl && (
                  <div className="bg-[#FFFDF5] p-2 rounded-xl shrink-0 shadow-sm">
                    <img src={qrUrl} alt="Business Card QR Code" className="w-24 h-24" />
                  </div>
                )}
              </div>
            </div>

            <div className="no-print vv-surface-3d rounded-2xl p-4 space-y-3 text-xs">
              <div className="font-semibold text-[#291D14]">Share, Print &amp; Export Card</div>
              <div className="font-mono text-[11px] vv-surface-butter px-3 py-2 rounded-lg truncate text-[#4A2511]">
                {publicStoreUrl}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(publicStoreUrl).catch(() => {});
                    setCopiedLink(true);
                    setTimeout(() => setCopiedLink(false), 2000);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-amber-100 text-amber-950 font-semibold rounded-xl"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLink ? 'Copied' : 'Copy Link'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => printTargetOnly('vv-card-print')}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70"
                >
                  <Printer className="w-3.5 h-3.5 text-orange-600" />
                  <span>Print Card</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void downloadBusinessCardPdf(
                      snapshot.business,
                      {
                        ...snapshot.businessCard,
                        templateId,
                        tagline: tagline.trim(),
                        description: description.trim(),
                        openingHours: openingHours.trim(),
                        address: cardAddress.trim(),
                        contactNumber: cardContact.trim(),
                      },
                      qrUrl
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] font-semibold rounded-xl hover:bg-amber-100/70"
                >
                  <Download className="w-3.5 h-3.5 text-orange-600" />
                  <span>Save PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenPublicStore(storeSlug)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] vv-amber-glow text-white font-semibold rounded-xl"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Live Storefront</span>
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
    return (
      <div className="space-y-6">
        <div className="vv-surface-3d rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <ShoppingBag className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.storefront}</h2>
              <p className="text-xs text-stone-500">
                Status: {snapshot.businessCard.isPublished ? 'Published Publicly' : 'Draft (Hidden)'} · Slug: {storeSlug} ·{' '}
                {inStockCount} in stock
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {!snapshot.businessCard.isPublished && (
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSaveCard(undefined, true)}
                className="px-4 py-2 min-h-[40px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl"
              >
                Publish Storefront Now
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenPublicStore(storeSlug)}
              className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Preview Customer Storefront</span>
            </button>
          </div>
        </div>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <h3 className="text-base font-bold text-stone-900">
            Catalogue Items Listed for Storefront ({activeItems.length})
          </h3>
          {activeItems.length === 0 ? (
            <p className="text-sm text-stone-500 py-6">{t.empty.noProducts}</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {activeItems.map((p) => (
                <div key={p.id} className="p-4 bg-[#FFFDF5] border border-amber-300/75 rounded-xl flex justify-between items-center gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-[#291D14] truncate">{p.name}</div>
                    <div className="text-xs text-[#6E4E37]">
                      {p.category} ·{' '}
                      {p.availableStock > 0
                        ? `In Stock (${p.availableStock} ${p.unit})`
                        : 'Out of Stock (Hidden from customers)'}
                    </div>
                  </div>
                  <div className="text-right font-mono font-bold text-orange-700 text-sm tabular-nums shrink-0">
                    ₹{p.sellingPrice}/{p.unit}
                  </div>
                </div>
              ))}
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
              {notifPerm !== 'granted' && notifPerm !== 'unsupported' && (
                <button
                  type="button"
                  onClick={async () => {
                    const perm = await requestNotificationPermission();
                    setNotifPerm(perm);
                    if (perm === 'granted') {
                      setStatusMsg('Browser notification permission granted.');
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                >
                  <Bell className="w-3.5 h-3.5" />
                  <span>{notifPerm === 'denied' ? 'Retry Permission' : 'Enable Browser Alerts'}</span>
                </button>
              )}
            </div>
          </div>

          {notifPerm === 'denied' && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-[11px] text-red-800 space-y-1">
              <div className="font-semibold">Browser notifications are currently blocked for this site.</div>
              <div>
                Click the Lock / Site Info icon in your browser address bar → <strong>Site Settings</strong> → set{' '}
                <strong>Notifications</strong> to <strong>Allow</strong>, then tap <strong>Retry Permission</strong> above.
              </div>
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
            <input
              type="time"
              value={remTime}
              onChange={(e) => setRemTime(e.target.value)}
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-5 py-2.5 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              <Plus className="w-3.5 h-3.5" />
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
                        <input
                          type="time"
                          value={editRemTime}
                          onChange={(e) => setEditRemTime(e.target.value)}
                          className="px-2.5 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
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
                            onClick={() => handleToggleReminder(r.id)}
                            className={`w-6 h-6 rounded-md border flex items-center justify-center shrink-0 ${
                              r.isCompleted ? 'bg-orange-600 border-orange-600 text-white' : 'border-stone-300'
                            }`}
                          >
                            {r.isCompleted && <Check className="w-3.5 h-3.5" />}
                          </button>
                          <div>
                            <div className={`text-xs font-semibold ${r.isCompleted ? 'line-through text-stone-400' : 'text-stone-900'}`}>
                              {r.title}
                            </div>
                            <div className="text-[11px] text-stone-500">
                              {r.category} · Due {r.dueDate} {r.dueTime || ''}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {!r.isCompleted && (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSnoozeReminder(r, 10)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg"
                                title="Snooze 10 minutes"
                              >
                                <Clock className="w-3 h-3" />
                                <span>+10m</span>
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSnoozeReminder(r, 60)}
                                className="px-2 py-1 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg"
                                title="Snooze 1 hour"
                              >
                                +1h
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSnoozeReminder(r, 1440)}
                                className="px-2 py-1 text-[11px] font-semibold bg-amber-100/80 hover:bg-amber-200 text-amber-950 rounded-lg"
                                title="Snooze until tomorrow"
                              >
                                Tomorrow
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => handleStartEditReminder(r)}
                            className="p-2 text-stone-700 hover:bg-amber-100 rounded-lg"
                            title="Edit Reminder"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteReminder(r.id)}
                            className="p-2 text-red-600 hover:bg-red-50 rounded-lg"
                            title="Delete Reminder"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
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
            <button type="submit" disabled={busy} className="px-4 py-2 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl">
              Submit Feedback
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
            <button type="submit" disabled={busy} className="px-4 py-2 min-h-[40px] text-xs font-semibold bg-[#7C2D12] hover:bg-[#5E210C] text-[#FFF8EB] rounded-xl">
              Report Issue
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

        <div className="pt-4 border-t border-amber-200/60 space-y-2.5 text-xs">
          <div className="font-bold text-[#291D14]">Environment &amp; Database Diagnostics</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
              <span>Supabase Auth</span>
              <span className="font-semibold text-orange-700">
                {diagnostics?.supabaseConfigured ? 'Connected' : 'Missing'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
              <span>PostgreSQL Schema</span>
              <span className="font-semibold text-orange-700">
                {diagnostics?.supabaseSchemaReady ? 'Ready' : 'Migration Needed'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
              <span>Gemini AI &amp; Voice</span>
              <span className="font-semibold text-orange-700">
                {diagnostics?.geminiConfigured ? 'Connected' : 'Missing'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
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
                {diagnostics?.pushStatus === 'configuration_error'
                  ? 'Config Error'
                  : diagnostics?.vapidPublicKeyConfigured
                    ? 'Ready'
                    : 'Not Set'}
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
