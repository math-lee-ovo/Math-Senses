// examples/01-video-read-loop.mjs
// Reference loop for the gpt-6.3-astra Responses API (`video_read` client tool).
//
// Highlights:
//   - Stateless multi-round accumulation (store: false, include: ['reasoning.encrypted_content'])
//   - Explicit per-modality consent reflected in both Round 1 prompt and video_metadata_call_output
//   - Playhead-locked 6s window (no drift during network round-trips, no future spoilers)
//   - Exact UTF-8 byte ceiling check (8 MiB) and timelineVersion invalidation
//   - Fail-fast error semantics (coded Errors)
//
// Media extraction is injected via `adapters` for browser, desktop, or server runtimes.
// Keep long-lived API keys on your backend/proxy; do not embed them in browser bundles.

import { LIMITS, clampFps, clampReadWindow, frameTimes } from './02-window-and-wav-snippet.mjs';

export const MODEL = 'gpt-6.3-astra';

export function makeWatchError(message, code) {
  const err = new Error(message);
  err.code = code || 'WATCH_ERROR';
  return err;
}

export function buildEndpoint(base) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  if (!b) throw makeWatchError('Missing Base URL', 'CONFIG_MISSING');
  return /\/responses$/i.test(b) ? b : b + '/responses';
}

export function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).byteLength;
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(str, 'utf8');
  return str.length;
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + ':' + (r < 10 ? '0' : '') + r;
}

export function extractOutputText(json) {
  if (!json) return '';
  if (typeof json.output_text === 'string' && json.output_text.trim()) return json.output_text.trim();
  const out = [];
  for (const item of Array.isArray(json.output) ? json.output : []) {
    if (item && item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && (part.type === 'output_text' || part.type === 'text')) out.push(part.text || '');
      }
    }
  }
  return out.join('\n').trim();
}

export function buildWatchPrompt(opts = {}) {
  const title = opts.videoTitle || 'current video';
  const playhead = Math.max(0, Number(opts.playheadSec) || 0);
  const consent = {
    frames: !!(opts.consent && opts.consent.frames === true),
    audio: !!(opts.consent && opts.consent.audio === true)
  };

  let modalityLine;
  if (consent.frames && consent.audio) {
    modalityLine = 'Authorized modalities: frames + audio. Answer only from what you actually receive.';
  } else if (consent.frames) {
    modalityLine = 'Authorized modality: frames ONLY (audio is not authorized; do not request audio and do not claim to hear sound).';
  } else if (consent.audio) {
    modalityLine = 'Authorized modality: audio ONLY (frames are not authorized; do not request frames and do not claim to see visuals).';
  } else {
    throw makeWatchError('At least one of frames or audio must be authorized', 'CONSENT_REQUIRED');
  }

  const lines = [
    `You are watching "${title}" with the user (current playhead ${formatClock(playhead)}).`,
    modalityLine,
    'Keep the reply brief and natural (1-3 sentences). Never spoil content beyond the current playhead.'
  ];
  if (opts.promptText) lines.push('', String(opts.promptText));
  return lines.join('\n');
}

async function postJson(endpoint, apiKey, payloadString, fetchImpl, timeoutMs) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => {
    try { if (ctl) ctl.abort(); } catch (_) {}
  }, timeoutMs || LIMITS.requestTimeoutMs);
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey
      },
      body: payloadString,
      signal: ctl ? ctl.signal : undefined
    });
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
    throw makeWatchError('Request failed: ' + (aborted ? 'timeout' : String((e && e.message) || e)), 'REQUEST_FAILED');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  return { ok: !!res.ok, status: Number(res.status) || 0, text };
}

/**
 * Run one stateless `video_read` observation loop against gpt-6.3-astra.
 *
 * Required `adapters`:
 *   - getMetadata(): Promise<{ duration_seconds, width, height, source_fps, has_audio }>
 *   - captureFrames(timesSec: number[]): Promise<Array<{ timestamp_seconds: number, image_url: string }>>
 *   - extractAudioWav(startSec: number, endSec: number): Promise<string> // data:audio/wav;base64,...
 */
