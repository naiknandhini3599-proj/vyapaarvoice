export interface AudioRecordingResult {
  audioBase64: string;
  mimeType: string;
  durationMs: number;
  maxRms: number;
  isSilent: boolean;
}

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/aac',
];

export function getSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function mapMicError(err: unknown): { message: string; permissionDenied: boolean } {
  const domErr = err as { name?: string; message?: string };
  const name = (domErr?.name || '').toLowerCase();
  const msg = domErr?.message || 'Could not access microphone.';

  if (name === 'notallowederror' || name === 'permissiondeniederror' || name === 'securityerror') {
    return {
      permissionDenied: true,
      message:
        'Microphone permission was denied. Tap the lock/site-settings icon in your browser bar to allow Microphone access, or upload an audio clip instead.',
    };
  }
  if (name === 'notfounderror' || name === 'devicesnotfounderror') {
    return {
      permissionDenied: false,
      message: 'No microphone hardware was detected on this device. Connect a mic or upload an audio file.',
    };
  }
  if (name === 'notreadableerror' || name === 'trackstarterror') {
    return {
      permissionDenied: false,
      message: 'Microphone is busy or used by another app/call. Close other audio apps and retry.',
    };
  }
  return {
    permissionDenied: false,
    message: `Microphone error: ${msg}`,
  };
}

export function fileToBase64Audio(file: File): Promise<{ audioBase64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const base64 = result.split(',')[1] || '';
      if (!base64) {
        reject(new Error('Could not read audio file data.'));
        return;
      }
      resolve({
        audioBase64: base64,
        mimeType: file.type || 'audio/webm',
      });
    };
    reader.onerror = () => reject(new Error('Failed to read selected audio file.'));
    reader.readAsDataURL(file);
  });
}

export class AudioCaptureSession {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private audioCtx: AudioContext | null = null;
  private rafId: number | null = null;
  private startedAt = 0;
  private maxRms = 0;
  private chosenMimeType = '';
  private onLevel?: (rms: number) => void;
  private resolveStop: ((res: AudioRecordingResult) => void) | null = null;
  private rejectStop: ((err: Error) => void) | null = null;

  async start(onLevel?: (rms: number) => void): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not supported in this browser.');
    }

    this.onLevel = onLevel;
    this.chunks = [];
    this.maxRms = 0;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.stream = stream;

    const tracks = stream.getAudioTracks();
    if (tracks.length === 0 || tracks.every((t) => t.readyState !== 'live')) {
      this.cleanup();
      throw new Error('Microphone track is not active. Check your device audio settings.');
    }

    const candidateMime = getSupportedAudioMimeType();
    const recorder = candidateMime
      ? new MediaRecorder(stream, { mimeType: candidateMime })
      : new MediaRecorder(stream);

    this.chosenMimeType = recorder.mimeType || candidateMime || 'audio/webm';
    this.recorder = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    recorder.onerror = () => {
      this.cleanup();
      this.rejectStop?.(new Error('Audio recording failed unexpectedly.'));
    };

    recorder.onstop = async () => {
      const durationMs = Math.max(0, Date.now() - this.startedAt);
      const maxRms = this.maxRms;
      const mimeType = this.chosenMimeType.split(';')[0] || 'audio/webm';
      const blob = new Blob(this.chunks, { type: mimeType });
      this.cleanup();

      if (blob.size < 128) {
        this.rejectStop?.(new Error('Recorded audio was empty. Speak clearly into your microphone and retry.'));
        return;
      }

      const isSilent = durationMs < 400 || maxRms < 0.006;

      try {
        const audioBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => {
            const out = String(reader.result || '');
            resolve(out.split(',')[1] || '');
          };
          reader.onerror = () => reject(new Error('Failed to encode recorded audio.'));
          reader.readAsDataURL(blob);
        });

        this.resolveStop?.({
          audioBase64,
          mimeType,
          durationMs,
          maxRms,
          isSilent,
        });
      } catch (err) {
        this.rejectStop?.(err instanceof Error ? err : new Error('Failed to encode audio recording.'));
      }
    };

    // Start Web Audio RMS monitor for visual level meter + silence detection
    try {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const buffer = new Float32Array(analyser.fftSize);
        this.audioCtx = ctx;

        const tick = () => {
          if (!this.audioCtx) return;
          analyser.getFloatTimeDomainData(buffer);
          let sumSq = 0;
          for (let i = 0; i < buffer.length; i++) {
            sumSq += buffer[i] * buffer[i];
          }
          const rms = Math.sqrt(sumSq / buffer.length);
          if (rms > this.maxRms) this.maxRms = rms;
          this.onLevel?.(rms);
          this.rafId = window.requestAnimationFrame(tick);
        };
        this.rafId = window.requestAnimationFrame(tick);
      }
    } catch {
      // Non-fatal: fallback without RMS metering if AudioContext blocked
      this.maxRms = 0.05;
    }

    this.startedAt = Date.now();
    recorder.start(250);
  }

  stop(): Promise<AudioRecordingResult> {
    return new Promise((resolve, reject) => {
      if (!this.recorder || this.recorder.state === 'inactive') {
        this.cleanup();
        reject(new Error('No active audio recording to stop.'));
        return;
      }
      this.resolveStop = resolve;
      this.rejectStop = reject;
      try {
        this.recorder.stop();
      } catch (err) {
        this.cleanup();
        reject(err instanceof Error ? err : new Error('Failed to stop recording.'));
      }
    });
  }

  cancel(): void {
    try {
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.onstop = null;
        this.recorder.stop();
      }
    } catch {
      // Ignore
    }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.recorder = null;
  }
}
