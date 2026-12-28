import { OUTPUT_ACTIVE_LEVEL, type LiveAudioCapture } from "./media.ts";
import { AudioCapture, AudioPlayback } from "./native.cjs";
import type { VoiceLockHandoffResponse } from "./voice-lock.ts";

const MIN_BARGE_IN_LEVEL = 0.04;
const OUTPUT_ECHO_RATIO = 0.65;
const DEFAULT_INPUT_SAMPLE_RATE = 24_000;
const DEFAULT_OUTPUT_SAMPLE_RATE = 24_000;
const DEFAULT_MICROPHONE_STALL_TIMEOUT_MS = 5_000;

/** Microphone and speaker PCM streaming for WebSocket voice transports. */
export interface PcmLiveMedia {
  startCapture(): Promise<void>;
  playAudio(pcm16Base64: string): void;
  clearPlayback(): void;
  setMuted(muted: boolean): void;
  close(): Promise<void>;
}

export interface PcmLiveMediaCallbacks {
  onAudioInput(pcm16Base64: string): void;
  onInputLevel(level: number): void;
  onOutputLevel(level: number): void;
  onMicrophoneRestarted(): void;
  onFailure(error: Error): void;
  /** Another session asked a shared relay for this call's audio. */
  onHandoffRequest?(): Promise<VoiceLockHandoffResponse>;
}

export interface LiveAudioPlayback {
  write(samples: Float32Array): void;
  stop(): void;
  end(): Promise<void>;
}

export interface LocalPcmLiveMediaOptions {
  inputSampleRate?: number;
  outputSampleRate?: number;
  createAudioCapture?: (
    sampleRate: number,
    onAudio: (error: Error | null, samples: Float32Array) => void,
  ) => LiveAudioCapture;
  createAudioPlayback?: (sampleRate: number) => LiveAudioPlayback;
  microphoneStallTimeoutMs?: number;
  /** Appended to microphone startup errors. */
  captureErrorHint?: string;
  now?: () => number;
}

export function pcmRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let squares = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    squares += sample * sample;
  }
  return Math.min(1, Math.sqrt(squares / samples.length));
}

export function float32ToPcm16Base64(samples: Float32Array): string {
  const bytes = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]!));
    const sample = clamped < 0
      ? Math.round(clamped * 32_768)
      : Math.round(clamped * 32_767);
    bytes.writeInt16LE(sample, index * 2);
  }
  return bytes.toString("base64");
}

export function pcm16Base64ToFloat32(pcm16Base64: string): Float32Array {
  const bytes = Buffer.from(pcm16Base64, "base64");
  const sampleCount = Math.floor(bytes.length / 2);
  const samples = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = bytes.readInt16LE(index * 2) / 32_768;
  }
  return samples;
}

/** Local microphone + speaker PCM audio with playback-clock echo gating. */
export class LocalPcmLiveMedia implements PcmLiveMedia {
  readonly #callbacks: PcmLiveMediaCallbacks;
  readonly #inputSampleRate: number;
  readonly #outputSampleRate: number;
  readonly #createAudioCapture: NonNullable<LocalPcmLiveMediaOptions["createAudioCapture"]>;
  readonly #createAudioPlayback: NonNullable<LocalPcmLiveMediaOptions["createAudioPlayback"]>;
  readonly #stallTimeoutMs: number;
  readonly #captureErrorHint: string | undefined;
  readonly #now: () => number;
  #recorder: LiveAudioCapture | undefined;
  #playback: LiveAudioPlayback | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  #drainTimer: NodeJS.Timeout | undefined;
  #lastFrameAt = 0;
  #recoveryAttempted = false;
  #outputLevel = 0;
  #playbackEndsAt = 0;
  #muted = false;
  #closed = false;
  #failed = false;

  constructor(
    callbacks: PcmLiveMediaCallbacks,
    options: LocalPcmLiveMediaOptions = {},
  ) {
    this.#callbacks = callbacks;
    this.#inputSampleRate = options.inputSampleRate ?? DEFAULT_INPUT_SAMPLE_RATE;
    this.#outputSampleRate = options.outputSampleRate ?? DEFAULT_OUTPUT_SAMPLE_RATE;
    this.#createAudioCapture = options.createAudioCapture ??
      ((rate, onAudio) => new AudioCapture(rate, onAudio));
    this.#createAudioPlayback = options.createAudioPlayback ??
      ((rate) => new AudioPlayback(rate));
    this.#stallTimeoutMs = options.microphoneStallTimeoutMs ??
      DEFAULT_MICROPHONE_STALL_TIMEOUT_MS;
    this.#captureErrorHint = options.captureErrorHint;
    this.#now = options.now ?? Date.now;
  }