export async function runVideoReadLoop(opts = {}) {
  if (opts.model && opts.model !== MODEL) {
    throw makeWatchError(`This reference loop targets ${MODEL} only`, 'MODEL_UNSUPPORTED');
  }
  const endpoint = buildEndpoint(opts.base);
  const apiKey = String(opts.apiKey || '').trim();
  if (!apiKey) throw makeWatchError('Missing API key', 'CONFIG_MISSING');

  // Lock playhead at observation start so network latency does not slide the 6s window away.
  const lockedPlayhead = Math.max(0, Number(opts.playheadSec) || 0);
  if (!(lockedPlayhead > 0)) throw makeWatchError('Video has not started playing', 'NOT_PLAYING');

  const consent = {
    frames: !!(opts.consent && opts.consent.frames === true),
    audio: !!(opts.consent && opts.consent.audio === true)
  };
  if (!consent.frames && !consent.audio) {
    throw makeWatchError('Neither frames nor audio is authorized', 'CONSENT_REQUIRED');
  }

  const adapters = opts.adapters || {};
  if (typeof adapters.getMetadata !== 'function') {
    throw makeWatchError('Missing adapters.getMetadata', 'ADAPTER_MISSING');
  }

  const fetchImpl = opts.fetchImpl || fetch;
  const maxRounds = Math.max(1, Number(opts.maxRounds) || LIMITS.maxRounds);
  const maxRequestBytes = Number(opts.maxRequestBytes) || LIMITS.maxRequestBytes;
  const maxOutputTokens = Math.max(1, Number(opts.maxOutputTokens) || 600);
  const windowSec = Number(opts.windowSec) || LIMITS.windowSec;
  const includeEncryptedReasoning = opts.includeEncryptedReasoning !== false;
  const videoId = 'local_' + String(opts.videoId || 'video').slice(0, 24);

  const timelineVersion = opts.timelineVersion != null ? opts.timelineVersion : 0;
  const getTimeline = typeof opts.getTimelineVersion === 'function'
    ? opts.getTimelineVersion
    : () => timelineVersion;
  const checkTimeline = () => {
    if (getTimeline() !== timelineVersion) {
      throw makeWatchError('Timeline changed during observation; discarding result', 'STALE_TIMELINE');
    }
  };

  let inputArr = [{
    role: 'user',
    content: [
      { type: 'input_video_reference', execution: 'client', video_id: videoId },
      {
        type: 'input_text',
        text: buildWatchPrompt({
          videoTitle: opts.videoTitle,
          playheadSec: lockedPlayhead,
          consent,
          promptText: opts.promptText
        })
      }
    ]
  }];

  for (let round = 0; round < maxRounds; round++) {
    checkTimeline();
    const body = {
      model: MODEL,
      tools: [{ type: 'video_read', execution: 'client' }],
      store: false,
      stream: false,
      input: inputArr,
      max_output_tokens: maxOutputTokens
    };
    if (includeEncryptedReasoning) {
      body.include = ['reasoning.encrypted_content'];
    }
    const payloadString = JSON.stringify(body);
    if (utf8ByteLength(payloadString) > maxRequestBytes) {
      throw makeWatchError(`Request body exceeds ${maxRequestBytes} UTF-8 bytes`, 'REQUEST_TOO_LARGE');
    }

    const res = await postJson(endpoint, apiKey, payloadString, fetchImpl, opts.timeoutMs);
    checkTimeline();
    if (!res.ok) {
      throw makeWatchError(`HTTP ${res.status}`, 'HTTP_' + res.status);
    }

    let json;
    try {
      json = JSON.parse(res.text);
    } catch (_) {
      throw makeWatchError('Non-JSON response from upstream', 'BAD_RESPONSE');
    }

    const items = Array.isArray(json && json.output) ? json.output : [];
    inputArr = inputArr.concat(items);

    const calls = items.filter((item) => item && /call$/.test(String(item.type || '')));
    if (!calls.length) {
      const reply = extractOutputText(json);
      if (!reply) throw makeWatchError('Model returned empty text', 'EMPTY_REPLY');
      return { reply, rounds: round + 1, model: MODEL };
    }

    for (const call of calls) {
      if (call.type === 'video_metadata_call') {
        const meta = await adapters.getMetadata();
        checkTimeline();
        inputArr.push({
          type: 'video_metadata_call_output',
          call_id: call.call_id,
          execution: 'client',
          output: {
            duration_seconds: Math.round((Number(meta.duration_seconds) || 0) * 1000) / 1000,
            width: Math.max(1, Number(meta.width) || 640),
            height: Math.max(1, Number(meta.height) || 360),
            source_fps: Number(meta.source_fps) || 25,
            has_audio: consent.audio ? !!meta.has_audio : false
          }
        });
      } else if (call.type === 'video_read_call') {
        const win = clampReadWindow(call.start_seconds, call.end_seconds, lockedPlayhead, windowSec);
        let output;
        if (!win) {
          output = `Requested range is unplayed or outside the recent ${windowSec}s window`;
        } else {
          const mods = Array.isArray(call.modalities) ? call.modalities : ['frames', 'audio'];
          for (const m of mods) {
            if (m !== 'frames' && m !== 'audio') {
              throw makeWatchError('Unsupported modality: ' + String(m), 'UNSUPPORTED_MODALITY');
            }
          }
          output = {};
          if (mods.includes('frames')) {
            if (!consent.frames) throw makeWatchError('Frame capture not authorized', 'CONSENT_REQUIRED');
            if (typeof adapters.captureFrames !== 'function') {
              throw makeWatchError('Missing adapters.captureFrames', 'ADAPTER_MISSING');
            }
            const times = frameTimes(win.startSec, win.endSec, clampFps(call.frames && call.frames.fps));
            const frames = await adapters.captureFrames(times);
            checkTimeline();
            if (!Array.isArray(frames) || !frames.length) {
              throw makeWatchError('Frame capture returned empty result', 'FRAME_CAPTURE_FAILED');
            }
            output.frames = frames;
          }
          if (mods.includes('audio')) {
            if (!consent.audio) throw makeWatchError('Audio capture not authorized', 'CONSENT_REQUIRED');
            if (typeof adapters.extractAudioWav !== 'function') {
              throw makeWatchError('Missing adapters.extractAudioWav', 'ADAPTER_MISSING');
            }
            const wavUrl = await adapters.extractAudioWav(win.startSec, win.endSec);
            checkTimeline();
            if (!wavUrl) throw makeWatchError('Audio extraction returned empty result', 'AUDIO_CAPTURE_FAILED');
            output.audio = { start_seconds: win.startSec, audio_url: wavUrl };
          }
        }
        inputArr.push({
          type: 'video_read_call_output',
          call_id: call.call_id,
          execution: 'client',
          status: 'completed',
          output
        });
      } else {
        throw makeWatchError('Unknown client call type: ' + String(call.type), 'UNKNOWN_CALL');
      }
    }
  }

  throw makeWatchError(`Exceeded max tool rounds (${maxRounds})`, 'MAX_ROUNDS');
}
