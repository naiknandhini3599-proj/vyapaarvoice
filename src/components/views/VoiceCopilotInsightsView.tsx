import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  TrendingUp,
  Upload,
  Volume2,
} from 'lucide-react';
import type {
  AppModuleId,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  ParsedVoiceCommand,
  SystemDiagnostics,
  VoiceActionResult,
} from '../../../shared/types.ts';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson } from '../../lib/api.ts';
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

  // Co-Pilot Q&A states
  const [copilotQ, setCopilotQ] = useState('');
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [copilotLang, setCopilotLang] = useState<LanguageCode>(language);
  const [isCopilotRecording, setIsCopilotRecording] = useState(false);
  const [isCopilotTranscribing, setIsCopilotTranscribing] = useState(false);
  const [copilotAudioLevel, setCopilotAudioLevel] = useState(0);
  const copilotSessionRef = useRef<AudioCaptureSession | null>(null);

  // AI Strategic Insights state
  const [insightsText, setInsightsText] = useState<string | null>(null);

  useEffect(() => {
    setCopilotLang(language);
  }, [language]);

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

  const handleClearVoiceDraft = () => {
    setTranscript('');
    setPreviewCmd(null);
    setError(null);
  };

  const handleRetryRecording = async () => {
    handleClearVoiceDraft();
    if (!isRecording) {
      await handleToggleMic();
    }
  };

  const handleAnalyzeCommand = async (previewOnly: boolean, confirmedOverride?: ParsedVoiceCommand) => {
    setError(null);
    if (!transcript.trim() && !confirmedOverride) {
      setError('Speak or type a command first.');
      return;
    }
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
          confirmedCommand: !previewOnly ? confirmedOverride || previewCmd || undefined : undefined,
        }),
      });
      if (json.preview) {
        setPreviewCmd(json.preview);
      }
      if (json.result) {
        setLastResult(json.result);
        setPreviewCmd(null);
      }
      if (json.snapshot) {
        onSnapshotUpdate(json.snapshot);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Voice command failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUndoDemoVoice = async (token: string) => {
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
        const text = await transcribeUploadedOrRecordedAudio(res.audioBase64, res.mimeType, copilotLang);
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

  const handleAskCopilot = async (questionText: string) => {
    const q = questionText.trim();
    if (!q) return;
    setError(null);
    const prevHistory = chatHistory.slice(-8).map((h) => ({ role: h.role, text: h.text }));
    setChatHistory((prev) => [...prev, { role: 'user', text: q, language: copilotLang }]);
    setCopilotQ('');
    setBusy(true);
    try {
      const json = await apiFetchJson<{ answer?: string; detectedLanguage?: LanguageCode }>('/api/copilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ question: q, language: copilotLang, history: prevHistory }),
      });
      if (!json.answer) throw new Error('AI Co-Pilot request failed.');
      const replyLang = json.detectedLanguage || copilotLang;
      setCopilotLang(replyLang);
      setChatHistory((prev) => [...prev, { role: 'assistant', text: json.answer!, language: replyLang }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI Co-Pilot error.');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateInsights = async () => {
    setBusy(true);
    setError(null);
    try {
      const json = await apiFetchJson<{ insights?: string }>('/api/reports/insights', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ language }),
      });
      if (!json.insights) throw new Error('Insights generation failed.');
      setInsightsText(json.insights);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate advice.');
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'voice') {
    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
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
            <div className="flex flex-wrap gap-2">
              {t.voice.examples.map((ex) => (
                <button
                  key={ex}
                  type="button"
                  onClick={() => {
                    setTranscript(ex);
                    setPreviewCmd(null);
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
                onClick={() => setPreviewCmd(null)}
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
                  onChange={(e) =>
                    setPreviewCmd((prev) =>
                      prev
                        ? {
                            ...prev,
                            amount: e.target.value === '' ? undefined : Number(e.target.value),
                            needsClarification: false,
                          }
                        : prev
                    )
                  }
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
                      onChange={(e) =>
                        setPreviewCmd((prev) =>
                          prev
                            ? {
                                ...prev,
                                paymentMode: e.target.value as ParsedVoiceCommand['paymentMode'],
                              }
                            : prev
                        )
                      }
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
      'Which customers owe the highest pending Udhaar?',
      'Which products are running low on stock and need reorder?',
      'Summarize today’s cash vs UPI collections.',
    ];
    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}
        <div className="vv-surface-3d rounded-2xl p-4 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/60 pb-3">
            <div className="flex items-center gap-2">
              <Bot className="w-5 h-5 text-orange-600 shrink-0" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.copilot}</h2>
                <p className="text-xs text-stone-500">
                  Speaks &amp; replies in your language, grounded strictly in your real database records.
                </p>
              </div>
            </div>
            <div className="text-[11px] font-semibold text-[#9A3412] bg-amber-100/80 border border-amber-300/70 px-2.5 py-1 rounded-lg">
              Active Language:{' '}
              {(SUPPORTED_LANGUAGES.find((l) => l.code === copilotLang) || activeLangMeta).nativeName}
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

          <div className="space-y-3 min-h-[220px] max-h-[420px] overflow-y-auto p-3 sm:p-4 vv-surface-butter border border-amber-300/70 rounded-2xl">
            {chatHistory.length === 0 ? (
              <p className="text-xs text-[#6E4E37] text-center py-12">
                Type or use the microphone button below to ask any financial, credit, or inventory question in any of our 7 languages.
              </p>
            ) : (
              chatHistory.map((turn, idx) => {
                const turnLangMeta =
                  SUPPORTED_LANGUAGES.find((l) => l.code === (turn.language || copilotLang)) || activeLangMeta;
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
                        {turn.role === 'user' ? 'You' : `VyapaarVoice Co-Pilot (${turnLangMeta.nativeName})`}
                      </span>
                      {turn.role === 'assistant' && (
                        <button
                          type="button"
                          onClick={() => handleSpeakReply(turn.text, turn.language || copilotLang, idx)}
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
              placeholder="Ask or speak in Hindi, Marathi, Gujarati, Kannada, Telugu, Tamil, or English..."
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
    );
  }

  if (mode === 'insights') {
    return (
      <div className="space-y-6">
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}
        <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-amber-200/60 pb-4">
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-orange-600" />
              <div>
                <h2 className="text-lg font-bold text-stone-900">{t.nav.insights}</h2>
                <p className="text-xs text-stone-500">
                  Covers revenue growth, expense control, credit collection, inventory optimization, cash flow &amp; risks.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={handleGenerateInsights}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              <span>{t.common.generateAiAdvice}</span>
            </button>
          </div>

          {insightsText ? (
            <div className="p-5 bg-amber-50/50 border border-amber-200 rounded-2xl text-sm text-stone-800 whitespace-pre-wrap leading-relaxed">
              {insightsText}
            </div>
          ) : (
            <div className="py-12 text-center text-sm text-stone-500">
              Click <strong>{t.common.generateAiAdvice}</strong> to generate structured recommendations tailored to your actual records.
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