  async startCapture(): Promise<void> {
    if (this.#closed || this.#recorder) return;
    try {
      this.#startRecorder();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (!this.#captureErrorHint) throw error;
      throw new Error(`${error.message} ${this.#captureErrorHint}`, {
        cause: error,
      });
    }
    const checkIntervalMs = Math.min(
      1_000,
      Math.max(10, Math.floor(this.#stallTimeoutMs / 2)),
    );
    this.#watchdog = setInterval(() => this.#checkStall(), checkIntervalMs);
  }

  playAudio(pcm16Base64: string): void {
    if (this.#closed || !pcm16Base64) return;
    const samples = pcm16Base64ToFloat32(pcm16Base64);
    if (samples.length === 0) return;
    try {
      if (!this.#playback) {
        this.#playback = this.#createAudioPlayback(this.#outputSampleRate);
      }
      this.#playback.write(samples);
    } catch (cause) {
      this.#fail(cause instanceof Error ? cause : new Error(String(cause)));
      return;
    }

    const level = pcmRmsLevel(samples);
    const durationMs = (samples.length / this.#outputSampleRate) * 1_000;
    const now = this.#now();
    this.#playbackEndsAt = Math.max(now, this.#playbackEndsAt) + durationMs;
    this.#outputLevel = Math.max(
      level,
      level > 0.002 ? OUTPUT_ACTIVE_LEVEL + 0.01 : 0,
    );
    this.#callbacks.onOutputLevel(this.#outputLevel);
    this.#scheduleDrain(this.#playbackEndsAt - now);
  }

  clearPlayback(): void {
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    this.#playbackEndsAt = 0;
    this.#outputLevel = 0;
    const playback = this.#playback;
    this.#playback = undefined;
    try {
      playback?.stop();
    } catch {}
    if (!this.#closed) this.#callbacks.onOutputLevel(0);
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopCapture();
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    const playback = this.#playback;
    this.#playback = undefined;
    try {
      playback?.stop();
    } catch {}
  }

  #scheduleDrain(delayMs: number): void {
    clearTimeout(this.#drainTimer);
    this.#drainTimer = setTimeout(() => {
      this.#drainTimer = undefined;
      if (this.#closed) return;
      if (this.#now() + 5 >= this.#playbackEndsAt) {
        this.#outputLevel = 0;
        this.#playbackEndsAt = 0;
        this.#callbacks.onOutputLevel(0);
      } else {
        this.#scheduleDrain(this.#playbackEndsAt - this.#now());
      }
    }, Math.max(10, Math.ceil(delayMs)));
    this.#drainTimer.unref?.();
  }

  #startRecorder(): void {
    let recorder: LiveAudioCapture | undefined;
    let synchronousError: Error | undefined;
    let installed = false;
    recorder = this.#createAudioCapture(this.#inputSampleRate, (error, samples) => {
      if (!installed) {
        synchronousError = error ?? undefined;
        return;
      }
      if (recorder !== this.#recorder || this.#closed) return;
      if (error) {
        this.#fail(error);
        return;
      }
      this.#lastFrameAt = this.#now();
      this.#handleAudio(samples);
    });
    if (synchronousError || this.#closed) {
      try {
        recorder.stop();
      } catch {}
      if (synchronousError) throw synchronousError;
      return;
    }
    this.#recorder = recorder;
    this.#lastFrameAt = this.#now();
    installed = true;
  }

  #checkStall(): void {
    if (this.#closed || !this.#recorder) return;
    if (this.#now() - this.#lastFrameAt < this.#stallTimeoutMs) return;
    if (this.#recoveryAttempted) {
      this.#fail(new Error(
        "Microphone capture stopped responding after automatic recovery. Restart Pi to reset its audio process.",
      ));
      return;
    }
    this.#recoveryAttempted = true;
    this.#callbacks.onMicrophoneRestarted();
    const recorder = this.#recorder;
    this.#recorder = undefined;
    try {
      recorder.stop();
    } catch {}
    try {
      this.#startRecorder();
    } catch (cause) {
      this.#fail(cause instanceof Error ? cause : new Error(String(cause)));
    }
  }

  #stopCapture(): void {
    clearInterval(this.#watchdog);
    this.#watchdog = undefined;
    const recorder = this.#recorder;
    this.#recorder = undefined;
    try {
      recorder?.stop();
    } catch {}
  }

  #handleAudio(samples: Float32Array): void {
    if (this.#muted || samples.length === 0) return;
    const inputLevel = pcmRmsLevel(samples);
    this.#callbacks.onInputLevel(inputLevel);
    const playbackActive =
      this.#outputLevel > OUTPUT_ACTIVE_LEVEL &&
      this.#now() < this.#playbackEndsAt;
    const echoThreshold = Math.max(
      MIN_BARGE_IN_LEVEL,
      this.#outputLevel * OUTPUT_ECHO_RATIO,
    );
    if (!playbackActive || inputLevel >= echoThreshold) {
      this.#callbacks.onAudioInput(float32ToPcm16Base64(samples));
    }
  }

  #fail(error: Error): void {
    if (this.#closed || this.#failed) return;
    this.#failed = true;
    this.#stopCapture();
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    try {
      this.#playback?.stop();
    } catch {}
    this.#playback = undefined;
    this.#callbacks.onFailure(error);
  }
}
