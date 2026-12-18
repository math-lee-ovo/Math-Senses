// examples/02-window-and-wav-snippet.mjs
// Illustrative pure-function snippets for the gpt-6.3-astra `video_read` contract:
//   1) Playhead-locked sliding window clamp (played range only, never future seconds)
//   2) Monotonic frame timestamp schedule strictly below end_seconds
//   3) 16 kHz mono 16-bit PCM -> WAV data URL encoder
//
// Note: Browser DOM frame capture (<video> seek/canvas), audio decoding caches,
// and long-video rolling buffers are intentionally left to your own runtime adapter.

export const LIMITS = Object.freeze({
  windowSec: 6,
  defaultFps: 1,
  minFps: 0.25,
  maxFps: 4,
  maxFramesPerScan: 30,
  audioSampleRate: 16000,
  maxRounds: 8,
  maxRequestBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 20000
});

export function clampFps(fps) {
  const f = Number(fps);
  if (!Number.isFinite(f) || f <= 0) return LIMITS.defaultFps;
  return Math.min(LIMITS.maxFps, Math.max(LIMITS.minFps, f));
}

export function windowForPlayhead(playheadSec, windowSec = LIMITS.windowSec) {
  const p = Math.max(0, Number(playheadSec) || 0);
  const w = Math.max(0.5, Number(windowSec) || LIMITS.windowSec);
  return {
    startSec: Math.max(0, Math.round((p - w) * 1000) / 1000),
    endSec: Math.round(p * 1000) / 1000
  };
}

/**
 * Clamp model-requested [start_seconds, end_seconds) into the recent played window.
 * Returns null if the requested range has not been played yet or falls outside the window.
 */
export function clampReadWindow(startSec, endSec, playheadSec, windowSec = LIMITS.windowSec) {
  const win = windowForPlayhead(playheadSec, windowSec);
  const s = Math.max(win.startSec, Number(startSec) || 0);
  const e = Math.min(win.endSec, Number(endSec) || 0);
  if (!(e > s)) return null;
  return { startSec: s, endSec: e };
}

/**
 * Compute strictly increasing frame timestamps in [startSec, endSec).
 */
export function frameTimes(startSec, endSec, fps) {
  const s = Number(startSec);
  const e = Number(endSec);
  if (!Number.isFinite(s) || !Number.isFinite(e) || !(e > s)) return [];
  const step = 1 / clampFps(fps);
  const out = [];
  for (let t = s; t < e - 1e-6 && out.length < LIMITS.maxFramesPerScan; t += step) {
    out.push(Math.round(t * 1000) / 1000);
  }
  if (!out.length) out.push(Math.round(s * 1000) / 1000);
  return out;
}

function toBase64(u8) {
  if (typeof btoa === 'function') {
    const parts = [];
    for (let i = 0; i < u8.length; i += 0x8000) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)));
    }
    return btoa(parts.join(''));
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64');
  throw new Error('Base64 encoding is not available in this runtime');
}

/**
 * Slice a decoded AudioBuffer-like object into a 16 kHz mono 16-bit PCM WAV data URL.
 * @param {{ sampleRate: number, length: number, numberOfChannels: number, getChannelData(ch: number): Float32Array }} buf
 */
export function encodePcmToWav16kDataUrl(buf, startSec, endSec) {
  if (!buf) return null;
  const sr = Number(buf.sampleRate) || 48000;
  const s0 = Math.max(0, Math.floor(Number(startSec) * sr));
  const s1 = Math.min(buf.length, Math.ceil(Number(endSec) * sr));
  if (!(s1 > s0)) return null;

  const outRate = LIMITS.audioSampleRate;
  const outLen = Math.max(1, Math.round(((s1 - s0) * outRate) / sr));
  const chN = buf.numberOfChannels || 1;
  const chans = [];
  for (let c = 0; c < chN; c++) chans.push(buf.getChannelData(c));

  const bytes = new Uint8Array(44 + outLen * 2);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x52494646, false); // RIFF
  dv.setUint32(4, 36 + outLen * 2, true);
  dv.setUint32(8, 0x57415645, false); // WAVE
  dv.setUint32(12, 0x666d7420, false); // fmt
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, outRate, true);
  dv.setUint32(28, outRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  dv.setUint32(36, 0x64617461, false); // data
  dv.setUint32(40, outLen * 2, true);

  for (let i = 0; i < outLen; i++) {
    const src = Math.min(buf.length - 1, s0 + Math.floor((i * sr) / outRate));
    let sum = 0;
    for (let ch = 0; ch < chN; ch++) sum += chans[ch][src] || 0;
    const sample = Math.max(-1, Math.min(1, sum / chN));
    dv.setInt16(44 + i * 2, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true);
  }
  return 'data:audio/wav;base64,' + toBase64(bytes);
}
