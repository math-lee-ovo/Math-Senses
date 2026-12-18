# Architecture Blueprint: Watch Video Together with `gpt-6.3-astra`

This document describes the architecture and five engineering guardrails for building client-driven video watching on `gpt-6.3-astra`. Runtime media adapters (DOM capture, audio buffers, cross-browser shims, UI, and backend proxies) are separated behind small interfaces so each host application can implement them for its own environment.

---

## 1. Core Idea: Pull-on-Demand, Never Upload Whole Videos

Instead of uploading an entire video or pushing unrequested frames on a fixed timer, the `video_read` client tool lets the model pull only what it needs:

1. **Client holds the media locally** (`<video>` element, local file, desktop capture, or server-side `ffmpeg` worker).
2. **Round 1 sends only a reference ID and locked playhead** (`input_video_reference` + `input_text`).
3. **Model asks for metadata** (`video_metadata_call`), then **asks for a specific time span and modalities** (`video_read_call`).
4. **Client clamps the span to already-played seconds**, extracts only the requested frames and/or 16 kHz WAV slice, and returns `video_read_call_output`.
5. **Model answers in 1 to 3 sentences** without ever seeing future frames.

```text
Client / Backend Proxy                   Responses API (gpt-6.3-astra)
  |                                                  |
  | 1. input_video_reference + locked playhead       |
  |------------------------------------------------->|
  |                                                  |
  | 2. video_metadata_call                           |
  |<-------------------------------------------------|
  | 3. video_metadata_call_output (dims/fps/audio)   |
  |------------------------------------------------->|
  |                                                  |
  | 4. video_read_call (start, end, modalities, fps) |
  |<-------------------------------------------------|
  | [clamp to played 6s window + check consent]      |
  | [adapter: extract JPEG frames + 16k mono WAV]    |
  | 5. video_read_call_output                        |
  |------------------------------------------------->|
  |                                                  |
  | 6. message (brief reply)                         |
  |<-------------------------------------------------|
```

> **Key custody**: Even when frame and audio extraction runs in the browser, route Responses API calls through your own backend proxy so long-lived API keys never reach browser clients.

---

## 2. Five Engineering Guardrails

### 2.1 Lock Playhead per Observation
Capture `lockedPlayhead = video.currentTime` once when an observation starts and clamp `video_read_call` against that locked timestamp.
- **Why**: Reading live `video.currentTime` on Round 2 or 3 after several seconds of network latency slides the 6-second window forward and can clip the earlier timestamps announced in Round 1.

### 2.2 Timeline Version Token (`STALE_TIMELINE`)
Maintain a monotonically increasing integer `timelineVersion` that increments on seek, source switch, or reset. Verify `getTimelineVersion() === timelineVersion` before every HTTP request and after every `await`.
- **Why**: Prevents a slow in-flight observation from surfacing commentary for a scene the user already scrubbed past.

### 2.3 Split Consent and Honest Metadata
Require explicit opt-in booleans `{ frames, audio }` (default `false`):
- Reject immediately before Round 1 if both are `false`.
- Reflect the exact authorized modalities in both the Round 1 prompt and `video_metadata_call_output.has_audio`.
- Re-check consent when fulfilling `video_read_call`.

### 2.4 Audio Memory Protection Pattern
Decoding a long video into raw PCM inside browser memory can exhaust mobile tab limits. A practical two-tier pattern:
- **Short videos**: Decode via `OfflineAudioContext(1, 1, 16000)` under a strict memory cap (for example **64 MiB**, checked by both pre-decode duration estimate `duration * 16000 * 2ch * 4B` and post-decode actual buffer bytes).
- **Long videos exceeding the cap**: Keep the 64 MiB cap fixed. Buffer only the most recent 20 to 30 seconds in a bounded rolling ring (for example ~8 MiB cap) during playback, and decode only the 1 to 2 chunks intersecting `[startSec, endSec]`.
- When targeting iOS Safari or cross-origin streams where browser audio capture is restricted, move audio extraction to a server-side `ffmpeg` adapter.

### 2.5 Stateless Accumulation and Exact UTF-8 Payload Cap
- Send `store: false` with `include: ["reasoning.encrypted_content"]` from Round 1, and accumulate `input + output + tool_output` on your side.
- Serialize the JSON body once and verify its **UTF-8 byte length** (`TextEncoder`) stays under `8 MiB` before sending.

---

## 3. Separation of Responsibilities

| Provided Here | Implemented by Your Host Stack |
|---|---|
| `gpt-6.3-astra` `video_read` wire contract and relay notes | Browser `<video>` seek/canvas capture and cleanup |
| Five guardrails (locked window, consent, timeline, memory pattern, payload cap) | Long-video rolling audio buffers or server-side `ffmpeg` |
| Adapter-injected `video_read` loop (`examples/01-video-read-loop.mjs`) | Backend API proxy, auth, rate limiting, and UI |
| Pure window clamp, timestamp schedule, and 16 kHz WAV encoder (`examples/02-window-and-wav-snippet.mjs`) | Custom retries, telemetry, and application-specific prompts |
