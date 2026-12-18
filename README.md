# Math · Senses

[中文说明](./README.zh-CN.md)

Independent video/audio integration reference for GPT-6.3 Astra (not an official OpenAI project).

> **Scope**: This repository provides the `video_read` protocol specification and minimal reference examples focusing on the core loop and adapter wiring; media capture and production integration are left to your own stack. It covers GPT-6.3 Astra watch-video integration notes and example code, not a full application.

> **Security note**: Frame and audio extraction can run in the browser, but long-lived API keys must stay on your backend or proxy. Never ship long-lived API keys to browser clients.

---

## Repository Layout

```text
Math-Senses/
├─ README.md                                  # Overview (EN)
├─ README.zh-CN.md                            # Overview (中文)
├─ docs/
│  ├─ PROTOCOL-6.3-ASTRA.md                   # Official wire contract vs. relay notes
│  └─ ARCHITECTURE.md                         # Architecture & engineering guardrails
├─ examples/
│  ├─ 01-video-read-loop.mjs                  # Stateless video_read loop (adapter-injected)
│  └─ 02-window-and-wav-snippet.mjs           # 6s window clamp, frame schedule, 16 kHz WAV
├─ test/
│  └─ verify-examples.mjs                     # Zero-dep mocked self-check
└─ package.json
```

## How It Works

1. **Send a client reference instead of uploading the full video**: Round 1 sends `input_video_reference`, a locked `playheadSec`, and explicit authorized modalities (`frames` / `audio`).
2. **Drive `video_read` statelessly**: Send `store: false` with `include: ["reasoning.encrypted_content"]` from Round 1, accumulating `input + output + tool_output` across `video_metadata_call`, `video_read_call`, and final `message`.
3. **Enforce client-side guardrails**: Clamp reads strictly to `[max(0, lockedPlayhead - 6), lockedPlayhead)` through your own `adapters`, enforce per-modality consent, abort stale observations on `timelineVersion` changes, and cap request payloads by exact UTF-8 byte length (8 MiB).

See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) and [`docs/PROTOCOL-6.3-ASTRA.md`](./docs/PROTOCOL-6.3-ASTRA.md) for protocol details and empirical relay notes.

## Minimal Usage Sketch (Adapter Pattern)

```js
import { runVideoReadLoop } from './examples/01-video-read-loop.mjs';

const result = await runVideoReadLoop({
  base: 'https://your-backend-proxy.example/v1',
  apiKey: process.env.OPENAI_API_KEY, // keep on backend; do not expose to browsers
  videoId: 'demo_clip',
  videoTitle: 'Demo Clip',
  playheadSec: 6.0,
  consent: { frames: true, audio: true },
  timelineVersion,
  getTimelineVersion: () => timelineVersion,
  adapters: {
    getMetadata: async () => ({ duration_seconds: 120, width: 1280, height: 720, source_fps: 25, has_audio: true }),
    captureFrames: async (timesSec) => timesSec.map((t) => ({ timestamp_seconds: t, image_url: 'data:image/jpeg;base64,...' })),
    extractAudioWav: async (startSec, endSec) => 'data:audio/wav;base64,...'
  }
});
console.log(result.reply);
```

## Self-Check (Mocked HTTP)

```bash
node test/verify-examples.mjs
```

> Note: `test/verify-examples.mjs` uses mocked HTTP responses to verify loop logic, guardrails, and WAV encoding. It does not invoke live OpenAI endpoints.

## Scope

- Targets `gpt-6.3-astra` via Responses API `video_read` client tool.
- Focuses on the protocol loop, window math, and PCM-to-WAV formatting; browser DOM frame capture, long-video audio buffers, demo UIs, and backend proxies are implemented by the host application.
- Fails fast with coded `Error` objects (`CONSENT_REQUIRED`, `STALE_TIMELINE`, `HTTP_*`, `REQUEST_TOO_LARGE`, etc.).

## Notice

Public technical reference by `math-lee-ovo`.

Use this repository as a reference and design your own implementation. Everyone's situation is different: some build frontends, some write plain HTML, some call the API directly, some ship apps.

But the author's original intent is for it to truly walk with you through the rings of the years.

> Easter egg: this approach can be reused with the Gemini 4 series, but the model architecture is different, so not all of it carries over.
