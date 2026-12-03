import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Check,
  CheckCircle2,
  Loader2,
  MessageSquarePlus,
  Mic,
  MicOff,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  TrendingUp,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AiConversationRecord,
  AppModuleId,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  ParsedVoiceCommand,
  SystemDiagnostics,
  VoiceActionResult,
} from '../../../shared/types.ts';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';
import { loadCachedCopilotConversations, saveCachedCopilotConversations } from '../../lib/offlineDb.ts';
import { AudioCaptureSession, fileToBase64Audio, mapMicError } from '../../utils/audioRecorder.ts';

interface VoiceCopilotInsightsViewProps {
  mode: 'voice' | 'copilot' | 'insights' | 'health_score' | 'cash_flow' | 'stock_prediction';
  snapshot: BusinessWorkspaceSnapshot;
  language: LanguageCode;
  t: TranslationPack;
  diagnostics: SystemDiagnostics | null;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
  onNavigate: (module: AppModuleId) => void;
}

interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  language?: LanguageCode;
}

export const VoiceCopilotInsightsView: React.FC<VoiceCopilotInsightsViewProps> = ({
  mode,
  snapshot,
  language,
  t,
  diagnostics,
  apiHeaders,
  onSnapshotUpdate,
  onNavigate,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Voice assistant states
  const [transcript, setTranscript] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [micPermission, setMicPermission] = useState<'prompt' | 'granted' | 'denied' | 'unsupported'>(() =>
    typeof navigator !== 'undefined' && (Boolean(navigator.mediaDevices?.getUserMedia) || 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window)
      ? 'prompt'
      : 'unsupported'
  );
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [voiceEngine, setVoiceEngine] = useState<'gemini' | 'browser'>('gemini');
  const [previewCmd, setPreviewCmd] = useState<ParsedVoiceCommand | null>(null);
  const [lastResult, setLastResult] = useState<VoiceActionResult | null>(null);
  const [speakingBusy, setSpeakingBusy] = useState(false);
  const [speakingTurnIdx, setSpeakingTurnIdx] = useState<number | null>(null);
  const captureSessionRef = useRef<AudioCaptureSession | null>(null);
  const speechRecRef = useRef<{ stop: () => void } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Co-Pilot Q&A + Persistent Conversations states
  const [conversations, setConversations] = useState<AiConversationRecord[]>(() => snapshot.conversations || []);
  const [activeConvId, setActiveConvId] = useState<string | null>(() => snapshot.conversations?.[0]?.id || null);
  const [copilotQ, setCopilotQ] = useState('');
  const [copilotLangMode, setCopilotLangMode] = useState<'auto' | 'manual'>('auto');
  const [manualCopilotLang, setManualCopilotLang] = useState<LanguageCode>(language);
  const [renamingConvId, setRenamingConvId] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [loadingConvs, setLoadingConvs] = useState(false);
  const [isCopilotRecording, setIsCopilotRecording] = useState(false);
  const [isCopilotTranscribing, setIsCopilotTranscribing] = useState(false);
  const [copilotAudioLevel, setCopilotAudioLevel] = useState(0);
  const copilotSessionRef = useRef<AudioCaptureSession | null>(null);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const activeConvIdRef = useRef<string | null>(activeConvId);
  const commandLockRef = useRef(false);
  const confirmIdempotencyKeyRef = useRef<string | null>(null);
  const undoLockRef = useRef(false);
  const copilotLockRef = useRef(false);
  const convLockRef = useRef(false);
  const insightsLockRef = useRef(false);

  // Instant KPIs + Non-blocking AI Strategic Insights state
  const [insightsRange, setInsightsRange] = useState<'7d' | '30d' | '90d' | 'all'>('30d');
  const [insightsText, setInsightsText] = useState<string | null>(null);
  const [insightsUpdatedAt, setInsightsUpdatedAt] = useState<string | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);

  useEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);

  const copilotScopeKey = `${snapshot.mode}:${snapshot.business.id}`;
  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConvId) || null,
    [conversations, activeConvId]
  );
  const chatHistory: ChatTurn[] = useMemo(() => {
    if (!activeConversation) return [];
    return activeConversation.messages.map((m) => ({
      role: m.role,
      text: m.content,
      language: m.detectedLanguage,
    }));
  }, [activeConversation]);

  const loadCopilotConversations = useCallback(async () => {
    setLoadingConvs(true);
    try {
      const cached = await loadCachedCopilotConversations(copilotScopeKey);
      if (cached?.conversations?.length) {
        setConversations(cached.conversations);
        setActiveConvId((prev) =>
          prev && cached.conversations.some((c) => c.id === prev)
            ? prev
            : cached.activeConversationId || cached.conversations[0].id
        );
      }
      const res = await apiFetchJson<{ conversations?: AiConversationRecord[] }>('/api/copilot/conversations', {
        headers: { ...apiHeaders },
      });
      if (Array.isArray(res.conversations)) {
        const list = res.conversations;
        setConversations(list);
        const currentActive = activeConvIdRef.current;
        const nextActive =
          currentActive && list.some((c) => c.id === currentActive) ? currentActive : list[0]?.id || null;
        setActiveConvId(nextActive);
        await saveCachedCopilotConversations(copilotScopeKey, list, nextActive);
      }
    } catch {
      // Keep cached conversations when offline or unavailable
    } finally {
      setLoadingConvs(false);
    }
  }, [copilotScopeKey, apiHeaders]);

  useEffect(() => {
    if (mode === 'copilot') {
      void loadCopilotConversations();
    }
  }, [mode, loadCopilotConversations]);

  useEffect(() => {
    if (mode === 'copilot' && chatHistory.length > 0) {
      chatBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [mode, chatHistory.length, activeConvId]);

  const activeLangMeta = SUPPORTED_LANGUAGES.find((l) => l.code === language) || SUPPORTED_LANGUAGES[0];
  const getSpeechRecognitionCtor = () => {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: ((ev: { error?: string }) => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: ((ev: { error?: string }) => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    return win.SpeechRecognition || win.webkitSpeechRecognition || null;
  };
  const browserSpeechSupported = Boolean(getSpeechRecognitionCtor());

  useEffect(() => {
    if (!isRecording) {
      setRecordingSeconds(0);
      return;
    }
    const timer = window.setInterval(() => {
      setRecordingSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRecording]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return;
    let mounted = true;
    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((status) => {
        if (!mounted) return;
        const mapState = (s: PermissionState) =>
          s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : 'prompt';
        setMicPermission(mapState(status.state));
        status.onchange = () => {
          if (mounted) setMicPermission(mapState(status.state));
        };
      })
      .catch(() => {
        // Permissions API for microphone is optional across browsers
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      captureSessionRef.current?.cancel();
      copilotSessionRef.current?.cancel();
      audioRef.current?.pause();
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const formatDuration = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  const transcribeUploadedOrRecordedAudio = async (
    audioBase64: string,
    mimeType: string,
    langCode: LanguageCode
  ): Promise<string> => {
    const json = await apiFetchJson<{ transcript?: string }>('/api/voice/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify({ audioBase64, mimeType, language: langCode }),
    });
    const clean = (json.transcript || '').trim();
    if (!clean) {
      throw new Error('No clear speech was detected in the recording. Please speak clearly and try again.');
    }
    return clean;
  };

  const handleToggleMic = async () => {
    setError(null);
    if (isRecording) {
      if (speechRecRef.current) {
        speechRecRef.current.stop();
        speechRecRef.current = null;
        setIsRecording(false);
        return;
      }
      const session = captureSessionRef.current;
      captureSessionRef.current = null;
      setIsRecording(false);
      setAudioLevel(0);
      if (!session) return;

      setIsTranscribing(true);
      try {
        const result = await session.stop();
        if (result.isSilent) {
          setError(
            'No audible voice detected in your microphone clip. Check your microphone input level, speak closer to the mic, or upload an audio clip.'
          );
          return;
        }
        const cleanTranscript = await transcribeUploadedOrRecordedAudio(
          result.audioBase64,
          result.mimeType,
          language
        );
        setTranscript(cleanTranscript);
        setPreviewCmd(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to transcribe audio.');
      } finally {
        setIsTranscribing(false);
      }
      return;
    }

    const SpeechCtor = getSpeechRecognitionCtor();
    const useBrowserEngine =
      (voiceEngine === 'browser' && Boolean(SpeechCtor)) ||
      (!navigator.mediaDevices?.getUserMedia && Boolean(SpeechCtor));

    if (useBrowserEngine && SpeechCtor) {
      try {
        const recognition = new SpeechCtor();
        recognition.lang = activeLangMeta.bcp47;
        recognition.interimResults = true;
        recognition.continuous = true;
        recognition.onresult = (ev) => {
          const joined = Array.from(ev.results)
            .map((r) => r[0]?.transcript || '')
            .join(' ')
            .trim();
          if (joined) {
            setTranscript(joined);
            setPreviewCmd(null);
          }
        };
        recognition.onerror = (ev) => {
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
            setMicPermission('denied');
            setError('Microphone permission was denied. Allow mic access in browser settings or upload an audio file.');
          } else if (ev.error && ev.error !== 'aborted') {
            setError(`Browser speech recognition error (${ev.error}). Try Gemini Audio or upload an audio clip.`);
          }
          setIsRecording(false);
        };
        recognition.onend = () => {
          setIsRecording(false);
          speechRecRef.current = null;
        };
        speechRecRef.current = recognition;
        recognition.start();
        setIsRecording(true);
        return;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to start browser speech recognition.');
        return;
      }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone capture is not supported in this browser. Upload an audio clip or type your command.');
      return;
    }

    try {
      const session = new AudioCaptureSession();
      captureSessionRef.current = session;
      await session.start((rms) => {
        setAudioLevel(Math.min(100, Math.round(rms * 420)));
      });
      setMicPermission('granted');
      setIsRecording(true);
    } catch (err) {
      captureSessionRef.current = null;
      const mapped = mapMicError(err);
      if (mapped.permissionDenied) setMicPermission('denied');
      setError(mapped.message);
    }
  };

  const handleAudioFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setIsTranscribing(true);
    try {
      const { audioBase64, mimeType } = await fileToBase64Audio(file);
      const cleanTranscript = await transcribeUploadedOrRecordedAudio(audioBase64, mimeType, language);
      setTranscript(cleanTranscript);
      setPreviewCmd(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to transcribe uploaded audio file.');
    } finally {
      setIsTranscribing(false);
    }
  };

  const createVoiceIdempotencyKey = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `voice-${crypto.randomUUID()}`;
    }
    return `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  };

  const handleClearVoiceDraft = () => {
    setTranscript('');
    setPreviewCmd(null);
    confirmIdempotencyKeyRef.current = null;
    setError(null);
  };

  const handleRetryRecording = async () => {
    handleClearVoiceDraft();
    if (!isRecording) {
      await handleToggleMic();
    }
  };

  const validateConfirmedCommand = (cmd: ParsedVoiceCommand): string | null => {
    if (cmd.intent === 'RECORD_SALE') {
      const amt = Number(cmd.amount ?? 0);
      if (!Number.isFinite(amt) || amt <= 0) {
        return 'Enter a positive sale amount before saving.';
      }
      if ((cmd.paymentMode === 'Udhaar' || cmd.paymentMode === 'Mixed') && !cmd.customerName?.trim()) {
        return 'Customer name is required for Udhaar or Mixed credit sales.';
      }
      if (cmd.paymentMode === 'Mixed') {
        const paid = cmd.paidAmount ?? (cmd.creditAmount !== undefined ? amt - cmd.creditAmount : undefined);
        if (paid === undefined || !Number.isFinite(paid) || paid < 0 || paid > amt) {
          return 'Enter a valid Paid Now amount between ₹0 and total sale amount.';
        }
      }
    } else if (cmd.intent === 'RECORD_EXPENSE') {
      const amt = Number(cmd.amount ?? 0);
      if (!Number.isFinite(amt) || amt <= 0) {
        return 'Enter a positive expense amount before saving.';
      }
    } else if (cmd.intent === 'RECORD_UDHAAR_GIVE' || cmd.intent === 'RECORD_UDHAAR_PAYMENT') {
      const amt = Number(cmd.amount ?? 0);
      if (!cmd.customerName?.trim()) {
        return 'Customer name is required before saving.';
      }
      if (!Number.isFinite(amt) || amt <= 0) {
        return 'Enter a positive Rupee amount before saving.';
      }
    } else if (cmd.intent === 'UPDATE_INVENTORY') {
      const qty = Number(cmd.quantity ?? 0);
      if (!(cmd.itemName || cmd.title)?.trim()) {
        return 'Product name is required to update inventory.';
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        return 'Enter a positive stock quantity before saving.';
      }
    }
    return null;
  };

  const handleAnalyzeCommand = async (previewOnly: boolean, confirmedOverride?: ParsedVoiceCommand) => {
    if (commandLockRef.current) return;
    setError(null);
    if (!transcript.trim() && !confirmedOverride) {
      setError('Speak or type a command first.');
      return;
    }

    const commandToConfirm = !previewOnly ? confirmedOverride || previewCmd || undefined : undefined;
    if (!previewOnly && commandToConfirm) {
      const validationErr = validateConfirmedCommand(commandToConfirm);
      if (validationErr) {
        setError(validationErr);
        return;
      }
      if (!confirmIdempotencyKeyRef.current) {
        confirmIdempotencyKeyRef.current = createVoiceIdempotencyKey();
      }
    }

    commandLockRef.current = true;
    setBusy(true);
    try {
      const json = await apiFetchJson<{
        preview?: ParsedVoiceCommand;
        result?: VoiceActionResult;
        snapshot?: BusinessWorkspaceSnapshot;
      }>('/api/voice/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          transcript: transcript.trim(),
          language,
          previewOnly,
          confirmedCommand: commandToConfirm,
          ...(!previewOnly && confirmIdempotencyKeyRef.current
            ? { idempotencyKey: confirmIdempotencyKeyRef.current }
            : {}),
        }),
      });
      if (json.preview) {
        setPreviewCmd(json.preview);
        confirmIdempotencyKeyRef.current = createVoiceIdempotencyKey();
      }
      if (json.result) {
        setLastResult(json.result);
        setPreviewCmd(null);
        confirmIdempotencyKeyRef.current = null;
      }
      if (json.snapshot) {
        onSnapshotUpdate(json.snapshot);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Voice command failed.');
    } finally {
      commandLockRef.current = false;
      setBusy(false);
    }
  };

  const handleUndoDemoVoice = async (token: string) => {
    if (undoLockRef.current) return;
    undoLockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/voice/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ undoToken: token }),
      });
      if (!json.snapshot) throw new Error('Undo failed.');
      onSnapshotUpdate(json.snapshot);
      setLastResult(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to undo action.');
    } finally {
      undoLockRef.current = false;
      setBusy(false);
    }
  };

  const handleStopSpeaking = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingBusy(false);
    setSpeakingTurnIdx(null);
  };

  const handleSpeakReply = async (
    textToSpeak: string,
    targetLanguage: LanguageCode = language,
    turnIndex: number | null = null
  ) => {
    if (speakingBusy && speakingTurnIdx === turnIndex) {
      handleStopSpeaking();
      return;
    }
    handleStopSpeaking();
    setSpeakingBusy(true);
    setSpeakingTurnIdx(turnIndex);
    setError(null);
    const langMeta = SUPPORTED_LANGUAGES.find((l) => l.code === targetLanguage) || activeLangMeta;

    try {
      const json = await apiFetchJson<{ audioBase64?: string; mimeType?: string }>('/api/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ text: textToSpeak, language: targetLanguage }),
      });
      if (!json.audioBase64) throw new Error('Speech playback failed.');
      const audio = new Audio(`data:${json.mimeType || 'audio/wav'};base64,${json.audioBase64}`);
      audioRef.current = audio;
      audio.onended = () => {
        audioRef.current = null;
        setSpeakingBusy(false);
        setSpeakingTurnIdx(null);
      };
      audio.onerror = () => {
        audioRef.current = null;
        setSpeakingBusy(false);
        setSpeakingTurnIdx(null);
      };
      await audio.play();
    } catch (err) {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(textToSpeak);
          utter.lang = langMeta.bcp47;
          utter.onend = () => {
            setSpeakingBusy(false);
            setSpeakingTurnIdx(null);
          };
          utter.onerror = () => {
            setSpeakingBusy(false);
            setSpeakingTurnIdx(null);
            setError(err instanceof Error ? err.message : 'Speech playback failed on this browser.');
          };
          window.speechSynthesis.speak(utter);
          return;
        } catch {
          // Fall through to error message
        }
      }
      setSpeakingBusy(false);
      setSpeakingTurnIdx(null);
      setError(err instanceof Error ? err.message : 'Audio playback failed.');
    }
  };

  const handleToggleCopilotMic = async () => {
    setError(null);
    if (isCopilotRecording) {
      const session = copilotSessionRef.current;
      copilotSessionRef.current = null;
      setIsCopilotRecording(false);
      setCopilotAudioLevel(0);
      if (!session) return;
      setIsCopilotTranscribing(true);
      try {
        const res = await session.stop();
        if (res.isSilent) {
          setError('No audible speech detected for Co-Pilot. Speak closer to the mic or type your question.');
          return;
        }
        const hintLang = copilotLangMode === 'manual' ? manualCopilotLang : language;
        const text = await transcribeUploadedOrRecordedAudio(res.audioBase64, res.mimeType, hintLang);
        setCopilotQ((prev) => (prev ? `${prev} ${text}` : text));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to transcribe Co-Pilot question.');
      } finally {
        setIsCopilotTranscribing(false);
      }
      return;
    }

    try {
      const session = new AudioCaptureSession();
      copilotSessionRef.current = session;
      await session.start((rms) => {
        setCopilotAudioLevel(Math.min(100, Math.round(rms * 420)));
      });
      setMicPermission('granted');
      setIsCopilotRecording(true);
    } catch (err) {
      copilotSessionRef.current = null;
      const mapped = mapMicError(err);
      if (mapped.permissionDenied) setMicPermission('denied');
      setError(mapped.message);
    }
  };

  const handleNewChat = async () => {
    if (convLockRef.current) return;
    convLockRef.current = true;
    setError(null);
    try {
      const res = await apiFetchJson<{ conversation?: AiConversationRecord }>('/api/copilot/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ title: 'New Co-Pilot Chat' }),
      });
      if (res.conversation) {
        const nextList = [res.conversation, ...conversations.filter((c) => c.id !== res.conversation!.id)];
        setConversations(nextList);
        setActiveConvId(res.conversation.id);
        await saveCachedCopilotConversations(copilotScopeKey, nextList, res.conversation.id);
      }
    } catch {
      const localId = `local_${Date.now()}`;
      const localConv: AiConversationRecord = {
        id: localId,
        businessId: snapshot.business.id,
        title: 'New Co-Pilot Chat',
        messages: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const nextList = [localConv, ...conversations];
      setConversations(nextList);
      setActiveConvId(localId);
    } finally {
      convLockRef.current = false;
    }
  };

  const handleRenameConversation = async (id: string) => {
    const clean = renameTitle.trim();
    if (!clean) {
      setRenamingConvId(null);
      return;
    }
    if (convLockRef.current) return;
    convLockRef.current = true;
    try {
      const res = await apiFetchJson<{ conversation?: AiConversationRecord }>(`/api/copilot/conversations/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ title: clean }),
      });
      if (res.conversation) {
        const nextList = conversations.map((c) => (c.id === id ? res.conversation! : c));
        setConversations(nextList);
        await saveCachedCopilotConversations(copilotScopeKey, nextList, activeConvId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to rename conversation.');
    } finally {
      convLockRef.current = false;
      setRenamingConvId(null);
    }
  };

  const handleDeleteConversation = async (id: string) => {
    if (convLockRef.current) return;
    convLockRef.current = true;
    try {
      await apiFetchJson(`/api/copilot/conversations/${id}`, {
        method: 'DELETE',
        headers: { ...apiHeaders },
      });
      const nextList = conversations.filter((c) => c.id !== id);
      const nextActive = activeConvId === id ? nextList[0]?.id || null : activeConvId;
      setConversations(nextList);
      setActiveConvId(nextActive);
      await saveCachedCopilotConversations(copilotScopeKey, nextList, nextActive);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete conversation.');
    } finally {
      convLockRef.current = false;
    }
  };

  const handleClearAllConversations = async () => {
    if (convLockRef.current) return;
    convLockRef.current = true;
    try {
      await apiFetchJson('/api/copilot/conversations', {
        method: 'DELETE',
        headers: { ...apiHeaders },
      });
      setConversations([]);
      setActiveConvId(null);
      setConfirmClearAll(false);
      await saveCachedCopilotConversations(copilotScopeKey, [], null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clear chat history.');
    } finally {
      convLockRef.current = false;
    }
  };

  const handleAskCopilot = async (questionText: string) => {
    const q = questionText.trim();
    if (!q || copilotLockRef.current) return;
    copilotLockRef.current = true;
    setError(null);
    const prevHistory = chatHistory.slice(-8).map((h) => ({ role: h.role, text: h.text }));
    const reqLang: LanguageCode = copilotLangMode === 'manual' ? manualCopilotLang : language;
    const optimisticConvId = activeConvId || `temp_${Date.now()}`;
    const nowIso = new Date().toISOString();
    const prevConversationsSnapshot = conversations;

    // Optimistically show user message immediately inside the active thread
    const existingConv = conversations.find((c) => c.id === optimisticConvId);
    const optimisticUserMsg = {
      id: `u_${Date.now()}`,
      conversationId: optimisticConvId,
      role: 'user' as const,
      content: q,
      detectedLanguage: copilotLangMode === 'manual' ? manualCopilotLang : undefined,
      languageMode: copilotLangMode,
      createdAt: nowIso,
    };
    const nextOptimistic = existingConv
      ? conversations.map((c) =>
          c.id === optimisticConvId
            ? {
                ...c,
                title: c.messages.length === 0 && c.title === 'New Co-Pilot Chat' ? q.slice(0, 46) : c.title,
                messages: [...c.messages, optimisticUserMsg],
              }
            : c
        )
      : [
          {
            id: optimisticConvId,
            businessId: snapshot.business.id,
            title: q.slice(0, 46),
            messages: [optimisticUserMsg],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          ...conversations,
        ];
    setConversations(nextOptimistic);
    setActiveConvId(optimisticConvId);
    setCopilotQ('');
    setBusy(true);

    try {
      const json = await apiFetchJson<{
        answer?: string;
        detectedLanguage?: LanguageCode;
        conversation?: AiConversationRecord | null;
      }>('/api/copilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          question: q,
          language: reqLang,
          languageMode: copilotLangMode,
          conversationId: activeConvId && !activeConvId.startsWith('temp_') && !activeConvId.startsWith('local_') ? activeConvId : undefined,
          history: prevHistory,
        }),
      });
      if (!json.answer) throw new Error('AI Co-Pilot request failed.');
      const replyLang: LanguageCode =
        copilotLangMode === 'manual' ? manualCopilotLang : json.detectedLanguage || 'en';

      let updatedList: AiConversationRecord[];
      let finalActiveId = optimisticConvId;
      if (json.conversation) {
        finalActiveId = json.conversation.id;
        updatedList = [
          json.conversation,
          ...prevConversationsSnapshot.filter(
            (c) => c.id !== json.conversation!.id && c.id !== optimisticConvId
          ),
        ];
      } else {
        const replyMsg = {
          id: `a_${Date.now()}`,
          conversationId: optimisticConvId,
          role: 'assistant' as const,
          content: json.answer,
          detectedLanguage: replyLang,
          languageMode: copilotLangMode,
          createdAt: new Date().toISOString(),
        };
        updatedList = nextOptimistic.map((c) =>
          c.id === optimisticConvId ? { ...c, messages: [...c.messages, replyMsg] } : c
        );
      }
      setConversations(updatedList);
      setActiveConvId(finalActiveId);
      await saveCachedCopilotConversations(copilotScopeKey, updatedList, finalActiveId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI Co-Pilot error.');
    } finally {
      copilotLockRef.current = false;
      setBusy(false);
    }
  };

  const insightsCacheKey = `vv_insights_cache:${snapshot.business.id}:${insightsRange}:${language}`;

  const handleGenerateInsights = useCallback(
    async (forceRefresh = true) => {
      if (insightsLockRef.current) return;
      setInsightsError(null);
      if (!forceRefresh && typeof window !== 'undefined') {
        try {
          const cachedRaw = window.localStorage.getItem(insightsCacheKey);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw) as { insights?: string; generatedAt?: string };
            if (parsed.insights) {
              setInsightsText(parsed.insights);
              setInsightsUpdatedAt(parsed.generatedAt || null);
              return;
            }
          }
        } catch {
          // Ignore malformed cache
        }
      }

      insightsLockRef.current = true;
      setInsightsLoading(true);
      try {
        const json = await apiFetchJson<{ insights?: string }>('/api/reports/insights', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({ language, range: insightsRange }),
        });
        if (!json.insights) throw new Error('Insights generation failed.');
        const nowIso = new Date().toISOString();
        setInsightsText(json.insights);
        setInsightsUpdatedAt(nowIso);
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(
            insightsCacheKey,
            JSON.stringify({ insights: json.insights, generatedAt: nowIso })
          );
        }
      } catch (err) {
        setInsightsError(err instanceof Error ? err.message : 'Failed to generate AI strategic advice.');
      } finally {
        insightsLockRef.current = false;
        setInsightsLoading(false);
      }
    },
    [insightsCacheKey, apiHeaders, language, insightsRange]
  );

  useEffect(() => {
    if (mode !== 'insights') return;
    if (typeof window !== 'undefined') {
      try {
        const cachedRaw = window.localStorage.getItem(insightsCacheKey);
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw) as { insights?: string; generatedAt?: string };
          if (parsed.insights) {
            setInsightsText(parsed.insights);
            setInsightsUpdatedAt(parsed.generatedAt || null);
            return;
          }
        }
      } catch {
        // Ignore
      }
    }
    setInsightsText(null);
    setInsightsUpdatedAt(null);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      void handleGenerateInsights(false);
    }
  }, [mode, insightsCacheKey]);

  const deterministicInsights = useMemo(() => {
    const now = new Date();
    const daysMap: Record<'7d' | '30d' | '90d' | 'all', number | null> = {
      '7d': 7,
      '30d': 30,
      '90d': 90,
      all: null,
    };
    const days = daysMap[insightsRange];
    const cutoffIso =
      days !== null ? new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10) : '';

    const sales = snapshot.sales.filter(
      (s) => s.status !== 'cancelled' && (!cutoffIso || s.saleDate >= cutoffIso)
    );
    const expenses = snapshot.expenses.filter(
      (e) => e.status === 'active' && (!cutoffIso || e.expenseDate >= cutoffIso)
    );
    const returns = snapshot.salesReturns.filter((r) => !cutoffIso || r.returnDate >= cutoffIso);

    const revenue = sales.reduce((acc, s) => acc + s.netAmount, 0);
    const totalExpenses = expenses.reduce((acc, e) => acc + e.amount, 0);
    const totalReturns = returns.reduce((acc, r) => acc + r.returnAmount, 0);
    const netCashFlow = revenue - totalExpenses - totalReturns;
    const avgTicket = sales.length > 0 ? Math.round(revenue / sales.length) : 0;

    const byPayment: Record<string, number> = {};
    const productRevenue = new Map<string, { name: string; revenue: number; qty: number }>();
    for (const s of sales) {
      byPayment[s.paymentMode] = (byPayment[s.paymentMode] || 0) + s.netAmount;
      for (const it of s.items) {
        const cur = productRevenue.get(it.productName) || { name: it.productName, revenue: 0, qty: 0 };
        cur.revenue += it.lineTotal;
        cur.qty += Math.max(0, it.quantity - it.returnedQuantity);
        productRevenue.set(it.productName, cur);
      }
    }
    const topProducts = Array.from(productRevenue.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 4);
    const topDebtors = snapshot.customers
      .filter((c) => c.outstandingBalance > 0)
      .sort((a, b) => b.outstandingBalance - a.outstandingBalance)
      .slice(0, 4);

    return {
      revenue: Math.round(revenue),
      totalExpenses: Math.round(totalExpenses),
      totalReturns: Math.round(totalReturns),
      netCashFlow: Math.round(netCashFlow),
      invoiceCount: sales.length,
      avgTicket,
      byPayment,
      topProducts,
      topDebtors,
    };
  }, [snapshot, insightsRange]);

  if (mode === 'voice') {
    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            {!previewCmd && transcript.trim() && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAnalyzeCommand(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-red-300 rounded-lg font-semibold text-red-800 hover:bg-red-100 disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Retry Analyze &amp; Preview</span>
              </button>
            )}
          </div>
        )}

        <div className="vv-golden-banner rounded-3xl p-6 sm:p-8 text-[#291D14] space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="text-xs font-bold text-[#9A3412]">
                Active Voice Language: {activeLangMeta.nativeName} ({activeLangMeta.englishName})
              </div>
              <h2 className="text-2xl font-bold mt-1 text-[#291D14]">{t.voice.title}</h2>
              <p className="text-xs text-[#5C4328] mt-1">{t.voice.subtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleToggleMic}
                disabled={isTranscribing}
                className={`inline-flex items-center justify-center gap-2 px-5 py-3 min-h-[44px] rounded-2xl text-xs font-bold transition-all shrink-0 ${
                  isRecording ? 'bg-red-600 text-white animate-pulse' : 'vv-amber-glow text-white hover:brightness-105'
                }`}
              >
                {isTranscribing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{t.voice.transcribing}</span>
                  </>
                ) : isRecording ? (
                  <>
                    <MicOff className="w-4 h-4" />
                    <span>{t.voice.stopMic} ({formatDuration(recordingSeconds)})</span>
                  </>
                ) : (
                  <>
                    <Mic className="w-4 h-4" />
                    <span>{t.voice.startMic}</span>
                  </>
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                onChange={handleAudioFileUpload}
                className="hidden"
              />
              <button
                type="button"
                disabled={isTranscribing || isRecording}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-3 min-h-[44px] rounded-2xl text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#3B2313] hover:bg-amber-100/70 disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5 text-orange-600" />
                <span>Upload Audio</span>
              </button>
            </div>
          </div>

          {isRecording && (
            <div className="bg-[#FFFDF5]/90 border border-amber-300/80 rounded-xl px-3.5 py-2 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#7C2D12]">
                <span>Listening on microphone... Speak naturally in {activeLangMeta.nativeName}</span>
                <span>{audioLevel > 5 ? 'Voice detected' : 'Waiting for voice...'}</span>
              </div>
              <div className="w-full h-2 bg-amber-100 rounded-full overflow-hidden">
                <div
                  className="h-full vv-amber-glow transition-all duration-100"
                  style={{ width: `${Math.max(4, audioLevel)}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5C4328] bg-[#FFFDF5]/85 border border-amber-300/70 rounded-xl px-3.5 py-2">
            <span>
              Speech Engine:{' '}
              {voiceEngine === 'browser' && browserSpeechSupported
                ? `Browser Live Speech (${activeLangMeta.bcp47})`
                : `Gemini Server Audio (${diagnostics?.geminiConfigured ? 'Ready' : 'Check Key'})`}{' '}
              · Mic:{' '}
              {micPermission === 'granted'
                ? 'Permission Granted'
                : micPermission === 'denied'
                  ? 'Permission Denied'
                  : micPermission === 'unsupported'
                    ? 'Unsupported'
                    : 'Ready'}
            </span>
            {browserSpeechSupported && (
              <div className="inline-flex p-0.5 bg-amber-100/80 rounded-lg">
                <button
                  type="button"
                  onClick={() => setVoiceEngine('gemini')}
                  className={`px-2 py-0.5 rounded-md font-semibold ${
                    voiceEngine === 'gemini' ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs' : 'text-[#6E4E37]'
                  }`}
                >
                  Gemini Audio
                </button>
                <button
                  type="button"
                  onClick={() => setVoiceEngine('browser')}
                  className={`px-2 py-0.5 rounded-md font-semibold ${
                    voiceEngine === 'browser' ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs' : 'text-[#6E4E37]'
                  }`}
                >
                  Browser Live ({activeLangMeta.bcp47})
                </button>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-semibold text-[#7C2D12]">{t.voice.heardLabel}</label>
            <textarea
              rows={3}
              value={transcript}
              onChange={(e) => setTranscript(e.target.value)}
              placeholder={t.voice.placeholder}
              className="w-full px-4 py-3 text-sm bg-[#FFFDF5] border border-amber-300/90 rounded-2xl text-[#291D14] placeholder:text-[#8A6743] focus:outline-none focus:border-orange-500"
            />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[11px] text-[#6E4E37]">{t.voice.editTranscriptHint}</span>
              <div className="flex flex-wrap items-center gap-2">
                {transcript.trim() && (
                  <>
                    <button
                      type="button"
                      disabled={isTranscribing}
                      onClick={() => void handleRetryRecording()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#5C4328] rounded-xl hover:bg-amber-100/70"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Retry</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleClearVoiceDraft}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#5C4328] rounded-xl hover:bg-amber-100/70"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Clear</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={busy || !transcript.trim()}
                  onClick={() => handleAnalyzeCommand(true)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold vv-amber-glow text-white rounded-xl disabled:opacity-50"
                >
                  {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{t.voice.execute}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-amber-300/60 space-y-2">
            <div className="text-xs font-semibold text-[#7C2D12]">{t.voice.tryExamples}</div>
              <div className="flex flex-wrap items-center gap-2">
                {t.voice.examples.map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    onClick={() => {
                      setTranscript(ex);
                      setPreviewCmd(null);
                      confirmIdempotencyKeyRef.current = null;
                      setError(null);
                    }}
                    className="text-left px-3 py-1.5 text-xs bg-[#FFFDF5] border border-amber-300/80 hover:bg-amber-100/80 rounded-xl text-[#4A2511]"
                  >
                    “{ex}”
                  </button>
                ))}
              </div>
            </div>
          </div>

        {/* Structured Editable Confirmation Preview Card */}
        {previewCmd && (
          <div className="vv-surface-3d rounded-2xl p-6 space-y-4 border-2 border-orange-400">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/70 pb-3">
              <div>
                <div className="text-xs font-bold text-orange-700">REVIEW &amp; EDIT BEFORE SAVING</div>
                <h3 className="text-lg font-bold text-stone-900">Detected Action: {previewCmd.intent}</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPreviewCmd(null);
                  confirmIdempotencyKeyRef.current = null;
                }}
                className="text-xs text-stone-500 hover:text-stone-900"
              >
                Discard
              </button>
            </div>

            {previewCmd.needsClarification && (
              <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 font-medium">
                {previewCmd.clarificationQuestion || 'Please fill or clarify the missing fields below before saving.'}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-amber-50/70 rounded-xl space-y-1">
                <label className="block text-stone-500">Item / Title</label>
                <input
                  type="text"
                  value={previewCmd.itemName ?? previewCmd.title ?? ''}
                  onChange={(e) =>
                    setPreviewCmd((prev) =>
                      prev ? { ...prev, itemName: e.target.value, title: e.target.value } : prev
                    )
                  }
                  placeholder="Item or expense title"
                  className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-semibold text-stone-900"
                />
              </div>
              <div className="p-3 bg-amber-50/70 rounded-xl space-y-1">
                <label className="block text-stone-500">Amount (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={previewCmd.amount ?? ''}
                  onChange={(e) => {
                    const nextAmt = e.target.value === '' ? undefined : Number(e.target.value);
                    setPreviewCmd((prev) => {
                      if (!prev) return prev;
                      if (prev.paymentMode === 'Mixed' && nextAmt !== undefined && Number.isFinite(nextAmt)) {
                        const credit = Math.min(nextAmt, Math.max(0, prev.creditAmount ?? 0));
                        return {
                          ...prev,
                          amount: nextAmt,
                          creditAmount: credit,
                          paidAmount: Math.round(Math.max(0, nextAmt - credit) * 100) / 100,
                          needsClarification: false,
                        };
                      }
                      return { ...prev, amount: nextAmt, needsClarification: false };
                    });
                  }}
                  placeholder="0"
                  className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono font-bold text-stone-900"
                />
              </div>
              <div className="p-3 bg-amber-50/70 rounded-xl space-y-1">
                <label className="block text-stone-500">Customer Name</label>
                <input
                  type="text"
                  value={previewCmd.customerName ?? ''}
                  onChange={(e) =>
                    setPreviewCmd((prev) =>
                      prev ? { ...prev, customerName: e.target.value, needsClarification: false } : prev
                    )
                  }
                  placeholder="Walk-in or Customer"
                  className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-semibold text-stone-900"
                />
              </div>
              <div className="p-3 bg-amber-50/70 rounded-xl space-y-1">
                <label className="block text-stone-500">
                  {previewCmd.intent === 'CREATE_REMINDER' ? 'Reminder Date' : 'Payment Mode / Qty'}
                </label>
                {previewCmd.intent === 'CREATE_REMINDER' ? (
                  <input
                    type="date"
                    value={previewCmd.reminderDate ?? new Date().toISOString().slice(0, 10)}
                    onChange={(e) =>
                      setPreviewCmd((prev) => (prev ? { ...prev, reminderDate: e.target.value } : prev))
                    }
                    className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-semibold text-stone-900"
                  />
                ) : (
                  <div className="flex gap-1.5">
                    <select
                      value={previewCmd.paymentMode || 'Cash'}
                      onChange={(e) => {
                        const nextMode = e.target.value as ParsedVoiceCommand['paymentMode'];
                        setPreviewCmd((prev) => {
                          if (!prev) return prev;
                          const totalAmt = Number(prev.amount ?? 0);
                          if (nextMode === 'Mixed') {
                            const credit =
                              prev.creditAmount !== undefined
                                ? Math.min(totalAmt, Math.max(0, prev.creditAmount))
                                : 0;
                            const paid =
                              prev.paidAmount !== undefined
                                ? Math.min(totalAmt, Math.max(0, prev.paidAmount))
                                : Math.max(0, totalAmt - credit);
                            return {
                              ...prev,
                              paymentMode: nextMode,
                              paidAmount: paid,
                              creditAmount: Math.max(0, Math.round((totalAmt - paid) * 100) / 100),
                            };
                          }
                          return { ...prev, paymentMode: nextMode };
                        });
                      }}
                      className="w-1/2 px-2 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-semibold text-stone-900"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Udhaar">Udhaar</option>
                      <option value="Mixed">Mixed</option>
                    </select>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={previewCmd.quantity ?? 1}
                      onChange={(e) =>
                        setPreviewCmd((prev) =>
                          prev ? { ...prev, quantity: Number(e.target.value) || 1 } : prev
                        )
                      }
                      className="w-1/2 px-2 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono text-stone-900"
                    />
                  </div>
                )}
              </div>
            </div>

            {previewCmd.intent === 'RECORD_SALE' && previewCmd.paymentMode === 'Mixed' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-3 bg-orange-50/70 border border-orange-200 rounded-xl">
                <div className="space-y-1">
                  <label className="block text-stone-600 font-semibold">Paid Now (₹ Cash/UPI)</label>
                  <input
                    type="number"
                    min="0"
                    max={previewCmd.amount ?? undefined}
                    step="0.01"
                    value={
                      previewCmd.paidAmount ??
                      (previewCmd.amount !== undefined && previewCmd.creditAmount !== undefined
                        ? Math.max(0, previewCmd.amount - previewCmd.creditAmount)
                        : '')
                    }
                    onChange={(e) => {
                      const nextPaid = e.target.value === '' ? undefined : Number(e.target.value);
                      setPreviewCmd((prev) => {
                        if (!prev) return prev;
                        const totalAmt = Number(prev.amount ?? 0);
                        const nextCredit =
                          nextPaid !== undefined && Number.isFinite(nextPaid) && totalAmt >= nextPaid
                            ? Math.round((totalAmt - nextPaid) * 100) / 100
                            : prev.creditAmount;
                        return { ...prev, paidAmount: nextPaid, creditAmount: nextCredit };
                      });
                    }}
                    placeholder="0"
                    className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono font-bold text-stone-900"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-stone-600 font-semibold">Udhaar Due (₹ Credit)</label>
                  <input
                    type="number"
                    min="0"
                    max={previewCmd.amount ?? undefined}
                    step="0.01"
                    value={
                      previewCmd.creditAmount ??
                      (previewCmd.amount !== undefined && previewCmd.paidAmount !== undefined
                        ? Math.max(0, previewCmd.amount - previewCmd.paidAmount)
                        : '')
                    }
                    onChange={(e) => {
                      const nextCredit = e.target.value === '' ? undefined : Number(e.target.value);
                      setPreviewCmd((prev) => {
                        if (!prev) return prev;
                        const totalAmt = Number(prev.amount ?? 0);
                        const nextPaid =
                          nextCredit !== undefined && Number.isFinite(nextCredit) && totalAmt >= nextCredit
                            ? Math.round((totalAmt - nextCredit) * 100) / 100
                            : prev.paidAmount;
                        return { ...prev, creditAmount: nextCredit, paidAmount: nextPaid };
                      });
                    }}
                    placeholder="0"
                    className="w-full px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300/80 rounded-lg font-mono font-bold text-stone-900"
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-stone-600">{previewCmd.replyText}</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleAnalyzeCommand(false, previewCmd)}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                <span>{t.voice.confirmSave}</span>
              </button>
            </div>
          </div>
        )}

        {/* Executed Result Banner */}
        {lastResult && (
          <div className="vv-surface-3d rounded-2xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-orange-700">{lastResult.actionSummary}</div>
                <p className="text-sm font-medium text-stone-900 mt-1">{lastResult.replyText}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSpeakReply(lastResult.replyText, lastResult.language || language, -1)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200"
                >
                  {speakingBusy && speakingTurnIdx === -1 ? (
                    <Square className="w-3.5 h-3.5 fill-current" />
                  ) : (
                    <Volume2 className="w-3.5 h-3.5" />
                  )}
                  <span>{speakingBusy && speakingTurnIdx === -1 ? 'Stop Speaking' : t.voice.listenReply}</span>
                </button>
                {lastResult.undoToken && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleUndoDemoVoice(lastResult.undoToken!)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-stone-100 text-stone-800 rounded-xl hover:bg-stone-200"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{t.voice.undo}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (mode === 'copilot') {
    const starterQuestions = [
      'What is my net profit after expenses and sales returns?',
      'Aaj ki bikri aur total Udhaar kitna baaki hai?',
      'Which products are running low on stock and need reorder?',
      'Summarize today’s cash vs UPI collections.',
    ];
    return (
      <div className="space-y-4">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Saved Conversation Threads Sidebar */}
          <div className="lg:col-span-4 xl:col-span-3 vv-surface-3d rounded-2xl p-4 space-y-3 h-fit">
            <div className="flex items-center justify-between gap-2 border-b border-amber-200/70 pb-2.5">
              <div className="text-xs font-bold text-[#291D14]">
                Saved Chats ({conversations.length})
              </div>
              <button
                type="button"
                onClick={() => void handleNewChat()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-white vv-amber-glow rounded-lg"
              >
                <MessageSquarePlus className="w-3.5 h-3.5" />
                <span>New Chat</span>
              </button>
            </div>

            {loadingConvs && conversations.length === 0 ? (
              <div className="py-6 text-center text-xs text-[#6E4E37]">Loading chats...</div>
            ) : conversations.length === 0 ? (
              <div className="py-6 text-center text-xs text-[#6E4E37]">
                No saved chats yet. Ask a question to start a persistent conversation.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-[360px] overflow-y-auto pr-1">
                {conversations.map((conv) => {
                  const isActive = conv.id === activeConvId;
                  const isRenaming = renamingConvId === conv.id;
                  return (
                    <div
                      key={conv.id}
                      className={`p-2.5 rounded-xl border text-xs transition-all ${
                        isActive
                          ? 'vv-surface-butter border-orange-400'
                          : 'bg-[#FFFDF5] border-amber-200/80 hover:border-amber-400'
                      }`}
                    >
                      {isRenaming ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={renameTitle}
                            onChange={(e) => setRenameTitle(e.target.value)}
                            className="flex-1 min-w-0 px-2 py-1 text-xs bg-white border border-amber-300 rounded-lg"
                          />
                          <button
                            type="button"
                            onClick={() => void handleRenameConversation(conv.id)}
                            className="p-1 text-emerald-700 hover:bg-emerald-50 rounded"
                            title="Save title"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingConvId(null)}
                            className="p-1 text-stone-500 hover:bg-stone-100 rounded"
                            title="Cancel"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveConvId(conv.id);
                              void saveCachedCopilotConversations(copilotScopeKey, conversations, conv.id);
                            }}
                            className="flex-1 min-w-0 text-left"
                          >
                            <div className="font-semibold text-[#291D14] truncate">{conv.title}</div>
                            <div className="text-[10px] text-[#6E4E37] mt-0.5">
                              {conv.messages.length} msgs · {new Date(conv.updatedAt).toLocaleDateString('en-IN')}
                            </div>
                          </button>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingConvId(conv.id);
                                setRenameTitle(conv.title);
                              }}
                              className="p-1 text-[#6E4E37] hover:text-[#291D14] rounded"
                              title="Rename chat"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteConversation(conv.id)}
                              className="p-1 text-red-600 hover:bg-red-50 rounded"
                              title="Delete chat"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {conversations.length > 0 && (
              <div className="pt-2 border-t border-amber-200/70">
                {!confirmClearAll ? (
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(true)}
                    className="w-full py-1.5 text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100"
                  >
                    Clear All History
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleClearAllConversations()}
                      className="flex-1 py-1.5 text-[11px] font-semibold bg-red-600 text-white rounded-lg"
                    >
                      Confirm Clear
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearAll(false)}
                      className="px-2.5 py-1.5 text-[11px] font-semibold bg-stone-100 text-stone-700 rounded-lg"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Active Chat Pane */}
          <div className="lg:col-span-8 xl:col-span-9 vv-surface-3d rounded-2xl p-4 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-3">
              <div className="flex items-center gap-2">
                <Bot className="w-5 h-5 text-orange-600 shrink-0" />
                <div>
                  <h2 className="text-lg font-bold text-stone-900">
                    {activeConversation ? activeConversation.title : t.nav.copilot}
                  </h2>
                  <p className="text-xs text-stone-500">
                    Detects each question&apos;s language independently (including English &amp; Hinglish) and saves history.
                  </p>
                </div>
              </div>

              {/* Independent Language Mode Toggle + Override Selector */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex p-0.5 bg-amber-100/80 border border-amber-300/70 rounded-xl text-[11px]">
                  <button
                    type="button"
                    onClick={() => setCopilotLangMode('auto')}
                    className={`px-2.5 py-1 rounded-lg font-semibold ${
                      copilotLangMode === 'auto' ? 'bg-[#FFFDF5] text-[#9A3412] shadow-xs' : 'text-[#6E4E37]'
                    }`}
                  >
                    Auto-Detect (Default)
                  </button>
                  <button
                    type="button"
                    onClick={() => setCopilotLangMode('manual')}
                    className={`px-2.5 py-1 rounded-lg font-semibold ${
                      copilotLangMode === 'manual' ? 'bg-[#FFFDF5] text-[#9A3412] shadow-xs' : 'text-[#6E4E37]'
                    }`}
                  >
                    Manual Override
                  </button>
                </div>
                {copilotLangMode === 'manual' && (
                  <select
                    value={manualCopilotLang}
                    onChange={(e) => setManualCopilotLang(e.target.value as LanguageCode)}
                    aria-label="Co-Pilot Reply Language Override"
                    className="px-2.5 py-1.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl"
                  >
                    {SUPPORTED_LANGUAGES.map((l) => (
                      <option key={l.code} value={l.code}>
                        {l.nativeName} ({l.englishName})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {starterQuestions.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => handleAskCopilot(q)}
                  className="px-3 py-2 min-h-[38px] text-xs text-left bg-amber-50 border border-amber-200 rounded-xl hover:bg-amber-100 text-stone-800"
                >
                  {q}
                </button>
              ))}
            </div>

            <div className="space-y-3 min-h-[240px] max-h-[420px] overflow-y-auto p-3 sm:p-4 vv-surface-butter border border-amber-300/70 rounded-2xl">
              {chatHistory.length === 0 ? (
                <p className="text-xs text-[#6E4E37] text-center py-12">
                  Type or use the microphone button below in English, Hinglish, Hindi, Marathi, Gujarati, Kannada, Telugu, or Tamil. Each message auto-detects independently.
                </p>
              ) : (
                chatHistory.map((turn, idx) => {
                  const turnLangMeta =
                    SUPPORTED_LANGUAGES.find((l) => l.code === (turn.language || 'en')) || activeLangMeta;
                  const isTurnSpeaking = speakingBusy && speakingTurnIdx === idx;
                  return (
                    <div
                      key={idx}
                      className={`p-3.5 rounded-2xl text-xs leading-relaxed whitespace-pre-wrap ${
                        turn.role === 'user'
                          ? 'bg-[#FDE5B0] border border-amber-400/80 text-[#291D14] ml-4 sm:ml-8'
                          : 'bg-[#FFFDF5] border border-amber-300/70 text-[#291D14] mr-4 sm:mr-8'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                        <span className="font-bold text-[11px] text-[#9A3412]">
                          {turn.role === 'user'
                            ? 'You'
                            : `VyapaarVoice Co-Pilot (${turnLangMeta.nativeName})`}
                        </span>
                        {turn.role === 'assistant' && (
                          <button
                            type="button"
                            onClick={() => handleSpeakReply(turn.text, turn.language || 'en', idx)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 min-h-[32px] text-[11px] font-semibold bg-amber-100 text-amber-950 rounded-lg hover:bg-amber-200"
                          >
                            {isTurnSpeaking ? (
                              <Square className="w-3 h-3 fill-current" />
                            ) : (
                              <Volume2 className="w-3 h-3" />
                            )}
                            <span>{isTurnSpeaking ? 'Stop Speaking' : 'Listen'}</span>
                          </button>
                        )}
                      </div>
                      {turn.text}
                    </div>
                  );
                })
              )}
              <div ref={chatBottomRef} />
            </div>

            {isCopilotRecording && (
              <div className="bg-[#FFFDF5] border border-amber-300/80 rounded-xl px-3.5 py-2 space-y-1">
                <div className="flex justify-between text-[11px] font-semibold text-[#9A3412]">
                  <span>Recording voice question... Tap Stop when done to review text.</span>
                  <span>{copilotAudioLevel > 5 ? 'Voice detected' : 'Listening...'}</span>
                </div>
                <div className="w-full h-1.5 bg-amber-100 rounded-full overflow-hidden">
                  <div
                    className="h-full vv-amber-glow transition-all duration-100"
                    style={{ width: `${Math.max(4, copilotAudioLevel)}%` }}
                  />
                </div>
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleAskCopilot(copilotQ);
              }}
              className="flex flex-wrap sm:flex-nowrap gap-2"
            >
              <button
                type="button"
                onClick={handleToggleCopilotMic}
                disabled={isCopilotTranscribing || busy}
                title={isCopilotRecording ? 'Stop Recording' : 'Speak Question'}
                className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 min-h-[44px] text-xs font-semibold rounded-xl shrink-0 ${
                  isCopilotRecording
                    ? 'bg-red-600 text-white animate-pulse'
                    : 'bg-[#FFFDF5] border border-amber-300/80 text-[#3B2313] hover:bg-amber-100/80'
                }`}
              >
                {isCopilotTranscribing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : isCopilotRecording ? (
                  <MicOff className="w-4 h-4" />
                ) : (
                  <Mic className="w-4 h-4 text-orange-600" />
                )}
                <span className="sm:hidden">{isCopilotRecording ? 'Stop' : 'Speak'}</span>
              </button>
              <input
                type="text"
                value={copilotQ}
                onChange={(e) => setCopilotQ(e.target.value)}
                placeholder="Ask in English, Hinglish (aaj ka profit kitna hai), Hindi, Marathi, Gujarati, Kannada, Telugu, or Tamil..."
                className="flex-1 min-w-[180px] px-4 py-2.5 min-h-[44px] text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
              />
              <button
                type="submit"
                disabled={busy || !copilotQ.trim()}
                className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 min-h-[44px] text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                <span>Ask</span>
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'insights') {
    return (
      <div className="space-y-6">
        {/* Instant Deterministic Business KPIs (0ms client computation) */}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-4">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-orange-600" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.insights} — Instant Performance Snapshot</h2>
                <p className="text-xs text-stone-500">
                  Real-time metrics computed immediately from your local/database records; AI commentary loads separately below.
                </p>
              </div>
            </div>
            <div className="inline-flex p-1 bg-amber-100/80 border border-amber-300/70 rounded-xl text-xs">
              {(['7d', '30d', '90d', 'all'] as const).map((rng) => (
                <button
                  key={rng}
                  type="button"
                  onClick={() => setInsightsRange(rng)}
                  className={`px-3 py-1 rounded-lg font-semibold uppercase ${
                    insightsRange === rng ? 'bg-[#FFFDF5] text-[#9A3412] shadow-xs' : 'text-[#6E4E37]'
                  }`}
                >
                  {rng === 'all' ? 'All Time' : rng}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-2xl">
              <div className="text-stone-500">Sales ({insightsRange === 'all' ? 'All' : insightsRange})</div>
              <div className="text-xl font-bold font-mono text-stone-900 mt-1 tabular-nums">
                ₹{deterministicInsights.revenue.toLocaleString('en-IN')}
              </div>
              <div className="text-[11px] text-[#6E4E37] mt-0.5">
                {deterministicInsights.invoiceCount} invoices · Avg ₹{deterministicInsights.avgTicket.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-2xl">
              <div className="text-stone-500">Operating Expenses</div>
              <div className="text-xl font-bold font-mono text-red-700 mt-1 tabular-nums">
                ₹{deterministicInsights.totalExpenses.toLocaleString('en-IN')}
              </div>
              <div className="text-[11px] text-[#6E4E37] mt-0.5">
                Returns: ₹{deterministicInsights.totalReturns.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-4 vv-surface-butter border border-amber-300/80 rounded-2xl">
              <div className="text-[#7C2D12] font-semibold">Period Net Cash Flow</div>
              <div className="text-xl font-bold font-mono text-[#291D14] mt-1 tabular-nums">
                ₹{deterministicInsights.netCashFlow.toLocaleString('en-IN')}
              </div>
              <div className="text-[11px] text-[#6E4E37] mt-0.5">
                Pending Udhaar Total: ₹{snapshot.pendingUdhaarTotal.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-2xl">
              <div className="text-stone-500">Low Stock / Audit Alerts</div>
              <div className="text-xl font-bold font-mono text-orange-700 mt-1 tabular-nums">
                {snapshot.lowStockProducts.length} / {snapshot.accountingIssues.length}
              </div>
              <div className="text-[11px] text-[#6E4E37] mt-0.5">
                Health Score: {snapshot.healthScore.hasEnoughData ? `${snapshot.healthScore.overallScore}/100` : 'Collecting data'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-2xl space-y-2">
              <div className="font-bold text-[#291D14]">Top Products in Selected Range</div>
              {deterministicInsights.topProducts.length === 0 ? (
                <p className="text-stone-500">No sales recorded in this date window.</p>
              ) : (
                <div className="space-y-1.5">
                  {deterministicInsights.topProducts.map((p) => (
                    <div key={p.name} className="flex items-center justify-between">
                      <span className="font-medium text-stone-800">{p.name} ({p.qty})</span>
                      <span className="font-mono font-bold text-stone-900">₹{Math.round(p.revenue).toLocaleString('en-IN')}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-2xl space-y-2">
              <div className="font-bold text-[#291D14]">Top Pending Udhaar Follow-Ups</div>
              {deterministicInsights.topDebtors.length === 0 ? (
                <p className="text-stone-500">No pending customer Udhaar balances.</p>
              ) : (
                <div className="space-y-1.5">
                  {deterministicInsights.topDebtors.map((c) => (
                    <div key={c.id} className="flex items-center justify-between">
                      <span className="font-medium text-stone-800">{c.name}</span>
                      <span className="font-mono font-bold text-orange-700">₹{c.outstandingBalance.toLocaleString('en-IN')}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Non-blocking Asynchronous AI Strategic Advice */}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-amber-200/60 pb-4">
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-orange-600" />
              <div>
                <h3 className="text-base font-bold text-stone-900">AI Strategic Insights (7 Areas)</h3>
                <p className="text-xs text-stone-500">
                  Covers revenue growth, expense control, credit collection, inventory optimization, cash flow &amp; risks.
                  {insightsUpdatedAt ? ` · Last updated ${new Date(insightsUpdatedAt).toLocaleTimeString('en-IN')}` : ''}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={insightsLoading}
              onClick={() => void handleGenerateInsights(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
            >
              {insightsLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>{insightsText ? 'Refresh AI Advice' : t.common.generateAiAdvice}</span>
            </button>
          </div>

          {insightsError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-center justify-between gap-2">
              <span>{insightsError}</span>
              <button
                type="button"
                onClick={() => void handleGenerateInsights(true)}
                className="font-semibold underline shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {insightsLoading && !insightsText ? (
            <div className="space-y-2.5 p-5 bg-amber-50/60 border border-amber-200/70 rounded-2xl">
              <div className="h-4 w-48 vv-skeleton rounded" />
              <div className="h-3 w-full vv-skeleton rounded" />
              <div className="h-3 w-5/6 vv-skeleton rounded" />
              <div className="h-3 w-4/6 vv-skeleton rounded" />
            </div>
          ) : insightsText ? (
            <div className="p-5 bg-amber-50/50 border border-amber-200 rounded-2xl text-sm text-stone-800 whitespace-pre-wrap leading-relaxed">
              {insightsText}
            </div>
          ) : (
            <div className="py-8 text-center text-xs text-stone-500">
              Click <strong>{t.common.generateAiAdvice}</strong> to generate structured AI commentary for your shop.
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'health_score') {
    const hs = snapshot.healthScore;
    return (
      <div className="space-y-6">
        <div className="vv-golden-banner rounded-3xl p-6 sm:p-8 text-[#291D14] flex flex-wrap items-center justify-between gap-6">
          <div className="space-y-1.5">
            <div className="text-xs font-bold text-[#9A3412] flex items-center gap-1.5">
              <Activity className="w-4 h-4 text-orange-600" />
              <span>{t.nav.health_score}</span>
            </div>
            <div className="text-4xl font-bold font-mono tabular-nums text-[#291D14]">
              {hs.hasEnoughData ? `${hs.overallScore} / 100` : 'Insufficient Data'}
            </div>
            <div className="text-sm text-[#7C2D12] font-semibold">Rating: {hs.grade}</div>
            <p className="text-xs text-[#5C4328] max-w-2xl pt-1">{hs.methodologyNote}</p>
          </div>
          {!hs.hasEnoughData && (
            <button
              type="button"
              onClick={() => onNavigate('sales')}
              className="px-4 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              Add Sales &amp; Products
            </button>
          )}
        </div>

        {hs.hasEnoughData && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {hs.factors.map((f) => (
              <div key={f.key} className="vv-surface-3d rounded-2xl p-5 space-y-2">
                <div className="flex items-center justify-between text-xs font-bold text-stone-900">
                  <span>{f.label}</span>
                  <span className="font-mono text-orange-700 tabular-nums">
                    {f.score} / {f.maxScore}
                  </span>
                </div>
                <div className="w-full h-2.5 bg-amber-100 rounded-full overflow-hidden">
                  <div
                    className="h-full vv-amber-glow rounded-full"
                    style={{ width: `${Math.round((f.score / Math.max(1, f.maxScore)) * 100)}%` }}
                  />
                </div>
                <p className="text-xs text-stone-600">{f.explanation}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (mode === 'cash_flow') {
    const cf = snapshot.cashFlowForecast;
    return (
      <div className="space-y-6">
        <div className="vv-surface-3d rounded-2xl p-6 space-y-5">
          <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
            <TrendingUp className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-lg font-bold text-stone-900">{t.nav.cash_flow}</h2>
              <p className="text-xs text-stone-500">
                Computed exclusively from recorded Cash/UPI/Bank inflows &amp; expenses (pending Udhaar excluded until collected).
              </p>
            </div>
          </div>

          {!cf.hasEnoughData ? (
            <div className="py-10 text-center space-y-3">
              <p className="text-sm text-stone-600">{t.empty.noReports}</p>
              <button
                type="button"
                onClick={() => onNavigate('payments')}
                className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                Record Cash / UPI Activity
              </button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 bg-amber-50/70 rounded-2xl border border-amber-200/60">
                  <div className="text-xs text-stone-500">Recorded Cash Inflow</div>
                  <div className="text-xl font-bold font-mono text-stone-900 mt-1 tabular-nums">
                    ₹{cf.currentRecordedCashInflow.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-4 bg-amber-50/70 rounded-2xl border border-amber-200/60">
                  <div className="text-xs text-stone-500">Recorded Cash Outflow</div>
                  <div className="text-xl font-bold font-mono text-red-700 mt-1 tabular-nums">
                    ₹{cf.currentRecordedCashOutflow.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-4 bg-amber-50/70 rounded-2xl border border-amber-200/60">
                  <div className="text-xs text-stone-500">Estimated Cash Balance</div>
                  <div className="text-xl font-bold font-mono text-stone-900 mt-1 tabular-nums">
                    ₹{cf.estimatedCashBalance.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-4 vv-golden-banner text-[#291D14] rounded-2xl">
                  <div className="text-xs font-semibold text-[#9A3412]">Projected 30-Day End Cash</div>
                  <div className="text-xl font-bold font-mono mt-1 tabular-nums text-[#291D14]">
                    ₹{cf.projected30DayEndBalance.toLocaleString('en-IN')}
                  </div>
                </div>
              </div>

              <div className="p-4 bg-[#FFFDF5] border border-amber-200/80 rounded-xl space-y-1.5 text-xs text-[#5C4328]">
                <div className="font-bold text-[#291D14]">Methodology &amp; Assumptions</div>
                {cf.assumptions.map((a) => (
                  <div key={a}>• {a}</div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // STOCK DEMAND PREDICTION MODE
  return (
    <div className="space-y-6">
      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="border-b border-amber-200/60 pb-3">
          <h2 className="text-lg font-bold text-stone-900">{t.nav.stock_prediction}</h2>
          <p className="text-xs text-stone-500">
            Estimates average daily usage and suggested 14-day reorder quantities based on recorded sales velocity.
          </p>
        </div>

        {snapshot.stockPredictions.length === 0 ? (
          <p className="text-sm text-stone-500 py-8 text-center">{t.empty.noProducts}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-amber-200/70 text-stone-500">
                  <th className="py-2.5 pr-3 font-semibold">Product</th>
                  <th className="py-2.5 pr-3 text-right font-semibold">Available</th>
                  <th className="py-2.5 pr-3 text-right font-semibold">Units Sold</th>
                  <th className="py-2.5 pr-3 text-right font-semibold">Avg Daily Use</th>
                  <th className="py-2.5 pr-3 text-right font-semibold">Est. Days Left</th>
                  <th className="py-2.5 pr-3 font-semibold">Est. Stockout</th>
                  <th className="py-2.5 text-right font-semibold">Suggested Reorder</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {snapshot.stockPredictions.map((p) => (
                  <tr key={p.productId}>
                    <td className="py-2.5 pr-3 font-semibold text-stone-900">{p.productName}</td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums">
                      {p.availableStock} {p.unit}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums">{p.unitsSoldInWindow}</td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums">{p.avgDailyUsage}</td>
                    <td className="py-2.5 pr-3 text-right font-mono font-bold tabular-nums text-orange-700">
                      {p.estimatedDaysRemaining !== null ? `${p.estimatedDaysRemaining} d` : 'No sales yet'}
                    </td>
                    <td className="py-2.5 pr-3 tabular-nums text-stone-600">
                      {p.estimatedStockoutDate || '—'}
                    </td>
                    <td className="py-2.5 text-right font-mono font-bold tabular-nums">
                      {p.suggestedReorderQty > 0 ? `${p.suggestedReorderQty} ${p.unit}` : 'Stocked'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
