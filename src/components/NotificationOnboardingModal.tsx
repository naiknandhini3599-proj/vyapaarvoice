import React, { useEffect, useState } from 'react';
import {
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  IndianRupee,
  Loader2,
  Package,
  Settings,
  ShoppingBag,
  Sparkles,
  X,
} from 'lucide-react';
import type { NotificationPreferences } from '../../shared/types.ts';
import {
  detectCurrentBrowserSiteSettingsGuide,
  getBrowserNotificationPermission,
  getNotificationPermissionUiState,
  playNotificationChime,
  requestNotificationPermission,
  subscribeBrowserToPush,
  subscribeNotificationPermissionChanges,
} from '../utils/notifications.ts';

interface NotificationOnboardingModalProps {
  businessName: string;
  apiHeaders: Record<string, string>;
  preferences: NotificationPreferences;
  diagnosticsPushConfigured?: boolean;
  onSavePreferences: (patch: Partial<NotificationPreferences>) => Promise<void>;
  onClose: () => void;
}

export const NotificationOnboardingModal: React.FC<NotificationOnboardingModalProps> = ({
  businessName,
  apiHeaders,
  preferences,
  diagnosticsPushConfigured,
  onSavePreferences,
  onClose,
}) => {
  const [busy, setBusy] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [showHowToEnable, setShowHowToEnable] = useState(false);
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);

  const permUi = getNotificationPermissionUiState();
  const detectedGuide = detectCurrentBrowserSiteSettingsGuide();

  useEffect(() => {
    return subscribeNotificationPermissionChanges((nextPerm) => {
      setPermission(nextPerm);
      if (nextPerm === 'granted') {
        setShowHowToEnable(false);
        setFeedbackMsg(null);
        if (diagnosticsPushConfigured) {
          void subscribeBrowserToPush(apiHeaders).catch(() => {});
        }
        void onSavePreferences({ onboardingStatus: 'enabled' }).then(() => {
          onClose();
        });
      }
    });
  }, [apiHeaders, diagnosticsPushConfigured, onClose, onSavePreferences]);

  const highlights = [
    {
      icon: ShoppingBag,
      title: 'New customer orders',
      detail: 'Instant alerts when shoppers submit storefront orders',
    },
    {
      icon: IndianRupee,
      title: 'Payment received',
      detail: 'Confirmations for UPI, cash & Udhaar settlements',
    },
    {
      icon: Clock,
      title: 'Reminders',
      detail: 'Timely chimes & popups for payment & supplier follow-ups',
    },
    {
      icon: Package,
      title: 'Low-stock alerts',
      detail: 'Warnings when products run low or go out of stock',
    },
    {
      icon: Sparkles,
      title: 'Important business updates',
      detail: 'Expense spikes, ledger errors, AI briefings & support replies',
    },
  ];

  const handleEnable = async () => {
    setBusy(true);
    setFeedbackMsg(null);
    try {
      const currentPerm = getBrowserNotificationPermission();
      if (currentPerm === 'denied') {
        setPermission('denied');
        setShowHowToEnable(true);
        setFeedbackMsg(
          "Browser notifications are currently blocked. Enable them from your browser's site settings, then try again."
        );
        return;
      }

      const nextPerm =
        currentPerm === 'granted' ? 'granted' : await requestNotificationPermission();
      setPermission(nextPerm);

      if (nextPerm === 'granted') {
        if (diagnosticsPushConfigured) {
          await subscribeBrowserToPush(apiHeaders).catch(() => {});
        }
        await playNotificationChime({
          priority: 'normal',
          category: 'system',
          prefs: preferences,
          force: true,
        }).catch(() => {});
        await onSavePreferences({ onboardingStatus: 'enabled' });
        onClose();
        return;
      }

      if (nextPerm === 'denied') {
        setShowHowToEnable(true);
        setFeedbackMsg(
          'Notification permission was blocked. In-app alerts and sound chimes remain active, or follow the steps below to allow browser alerts.'
        );
        return;
      }

      if (nextPerm === 'unsupported') {
        await onSavePreferences({ onboardingStatus: 'enabled' });
        onClose();
        return;
      }

      setFeedbackMsg('Permission dialog was closed before allowing. You can click Enable Notifications again or choose Maybe Later.');
    } finally {
      setBusy(false);
    }
  };

  const handleMaybeLater = async () => {
    setBusy(true);
    try {
      await onSavePreferences({ onboardingStatus: 'later' });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vv-notif-onboarding-title"
    >
      <div className="vv-surface-3d w-full max-w-xl rounded-3xl p-6 sm:p-7 space-y-5 max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl vv-amber-glow text-white flex items-center justify-center shrink-0 shadow-sm">
              <BellRing className="w-5 h-5" />
            </div>
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#9A3412]">
                {businessName}
              </div>
              <h2 id="vv-notif-onboarding-title" className="text-lg sm:text-xl font-bold text-[#291D14]">
                Never Miss an Important Business Update!
              </h2>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleMaybeLater()}
            aria-label="Close notification onboarding"
            className="p-1.5 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs sm:text-sm text-[#4A321F] leading-relaxed">
          Stay informed about your business with instant notifications for new customer orders, payments, reminders, inventory alerts and important business activities.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {highlights.map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.title}
                className="flex items-start gap-2.5 p-3 rounded-2xl bg-[#FFFDF5] border border-amber-200/80"
              >
                <div className="w-8 h-8 rounded-xl bg-amber-100 text-orange-700 flex items-center justify-center shrink-0">
                  <Icon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-bold text-[#291D14]">{item.title}</div>
                  <div className="text-[11px] text-[#6E4E37] leading-snug">{item.detail}</div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="p-3 rounded-2xl vv-surface-butter border border-amber-300/70 text-xs text-[#3B2313] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-orange-600 shrink-0" />
            <span>
              Browser status: <strong>{permUi.label}</strong>
            </span>
          </div>
          {permission === 'denied' && (
            <button
              type="button"
              onClick={() => setShowHowToEnable((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#C2410C] hover:underline whitespace-nowrap shrink-0"
            >
              <Settings className="w-3.5 h-3.5" />
              <span>Open Site Settings</span>
            </button>
          )}
        </div>

        {feedbackMsg && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 leading-relaxed">
            {feedbackMsg}
          </div>
        )}

        {showHowToEnable && (
          <div className="p-4 bg-[#FFFDF5] border border-amber-300/80 rounded-2xl space-y-2.5 text-xs">
            <div className="font-bold text-[#291D14]">
              Allow Notifications in {detectedGuide.browserLabel}
            </div>
            {detectedGuide.origin && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-amber-50 border border-amber-200 text-[11px]">
                <span className="font-mono text-[#291D14] truncate">{detectedGuide.origin}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(detectedGuide.origin).catch(() => {});
                    setCopiedOrigin(true);
                    setTimeout(() => setCopiedOrigin(false), 2000);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white border border-amber-300 font-semibold text-[#9A3412]"
                >
                  {copiedOrigin ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedOrigin ? 'Copied' : 'Copy Site URL'}</span>
                </button>
              </div>
            )}
            <ol className="list-decimal list-inside text-[11px] text-[#4A321F] space-y-1 leading-relaxed">
              {detectedGuide.shortSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleMaybeLater()}
            className="px-4 py-2.5 min-h-[42px] text-xs font-semibold bg-[#FDECC2] border border-amber-400/70 text-[#3B2313] rounded-xl hover:bg-[#FDE2A4] whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            Maybe Later
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleEnable()}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[42px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <CheckCircle2 className="w-4 h-4" />
            )}
            <span>{permission === 'denied' ? 'Open Site Settings' : 'Enable Notifications'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
