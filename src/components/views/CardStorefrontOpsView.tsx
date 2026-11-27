import React, { useEffect, useState } from 'react';
import {
  Bell,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  MessageSquare,
  Plus,
  QrCode,
  Settings,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
} from 'lucide-react';
import QRCode from 'qrcode';
import type {
  BusinessCardRecord,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  SystemDiagnostics,
} from '../../../shared/types.ts';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';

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
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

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
  const [aiPrompt, setAiPrompt] = useState('');
  const [qrUrl, setQrUrl] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);

  // Reminder states
  const [remTitle, setRemTitle] = useState('');
  const [remCat, setRemCat] = useState<'Payment' | 'Supplier' | 'Stock' | 'General'>('Payment');
  const [remDate, setRemDate] = useState(new Date().toISOString().slice(0, 10));
  const [remTime, setRemTime] = useState('10:00');
  const [remFilter, setRemFilter] = useState<'pending' | 'completed'>('pending');

  // Feedback & Issue states
  const [fbTitle, setFbTitle] = useState('');
  const [fbDesc, setFbDesc] = useState('');
  const [issTitle, setIssTitle] = useState('');
  const [issSeverity, setIssSeverity] = useState<'low' | 'medium' | 'high'>('medium');
  const [issDesc, setIssDesc] = useState('');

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
    typeof window !== 'undefined' ? `${window.location.origin}/?store=${encodeURIComponent(storeSlug)}` : '';

  useEffect(() => {
    setTemplateId(snapshot.businessCard.templateId || 'golden-3d');
    setTagline(snapshot.businessCard.tagline || '');
    setDescription(snapshot.businessCard.description || '');
    setOpeningHours(snapshot.businessCard.openingHours || '8:00 AM - 9:30 PM');
    setCardAddress(snapshot.businessCard.address || snapshot.business.location || '');
    setCardContact(snapshot.businessCard.contactNumber || snapshot.business.phone || '');
    setIsPublished(Boolean(snapshot.businessCard.isPublished));
  }, [snapshot.businessCard, snapshot.business.location, snapshot.business.phone]);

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
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/reminders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ title: remTitle.trim(), category: remCat, dueDate: remDate, dueTime: remTime }),
      });
      if (!json.snapshot) throw new Error('Failed to create reminder.');
      onSnapshotUpdate(json.snapshot);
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
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(`/api/reminders/${id}/toggle`, {
        method: 'PATCH',
        headers: { ...apiHeaders },
      });
      if (json.snapshot) onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update reminder.');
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
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ title: fbTitle.trim(), description: fbDesc.trim() }),
      });
      if (!json.snapshot) throw new Error('Submission failed.');
      onSnapshotUpdate(json.snapshot);
      setFbTitle('');
      setFbDesc('');
      setStatusMsg('Feature feedback submitted.');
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
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ title: issTitle.trim(), severity: issSeverity, description: issDesc.trim() }),
      });
      if (!json.snapshot) throw new Error('Issue submission failed.');
      onSnapshotUpdate(json.snapshot);
      setIssTitle('');
      setIssDesc('');
      setStatusMsg('Issue report submitted.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit issue.');
    } finally {
      setBusy(false);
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
            <div className={`rounded-3xl p-6 border shadow-xl space-y-5 ${cardBg}`}>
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

            <div className="vv-surface-3d rounded-2xl p-4 space-y-3 text-xs">
              <div className="font-semibold text-[#291D14]">Shareable Storefront Link</div>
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
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-amber-100 text-amber-950 font-semibold rounded-xl"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLink ? 'Copied' : 'Copy Link'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenPublicStore(storeSlug)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 vv-amber-glow text-white font-semibold rounded-xl"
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
    const activeItems = snapshot.products.filter((p) => p.isActive);
    return (
      <div className="space-y-6">
        <div className="vv-surface-3d rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <ShoppingBag className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.storefront}</h2>
              <p className="text-xs text-stone-500">
                Status: {snapshot.businessCard.isPublished ? 'Published Publicly' : 'Draft (Hidden)'} · Slug: {storeSlug}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {!snapshot.businessCard.isPublished && (
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSaveCard(undefined, true)}
                className="px-4 py-2 text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl"
              >
                Publish Storefront Now
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenPublicStore(storeSlug)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Preview Customer Storefront</span>
            </button>
          </div>
        </div>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <h3 className="text-base font-bold text-stone-900">
            Catalogue Items Listed on Storefront ({activeItems.length})
          </h3>
          {activeItems.length === 0 ? (
            <p className="text-sm text-stone-500 py-6">{t.empty.noProducts}</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {activeItems.map((p) => (
                <div key={p.id} className="p-4 bg-[#FFFDF5] border border-amber-300/75 rounded-xl flex justify-between items-center">
                  <div>
                    <div className="font-semibold text-sm text-[#291D14]">{p.name}</div>
                    <div className="text-xs text-[#6E4E37]">
                      {p.category} · {p.availableStock > 0 ? 'In Stock' : 'Out of Stock'}
                    </div>
                  </div>
                  <div className="text-right font-mono font-bold text-orange-700 text-sm tabular-nums">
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
              className="inline-flex items-center gap-1.5 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Reminder</span>
            </button>
          </div>
        </form>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-[#291D14]">Your Reminders</h3>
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
            <div className="space-y-2">
              {shownReminders.map((r) => (
                <div key={r.id} className="p-3.5 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleToggleReminder(r.id)}
                      className={`w-5 h-5 rounded-md border flex items-center justify-center ${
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
                  <button
                    type="button"
                    onClick={() => handleDeleteReminder(r.id)}
                    className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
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
            <textarea
              rows={3}
              required
              value={fbDesc}
              onChange={(e) => setFbDesc(e.target.value)}
              placeholder="Describe how this would help your business..."
              className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
            />
            <button type="submit" disabled={busy} className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl">
              Submit Feedback
            </button>
          </form>

          <form onSubmit={handleSubmitIssue} className="vv-surface-3d rounded-2xl p-6 space-y-3">
            <div className="flex items-center gap-2 border-b border-amber-200/60 pb-2">
              <MessageSquare className="w-4 h-4 text-orange-600" />
              <h3 className="text-base font-bold text-[#291D14]">Report Bug / Support Issue</h3>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                required
                value={issTitle}
                onChange={(e) => setIssTitle(e.target.value)}
                placeholder="Issue summary"
                className="flex-1 px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl"
              />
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
            <button type="submit" disabled={busy} className="px-4 py-2 text-xs font-semibold bg-[#7C2D12] hover:bg-[#5E210C] text-[#FFF8EB] rounded-xl">
              Report Issue
            </button>
          </form>
        </div>

        <div className="vv-surface-3d rounded-2xl p-6 space-y-3">
          <h3 className="text-base font-bold text-[#291D14]">
            Submitted Feedback &amp; Issues ({snapshot.feedbackRequests.length + snapshot.issueReports.length})
          </h3>
          {snapshot.feedbackRequests.length === 0 && snapshot.issueReports.length === 0 ? (
            <p className="text-xs text-[#6E4E37]">No feedback or support tickets submitted yet.</p>
          ) : (
            <div className="space-y-2 text-xs">
              {snapshot.feedbackRequests.map((f) => (
                <div key={f.id} className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex justify-between gap-3">
                  <div>
                    <div className="font-semibold text-[#291D14]">[Feedback] {f.title}</div>
                    <div className="text-[#6E4E37] mt-0.5">{f.description}</div>
                  </div>
                  <span className="font-semibold text-orange-700 shrink-0">{f.status}</span>
                </div>
              ))}
              {snapshot.issueReports.map((i) => (
                <div key={i.id} className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex justify-between gap-3">
                  <div>
                    <div className="font-semibold text-[#291D14]">
                      [Issue · {i.severity}] {i.title}
                    </div>
                    <div className="text-[#6E4E37] mt-0.5">{i.description}</div>
                  </div>
                  <span className="font-semibold text-orange-700 shrink-0">{i.status}</span>
                </div>
              ))}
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
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
              <span>Supabase Auth</span>
              <span className="font-semibold text-orange-700">
                {diagnostics?.supabaseConfigured ? 'Connected' : 'Missing'}
              </span>
            </div>
            <div className="p-3 bg-[#FFFDF5] border border-amber-200/80 rounded-xl flex items-center justify-between">
              <span>17-Table PostgreSQL Schema</span>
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
          </div>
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
