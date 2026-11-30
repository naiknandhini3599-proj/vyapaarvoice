import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Bell,
  BellRing,
  CheckCircle2,
  ExternalLink,
  Loader2,
  MonitorSmartphone,
  Send,
  Settings,
  Sliders,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  NotificationCategory,
  NotificationPreferences,
  PushSubscriptionDevice,
  SystemDiagnostics,
} from '../../shared/types.ts';
import {
  ALL_NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_META,
} from '../../shared/notifications.ts';
import {
  detectCurrentBrowserSiteSettingsGuide,
  getBrowserEnableNotificationSteps,
  getExistingPushSubscription,
  getNotificationPermissionUiState,
  isPushSupported,
  playNotificationChime,
  requestNotificationPermission,
  sendTestPushNotification,
  subscribeBrowserToPush,
  subscribeNotificationPermissionChanges,
  unsubscribeBrowserPush,
} from '../utils/notifications.ts';
import { fetchPushDevices, removePushDevice } from '../lib/notificationsClient.ts';

interface NotificationSettingsSectionProps {
  apiHeaders: Record<string, string>;
  preferences: NotificationPreferences;
  diagnostics: SystemDiagnostics | null;
  onUpdatePreferences: (patch: Partial<NotificationPreferences>) => Promise<void>;
  onSendTestInAppNotification: () => Promise<void>;
  onOpenNotificationHistory: () => void;
}

