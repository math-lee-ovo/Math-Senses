# Protocol Notes: `gpt-6.3-astra` Client-Side `video_read` Loop

> All hostnames and API keys below are placeholders. This document separates the official OpenAI Responses API `video_read` contract from empirical notes observed on OpenAI-compatible relays.

## 1. Official Responses API Contract (`video_read` Client Tool)

- **Model**: `gpt-6.3-astra`
- **Endpoint**: `POST {base}/responses`
- **Headers**: `Authorization: Bearer <API_KEY>`, `Content-Type: application/json`
- **Stateless continuation flags**:
  - `store: false`, `stream: false`
  - `include: ["reasoning.encrypted_content"]` starting from Round 1 (required by OpenAI's official stateless multi-turn Responses specification so reasoning state carries across tool rounds without server-side storage)
- **Tool declaration**: `"tools": [{ "type": "video_read", "execution": "client" }]`

> Audio for this workflow uses the **Responses API**. Legacy Chat Completions `input_audio` parts are not accepted on this path.

## 2. Round 1: Client Video Reference

Send a client-local handle plus a concise prompt stating the locked playhead and authorized modalities:

```json
POST {base}/responses
{
  "model": "gpt-6.3-astra",
  "tools": [{ "type": "video_read", "execution": "client" }],
  "store": false,
  "stream": false,
  "include": ["reasoning.encrypted_content"],
  "max_output_tokens": 600,
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_video_reference", "execution": "client", "video_id": "local_demo" },
        { "type": "input_text", "text": "You are watching \"Demo\" with the user (current playhead 0:06)..." }
      ]
    }
  ]
}
```

## 3. Stateless Multi-Round Accumulation

Accumulate conversation turns on the client:

- **Round N `input`** = previous `input` + entire `output` array from Round N-1 + client tool outputs for Round N-1.
- Keep `tools`, `store: false`, `stream: false`, and `include: ["reasoning.encrypted_content"]` consistent across rounds.
- Enforce client-side hard caps: e.g. `maxRounds = 8`, `maxRequestBytes = 8 MiB` (measured in **UTF-8 bytes**).

### 3.1 `video_metadata_call`

Model emits:

```json
{ "type": "video_metadata_call", "call_id": "call_meta_1" }
```

Client responds with:

```json
{
  "type": "video_metadata_call_output",
  "call_id": "call_meta_1",
  "execution": "client",
  "output": {
    "duration_seconds": 12,
    "width": 640,
    "height": 360,
    "source_fps": 25,
    "has_audio": true
  }
}
```

> Tip: If the user did not authorize audio, report `"has_audio": false` (matching the Round 1 prompt) so the model does not request audio in the next turn.

### 3.2 `video_read_call`

Model emits:

```json
{
  "type": "video_read_call",
  "call_id": "call_read_1",
  "start_seconds": 0,
  "end_seconds": 6,
  "modalities": ["frames", "audio"],
  "frames": { "fps": 1 }
}
```

Client clamps `[start_seconds, end_seconds)` strictly into the **already-played recent window** (for example `[max(0, lockedPlayhead - 6), lockedPlayhead)`).

If the requested span is unplayed or outside the window, return a diagnostic string:

```json
{
  "type": "video_read_call_output",
  "call_id": "call_read_1",
  "execution": "client",
  "status": "completed",
  "output": "Requested range is unplayed or outside the recent 6s window"
}
```

Otherwise return only the requested and authorized modalities:

```json
{
  "type": "video_read_call_output",
  "call_id": "call_read_1",
  "execution": "client",
  "status": "completed",
  "output": {
    "frames": [
      { "timestamp_seconds": 0, "image_url": "data:image/jpeg;base64,..." },
      { "timestamp_seconds": 1, "image_url": "data:image/jpeg;base64,..." }
    ],
    "audio": {
      "start_seconds": 0,
      "audio_url": "data:audio/wav;base64,..."
    }
  }
}
```

Wire specifications:
- **`frames`**: JPEG data URLs (for example max long edge 768 px), `fps` clamped to `[0.25, 4]`, `timestamp_seconds` strictly increasing and `< end_seconds`.
- **`audio`**: 16 kHz, mono, 16-bit signed PCM WAV data URL.
- Reject unknown modalities outside `["frames", "audio"]`.

### 3.3 Terminal `message`

When `output` contains no `*call` items, read `json.output_text` (or concatenate `output[i].content[j].text` where `type` is `output_text` or `text`).

## 4. Empirical Notes on OpenAI-Compatible Relays

The matrix below reflects earlier probes against third-party OpenAI-compatible gateways, **not** automated CI verification against OpenAI direct endpoints. Behavior may vary by provider:

| Probe | Observed Relay Behavior |
|---|---|
| `POST /responses` text | Supported |
| `video_read` client 3-round loop (frames + 16 kHz WAV audio) | Supported on tested relays (verified on colors, spoken digits, and tones) |
| Standalone Responses `input_audio` (WAV data URL) | Passes speech probes, but pure-silence clips can trigger hallucinated speech on standalone audio; this reference targets joint `video_read` loops only |
| Legacy Chat Completions `input_audio` part | Not accepted on this path |
| `POST /v1/files` | Returned `404` on tested relays (do not assume Files API is available) |
| `previous_response_id` continuation | Returned `400 upstream_model_error` on tested relays; use stateless accumulation instead |
| `include: ["reasoning.encrypted_content"]` | Part of the official stateless Responses spec; relays that ignore unknown `include` entries can toggle `includeEncryptedReasoning: false` if needed |

> Verification boundary: `test/verify-examples.mjs` uses mocked HTTP responses only. Run your own integration test against your target endpoint before shipping to production.

## 5. Error Semantics

All errors fail fast with a coded `Error`:
- Non-2xx HTTP, network timeout (`AbortController`), missing consent, empty capture, unknown call/modality, or timeline change (`STALE_TIMELINE`) throw immediately.
- Retries and upstream routing policy belong in your host application layer.
