import type {
  AudioCapture as AudioCaptureType,
  AudioPlayback as AudioPlaybackType,
  LiveWebRtcPeer as LiveWebRtcPeerType,
  deviceCheckGenerateToken as deviceCheckGenerateTokenType,
} from "@oh-my-pi/pi-natives";

export type AudioCapture = AudioCaptureType;
export type AudioPlayback = AudioPlaybackType;
export type LiveWebRtcPeer = LiveWebRtcPeerType;

export const AudioCapture: typeof AudioCaptureType;
export const AudioPlayback: typeof AudioPlaybackType;
export const LiveWebRtcPeer: typeof LiveWebRtcPeerType;
export const deviceCheckGenerateToken: typeof deviceCheckGenerateTokenType;