export const NotificationSettingsSection: React.FC<NotificationSettingsSectionProps> = ({
  apiHeaders,
  preferences,
  diagnostics,
  onUpdatePreferences,
  onSendTestInAppNotification,
  onOpenNotificationHistory,
}) => {
  const [permState, setPermState] = useState(() => getNotificationPermissionUiState());
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [devices, setDevices] = useState<PushSubscriptionDevice[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  const [showHowToEnableModal, setShowHowToEnableModal] = useState(false);
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const [soundTesting, setSoundTesting] = useState(false);
  const [autoplayWarning, setAutoplayWarning] = useState(false);
  const [inAppTestBusy, setInAppTestBusy] = useState(false);
  const [thresholdInput, setThresholdInput] = useState<string>(
    preferences.lowStockThresholdOverride !== null && preferences.lowStockThresholdOverride !== undefined
      ? String(preferences.lowStockThresholdOverride)
      : ''
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pushSupported = isPushSupported();
  const browserSteps = getBrowserEnableNotificationSteps();
  const detectedGuide = detectCurrentBrowserSiteSettingsGuide();

  useEffect(() => {
    setThresholdInput(
      preferences.lowStockThresholdOverride !== null && preferences.lowStockThresholdOverride !== undefined
        ? String(preferences.lowStockThresholdOverride)
        : ''
    );
  }, [preferences.lowStockThresholdOverride]);

  const refreshPermissionAndPush = useCallback(async () => {
    setPermState(getNotificationPermissionUiState());
    if (pushSupported) {
      const sub = await getExistingPushSubscription();
      setPushSubscribed(Boolean(sub));
    }
  }, [pushSupported]);

  const loadDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const res = await fetchPushDevices(apiHeaders);
      setDevices(res.devices || []);
    } catch {
      // Non-fatal
    } finally {
      setLoadingDevices(false);
    }
  }, [apiHeaders]);

  useEffect(() => {
    void refreshPermissionAndPush();
    void loadDevices();

    const unsubscribe = subscribeNotificationPermissionChanges((nextPerm) => {
      void refreshPermissionAndPush();
      if (nextPerm === 'granted') {
        setShowHowToEnableModal(false);
        setErrorMessage(null);
        setStatusMessage('Browser notifications enabled! Permission update detected automatically.');
        if (preferences.onboardingStatus !== 'enabled') {
          void onUpdatePreferences({ onboardingStatus: 'enabled' });
        }
      }
    });
    return () => {
      unsubscribe();
    };
  }, [refreshPermissionAndPush, loadDevices, onUpdatePreferences, preferences.onboardingStatus]);

  const handleRequestBrowserPermission = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (permState.permission === 'denied') {
      setShowHowToEnableModal(true);
      return;
    }
    const nextPerm = await requestNotificationPermission();
    setPermState(getNotificationPermissionUiState());
    if (nextPerm === 'granted') {
      await onUpdatePreferences({ onboardingStatus: 'enabled' });
      setStatusMessage('Browser notifications enabled.');
    } else if (nextPerm === 'denied') {
      setErrorMessage(
        "Browser notifications are currently blocked. You can enable them from your browser's site settings."
      );
    }
  };

  const handleToggleSoundCategory = async (
    key: keyof NotificationPreferences['soundCategories']
  ) => {
    await onUpdatePreferences({
      soundCategories: {
        ...preferences.soundCategories,
        [key]: !preferences.soundCategories[key],
      },
    });
  };

  const handleToggleAlertCategory = async (category: NotificationCategory) => {
    await onUpdatePreferences({
      categoryToggles: {
        ...preferences.categoryToggles,
        [category]: !preferences.categoryToggles[category],
      },
    });
  };

  const handleApplyThreshold = async () => {
    setErrorMessage(null);
    const trimmed = thresholdInput.trim();
    if (!trimmed) {
      await onUpdatePreferences({ lowStockThresholdOverride: null });
      setStatusMessage('Low-stock alerts reset to each product’s individual minimum stock level.');
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setErrorMessage('Enter a valid non-negative stock threshold number.');
      return;
    }
    await onUpdatePreferences({ lowStockThresholdOverride: parsed });
    setStatusMessage(`Custom low-stock threshold saved (${parsed} units).`);
  };

  return (
    <div className="pt-5 border-t border-amber-200/70 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <BellRing className="w-5 h-5 text-orange-600" />
          <div>
            <h3 className="text-base font-bold text-[#291D14]">Smart Notification &amp; Alert Settings</h3>
            <p className="text-xs text-[#6E4E37]">
              Control browser permissions, sound chimes, alert categories, low-stock thresholds &amp; registered push devices
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenNotificationHistory}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
        >
          <ExternalLink className="w-3.5 h-3.5 text-orange-600" />
          <span>Open Notification History</span>
        </button>
      </div>

      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800">
          {errorMessage}
        </div>
      )}

      {/* Section A: Browser Permission & Push Delivery Status */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="text-xs font-bold text-[#291D14] flex items-center gap-2">
              <Bell className="w-4 h-4 text-orange-600" />
              <span>Section A · Browser Permission &amp; Background Web Push</span>
            </div>
            <div className="text-xs text-[#4A321F]">
              Status:{' '}
              <strong
                className={
                  permState.permission === 'granted'
                    ? 'text-emerald-700'
                    : permState.permission === 'denied'
                      ? 'text-red-700'
                      : 'text-[#9A3412]'
                }
              >
                {permState.label}
              </strong>
            </div>
            <p className="text-[11px] text-[#6E4E37] max-w-2xl">{permState.description}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {permState.permission === 'default' && (
              <button
                type="button"
                onClick={() => void handleRequestBrowserPermission()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap shrink-0"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Enable Browser Notifications</span>
              </button>
            )}
            {permState.permission === 'denied' && (
              <button
                type="button"
                onClick={() => {
                  void refreshPermissionAndPush();
                  setShowHowToEnableModal(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-red-50 border border-red-300 text-red-800 rounded-xl hover:bg-red-100 whitespace-nowrap shrink-0"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>Open Site Settings</span>
              </button>
            )}
            <button
              type="button"
              disabled={inAppTestBusy}
              onClick={async () => {
                setInAppTestBusy(true);
                setErrorMessage(null);
                try {
                  await onSendTestInAppNotification();
                  setStatusMessage('Sent a real-time test notification to your active workspace.');
                } catch (err) {
                  setErrorMessage(err instanceof Error ? err.message : 'Unable to send test notification.');
                } finally {
                  setInAppTestBusy(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap shrink-0"
            >
              {inAppTestBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              <span>Send Test Alert</span>
            </button>
          </div>
        </div>

        {/* Web Push registration row */}
        <div className="pt-3 border-t border-amber-200/60 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="space-y-0.5">
            <div className="font-semibold text-[#291D14]">Background Web Push (Closed Tab Alerts)</div>
            <div className="text-[11px] text-[#6E4E37]">
              {!pushSupported
                ? 'Push API is unavailable in this browser or context.'
                : diagnostics?.pushStatus !== 'configured'
                  ? 'Server VAPID keys are not configured yet. Real-time in-app alerts & foreground browser notifications still operate normally.'
                  : pushSubscribed
                    ? 'Active on this browser. You will receive push alerts even when VyapaarVoice is closed.'
                    : 'Ready to subscribe on this browser for background push notifications.'}
            </div>
          </div>
          {pushSupported && diagnostics?.pushStatus === 'configured' && (
            <div className="flex flex-wrap items-center gap-2">
              {!pushSubscribed ? (
                <button
                  type="button"
                  disabled={pushBusy}
                  onClick={async () => {
                    setPushBusy(true);
                    setErrorMessage(null);
                    const res = await subscribeBrowserToPush(apiHeaders);
                    setPermState(getNotificationPermissionUiState());
                    setPushSubscribed(res.subscribed);
                    setPushBusy(false);
                    if (res.subscribed) {
                      setStatusMessage('Background Web Push enabled for this browser.');
                      await loadDevices();
                    } else if (res.error) {
                      setErrorMessage(res.error);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[36px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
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
                      setErrorMessage(null);
                      try {
                        const res = await sendTestPushNotification(apiHeaders);
                        setStatusMessage(`Background test push sent (${res.sent} delivered).`);
                      } catch (err) {
                        setErrorMessage(err instanceof Error ? err.message : 'Test push failed.');
                      } finally {
                        setPushBusy(false);
                      }
                    }}
                    className="px-3 py-1.5 min-h-[36px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap shrink-0"
                  >
                    Send Test Push
                  </button>
                  <button
                    type="button"
                    disabled={pushBusy}
                    onClick={async () => {
                      setPushBusy(true);
                      await unsubscribeBrowserPush(apiHeaders);
                      setPushSubscribed(false);
                      setPushBusy(false);
                      setStatusMessage('Background Web Push unsubscribed on this device.');
                      await loadDevices();
                    }}
                    className="px-3 py-1.5 min-h-[36px] text-xs font-semibold bg-white border border-amber-300/80 text-[#3B2313] rounded-xl hover:bg-red-50 hover:text-red-700 whitespace-nowrap shrink-0"
                  >
                    Unsubscribe Browser
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Section B: Sound & Volume Alerts */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-xs font-bold text-[#291D14] flex items-center gap-2">
              {preferences.soundEnabled ? (
                <Volume2 className="w-4 h-4 text-orange-600" />
              ) : (
                <VolumeX className="w-4 h-4 text-red-600" />
              )}
              <span>Section B · Sound Alerts &amp; Volume</span>
            </div>
            <p className="text-[11px] text-[#6E4E37]">
              Distinct gentle chimes for updates and urgent tones for high-priority new customer orders
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={soundTesting}
              onClick={async () => {
                setSoundTesting(true);
                setErrorMessage(null);
                const res = await playNotificationChime({
                  priority: 'high',
                  category: 'orders',
                  prefs: preferences,
                  force: true,
                });
                setSoundTesting(false);
                if (res.blockedByAutoplay) {
                  setAutoplayWarning(true);
                  setErrorMessage(res.reason || 'Browser blocked autoplay audio. Click anywhere and retry.');
                } else {
                  setAutoplayWarning(false);
                  setStatusMessage(`Played test alert chime at ${preferences.volume}% volume.`);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap shrink-0"
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Test Sound</span>
            </button>

            <button
              type="button"
              onClick={() => void onUpdatePreferences({ soundEnabled: !preferences.soundEnabled })}
              className={`px-3.5 py-1.5 min-h-[36px] text-xs font-semibold rounded-xl border whitespace-nowrap shrink-0 ${
                preferences.soundEnabled
                  ? 'vv-amber-glow text-white border-transparent'
                  : 'bg-white border-amber-300 text-[#4A321F]'
              }`}
            >
              {preferences.soundEnabled ? 'Sound Enabled' : 'Sound Muted'}
            </button>
          </div>
        </div>

        {autoplayWarning && (
          <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-[11px] text-amber-950">
            Your browser temporarily paused background audio autoplay. Clicking anywhere in VyapaarVoice unlocks instant chimes for this session.
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="vv-notif-volume" className="font-semibold text-[#291D14]">
                Alert Volume
              </label>
              <span className="font-mono font-bold text-orange-700 tabular-nums">{preferences.volume}%</span>
            </div>
            <input
              id="vv-notif-volume"
              type="range"
              min={0}
              max={100}
              step={5}
              value={preferences.volume}
              onChange={(e) => void onUpdatePreferences({ volume: Number(e.target.value) })}
              className="w-full accent-orange-600 cursor-pointer"
            />
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            {(
              [
                ['orders', 'Orders Sound'],
                ['payments', 'Payments Sound'],
                ['reminders', 'Reminders Sound'],
                ['inventory', 'Inventory Sound'],
              ] as const
            ).map(([key, label]) => (
              <label
                key={key}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white border border-amber-200/80 cursor-pointer"
              >
                <span className="font-medium text-[#291D14] truncate">{label}</span>
                <input
                  type="checkbox"
                  checked={preferences.soundCategories[key]}
                  disabled={!preferences.soundEnabled}
                  onChange={() => void handleToggleSoundCategory(key)}
                  className="accent-orange-600 w-4 h-4"
                />
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* Section C: Alert Categories & Low-Stock Threshold */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80 space-y-4">
        <div className="text-xs font-bold text-[#291D14] flex items-center gap-2">
          <Sliders className="w-4 h-4 text-orange-600" />
          <span>Section C · Alert Categories &amp; Stock Threshold</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {ALL_NOTIFICATION_CATEGORIES.map((category) => {
            const meta = NOTIFICATION_CATEGORY_META[category];
            const enabled = preferences.categoryToggles[category];
            return (
              <label
                key={category}
                className="flex items-start justify-between gap-3 p-3 rounded-xl bg-white border border-amber-200/80 cursor-pointer hover:border-amber-400/80"
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-[#291D14]">{meta.label}</div>
                  <div className="text-[11px] text-[#6E4E37] leading-snug">{meta.description}</div>
                </div>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={() => void handleToggleAlertCategory(category)}
                  className="accent-orange-600 w-4 h-4 mt-0.5 shrink-0"
                />
              </label>
            );
          })}
        </div>

        <div className="pt-3 border-t border-amber-200/60 flex flex-col sm:flex-row sm:items-end justify-between gap-3 text-xs">
          <div className="space-y-1 max-w-lg">
            <label htmlFor="vv-low-stock-override" className="font-semibold text-[#291D14] block">
              Custom Low-Stock Alert Threshold (Optional Override)
            </label>
            <p className="text-[11px] text-[#6E4E37]">
              Leave blank to use each product’s own minimum stock level, or set a global unit quantity threshold (e.g. 5).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              id="vv-low-stock-override"
              type="number"
              min={0}
              step="1"
              value={thresholdInput}
              onChange={(e) => setThresholdInput(e.target.value)}
              placeholder="Per product"
              className="w-28 px-3 py-2 text-xs bg-white border border-amber-300/80 text-[#291D14] rounded-xl tabular-nums"
            />
            <button
              type="button"
              onClick={() => void handleApplyThreshold()}
              className="px-3.5 py-2 min-h-[36px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0"
            >
              Save Threshold
            </button>
          </div>
        </div>
      </div>

      {/* Section D: Registered Push Devices */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-bold text-[#291D14] flex items-center gap-2">
            <MonitorSmartphone className="w-4 h-4 text-orange-600" />
            <span>Section D · Registered Push Devices ({devices.length})</span>
          </div>
          <button
            type="button"
            onClick={() => void loadDevices()}
            disabled={loadingDevices}
            className="text-[11px] font-semibold text-[#9A3412] hover:underline"
          >
            {loadingDevices ? 'Refreshing...' : 'Refresh List'}
          </button>
        </div>

        {devices.length === 0 ? (
          <p className="text-[11px] text-[#6E4E37]">
            No background push devices are currently registered for this shop account.
          </p>
        ) : (
          <div className="space-y-2">
            {devices.map((dev) => (
              <div
                key={dev.id}
                className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-white border border-amber-200/80 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[#291D14] truncate">{dev.deviceLabel}</div>
                  <div className="text-[11px] text-[#6E4E37] tabular-nums">
                    Added {new Date(dev.createdAt).toLocaleDateString('en-IN')}
                    {dev.lastUsedAt
                      ? ` · Last used ${new Date(dev.lastUsedAt).toLocaleDateString('en-IN')}`
                      : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={removingDeviceId === dev.id}
                  onClick={async () => {
                    setRemovingDeviceId(dev.id);
                    try {
                      await removePushDevice(apiHeaders, dev.id);
                      setDevices((prev) => prev.filter((item) => item.id !== dev.id));
                      setStatusMessage(`Removed push device "${dev.deviceLabel}".`);
                    } catch (err) {
                      setErrorMessage(err instanceof Error ? err.message : 'Unable to remove device.');
                    } finally {
                      setRemovingDeviceId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 hover:bg-red-50 rounded-lg whitespace-nowrap shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Remove</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Browser Site Settings Guide Modal */}
      {showHowToEnableModal && (
        <div
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="vv-surface-3d w-full max-w-lg rounded-3xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
              <h4 className="text-base font-bold text-[#291D14]">Enable Notifications in Browser Site Settings</h4>
              <button
                type="button"
                onClick={() => setShowHowToEnableModal(false)}
                className="p-1.5 text-[#6E4E37] hover:text-[#291D14]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-[#4A321F] leading-relaxed">
              For security reasons, browsers do not allow websites to open browser settings directly. Allow notifications for this site using the 2 steps below — VyapaarVoice detects the change automatically with no sign-out required.
            </p>
            {detectedGuide.origin && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-300/80 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-mono text-[#291D14] truncate">{detectedGuide.origin}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(detectedGuide.origin).catch(() => {});
                    setCopiedOrigin(true);
                    setTimeout(() => setCopiedOrigin(false), 2000);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFDF5] border border-amber-300 font-semibold text-[#9A3412]"
                >
                  {copiedOrigin ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedOrigin ? 'Copied Site URL' : 'Copy Site URL'}</span>
                </button>
              </div>
            )}
            <div className="p-3.5 rounded-xl bg-[#FFFDF5] border-2 border-orange-400/70 space-y-1.5 text-xs">
              <div className="font-bold text-[#9A3412]">Quick Steps for {detectedGuide.browserLabel}</div>
              <ol className="list-decimal list-inside text-[11px] text-[#291D14] space-y-1 leading-relaxed">
                {detectedGuide.shortSteps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </div>
            <details className="text-xs">
              <summary className="cursor-pointer font-semibold text-[#6E4E37] hover:text-[#291D14]">
                Instructions for other browsers &amp; mobile
              </summary>
              <div className="space-y-2.5 pt-2.5">
                {browserSteps.map((item) => (
                  <div key={item.browser} className="p-3 rounded-xl bg-[#FFFDF5] border border-amber-200/80 space-y-1">
                    <div className="font-bold text-[#9A3412]">{item.browser}</div>
                    <ol className="list-decimal list-inside text-[11px] text-[#4A321F] space-y-1 leading-relaxed">
                      {item.steps.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            </details>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={async () => {
                  await refreshPermissionAndPush();
                  const latest = getNotificationPermissionUiState();
                  if (latest.permission === 'granted') {
                    setStatusMessage('Browser notifications enabled! Permission update detected automatically.');
                    if (preferences.onboardingStatus !== 'enabled') {
                      void onUpdatePreferences({ onboardingStatus: 'enabled' });
                    }
                    setShowHowToEnableModal(false);
                  } else {
                    setStatusMessage(null);
                    setErrorMessage('Notifications are still blocked in browser site settings. Set Notifications to Allow and check again.');
                  }
                }}
                className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                Recheck Permission
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
