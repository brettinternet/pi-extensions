import assert from "node:assert/strict";
import { test } from "node:test";
import {
  float32ToPcm16Base64,
  LocalPcmLiveMedia,
  pcm16Base64ToFloat32,
  type LiveAudioPlayback,
} from "../../extensions/live-voice/pcm-media.ts";

test("round-trips Float32 samples through little-endian PCM16 base64", () => {
  const input = new Float32Array([-1, -0.5, 0, 0.5, 1]);
  const encoded = float32ToPcm16Base64(input);
  const decoded = pcm16Base64ToFloat32(encoded);
  assert.equal(decoded.length, input.length);
  for (let i = 0; i < input.length; i += 1) {
    assert.ok(Math.abs(decoded[i]! - input[i]!) < 0.001);
  }
});

test("suppresses low-level echo during speaker playback while allowing loud barge-in", async () => {
  let now = 1_000;
  let onAudioCallback: ((error: Error | null, samples: Float32Array) => void) | undefined;
  const sentAudio: string[] = [];
  const outputLevels: number[] = [];
  let playbackStopped = 0;

  const media = new LocalPcmLiveMedia(
    {
      onAudioInput: (b64) => sentAudio.push(b64),
      onInputLevel: () => {},
      onOutputLevel: (level) => outputLevels.push(level),
      onMicrophoneRestarted: () => {},
      onFailure: (error) => {
        throw error;
      },
    },
    {
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      now: () => now,
      createAudioCapture: (_rate, onAudio) => {
        onAudioCallback = onAudio;
        return { stop: () => {} };
      },
      createAudioPlayback: (): LiveAudioPlayback => ({
        write: () => {},
        stop: () => {
          playbackStopped += 1;
        },
        end: async () => {},
      }),
    },
  );

  await media.startCapture();

  // Play 100ms of moderately loud audio (2400 samples at 24kHz).
  const speakerSamples = new Float32Array(2_400).fill(0.2);
  media.playAudio(float32ToPcm16Base64(speakerSamples));
  assert.ok(outputLevels.at(-1)! > 0.015);

  // Soft mic audio during playback is gated out as echo.
  onAudioCallback!(null, new Float32Array(480).fill(0.05));
  assert.equal(sentAudio.length, 0);

  // Loud user barge-in exceeds echo threshold and passes through.
  onAudioCallback!(null, new Float32Array(480).fill(0.4));
  assert.equal(sentAudio.length, 1);

  // clearPlayback stops native playback immediately and drops output level to 0.
  media.clearPlayback();
  assert.equal(playbackStopped, 1);
  assert.equal(outputLevels.at(-1), 0);

  // After clearing playback, soft speech passes through normally.
  now += 5;
  onAudioCallback!(null, new Float32Array(480).fill(0.05));
  assert.equal(sentAudio.length, 2);

  await media.close();
});
