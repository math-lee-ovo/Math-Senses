// test/verify-examples.mjs: Zero-dependency mocked self-check for the reference examples.
// Uses mocked HTTP responses only; does not call live API endpoints.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LIMITS,
  clampFps,
  windowForPlayhead,
  clampReadWindow,
  frameTimes,
  encodePcmToWav16kDataUrl
} from '../examples/02-window-and-wav-snippet.mjs';

import {
  MODEL,
  buildEndpoint,
  buildWatchPrompt,
  utf8ByteLength,
  runVideoReadLoop
} from '../examples/01-video-read-loop.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  PASS', name);
}

await test('window clamp enforces played-only 6s window', () => {
  assert.deepEqual(windowForPlayhead(20), { startSec: 14, endSec: 20 });
  assert.deepEqual(windowForPlayhead(3), { startSec: 0, endSec: 3 });
  assert.deepEqual(clampReadWindow(10, 25, 20), { startSec: 14, endSec: 20 });
  assert.equal(clampReadWindow(20, 26, 20), null);
  assert.equal(clampFps(10), 4);
  assert.equal(clampFps(0.1), 0.25);
});

await test('frameTimes produces strictly increasing timestamps < endSec', () => {
  assert.deepEqual(frameTimes(10, 16, 1), [10, 11, 12, 13, 14, 15]);
  assert.deepEqual(frameTimes(0, 2, 2), [0, 0.5, 1, 1.5]);
  assert.equal(frameTimes(5, 5, 1).length, 0);
});

await test('encodePcmToWav16kDataUrl emits valid 16 kHz mono 16-bit PCM WAV header', () => {
  const sr = 48000;
  const buf = {
    sampleRate: sr,
    length: sr * 2,
    numberOfChannels: 2,
    getChannelData: () => new Float32Array(sr * 2)
  };
  const url = encodePcmToWav16kDataUrl(buf, 0, 1);
  assert.ok(url.startsWith('data:audio/wav;base64,'));
  const raw = Buffer.from(url.slice('data:audio/wav;base64,'.length), 'base64');
  assert.equal(raw.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(raw.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(raw.readUInt16LE(20), 1); // PCM
  assert.equal(raw.readUInt16LE(22), 1); // mono
  assert.equal(raw.readUInt32LE(24), LIMITS.audioSampleRate);
  assert.equal(raw.readUInt16LE(34), 16);
  assert.equal(raw.length, 44 + 16000 * 2);
});

await test('buildWatchPrompt reflects exact consent and rejects empty consent', () => {
  const both = buildWatchPrompt({ playheadSec: 6, consent: { frames: true, audio: true } });
  assert.ok(both.includes('frames + audio'));
  const framesOnly = buildWatchPrompt({ playheadSec: 6, consent: { frames: true, audio: false } });
  assert.ok(framesOnly.includes('frames ONLY'));
  const audioOnly = buildWatchPrompt({ playheadSec: 6, consent: { frames: false, audio: true } });
  assert.ok(audioOnly.includes('audio ONLY'));
  assert.throws(
    () => buildWatchPrompt({ playheadSec: 6, consent: { frames: false, audio: false } }),
    (e) => e.code === 'CONSENT_REQUIRED'
  );
});

await test('runVideoReadLoop completes 3-round stateless flow with encrypted reasoning include', async () => {
  const seenBodies = [];
  let step = 0;
  const mockFetch = async (url, init) => {
    assert.equal(url, 'https://example.invalid/v1/responses');
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    assert.equal(body.model, MODEL);
    assert.equal(body.store, false);
    assert.equal(body.stream, false);
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    step++;
    if (step === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: [{ type: 'video_metadata_call', call_id: 'm1' }] })
      };
    }
    if (step === 2) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          output: [{
            type: 'video_read_call',
            call_id: 'r1',
            start_seconds: 0,
            end_seconds: 6,
            modalities: ['frames', 'audio'],
            frames: { fps: 1 }
          }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ output_text: 'Saw 6 frames and heard 16k WAV.' })
    };
  };

  let capturedTimes = null;
  let audioSpan = null;
  const res = await runVideoReadLoop({
    base: 'https://example.invalid/v1',
    apiKey: 'test-key',
    playheadSec: 6,
    consent: { frames: true, audio: true },
    fetchImpl: mockFetch,
    adapters: {
      getMetadata: async () => ({ duration_seconds: 30, width: 640, height: 360, source_fps: 25, has_audio: true }),
      captureFrames: async (times) => {
        capturedTimes = times;
        return times.map((t) => ({ timestamp_seconds: t, image_url: 'data:image/jpeg;base64,AA==' }));
      },
      extractAudioWav: async (s, e) => {
        audioSpan = [s, e];
        return 'data:audio/wav;base64,AA==';
      }
    }
  });

  assert.equal(res.rounds, 3);
  assert.equal(res.reply, 'Saw 6 frames and heard 16k WAV.');
  assert.deepEqual(capturedTimes, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(audioSpan, [0, 6]);
  assert.equal(seenBodies[2].input.length, 5);
});

await test('empty consent rejects before issuing any HTTP request', async () => {
  let fetched = false;
  await assert.rejects(
    () => runVideoReadLoop({
      base: 'https://example.invalid/v1',
      apiKey: 'test-key',
      playheadSec: 6,
      consent: { frames: false, audio: false },
      fetchImpl: async () => { fetched = true; throw new Error('should not fetch'); },
      adapters: { getMetadata: async () => ({}) }
    }),
    (e) => e.code === 'CONSENT_REQUIRED'
  );
  assert.equal(fetched, false);
});

await test('frames-only consent reports has_audio: false and rejects unauthorized audio call', async () => {
  let step = 0;
  let metaReported = null;
  const mockFetch = async (_u, init) => {
    const body = JSON.parse(init.body);
    step++;
    if (step === 1) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ output: [{ type: 'video_metadata_call', call_id: 'm1' }] }) };
    }
    metaReported = body.input[body.input.length - 1].output;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        output: [{ type: 'video_read_call', call_id: 'r1', start_seconds: 0, end_seconds: 6, modalities: ['audio'] }]
      })
    };
  };

  await assert.rejects(
    () => runVideoReadLoop({
      base: 'https://example.invalid/v1',
      apiKey: 'test-key',
      playheadSec: 6,
      consent: { frames: true, audio: false },
      fetchImpl: mockFetch,
      adapters: { getMetadata: async () => ({ duration_seconds: 10, width: 640, height: 360, has_audio: true }) }
    }),
    (e) => e.code === 'CONSENT_REQUIRED'
  );
  assert.equal(metaReported.has_audio, false);
});

await test('UTF-8 byte ceiling counts multi-byte characters accurately', async () => {
  const cjk = '测'.repeat(40); // 40 UTF-16 chars = 120 UTF-8 bytes
  assert.equal(utf8ByteLength(cjk), 120);
  await assert.rejects(
    () => runVideoReadLoop({
      base: 'https://example.invalid/v1',
      apiKey: 'test-key',
      playheadSec: 6,
      promptText: cjk,
      maxRequestBytes: 250,
      consent: { frames: true, audio: false },
      fetchImpl: async () => { throw new Error('should not fetch'); },
      adapters: { getMetadata: async () => ({}) }
    }),
    (e) => e.code === 'REQUEST_TOO_LARGE'
  );
});

await test('timelineVersion change aborts in-flight observation with STALE_TIMELINE', async () => {
  let ver = 1;
  await assert.rejects(
    () => runVideoReadLoop({
      base: 'https://example.invalid/v1',
      apiKey: 'test-key',
      playheadSec: 10,
      consent: { frames: true, audio: false },
      timelineVersion: 1,
      getTimelineVersion: () => ver,
      fetchImpl: async () => {
        ver = 2;
        return { ok: true, status: 200, text: async () => JSON.stringify({ output_text: 'late' }) };
      },
      adapters: { getMetadata: async () => ({}) }
    }),
    (e) => e.code === 'STALE_TIMELINE'
  );
});

await test('generic public hygiene: no live API keys or local filesystem paths in repo files', () => {
  const genericForbidden = [
    /sk-[a-zA-Z0-9]{20,}/,
    /AIza[0-9A-Za-z_-]{35}/,
    /[A-Z]:\\[^\s'"]+/,
    /\/Users\/[^\s'"]+/
  ];
  const files = [
    'README.md',
    'README.zh-CN.md',
    'package.json',
    'docs/PROTOCOL-6.3-ASTRA.md',
    'docs/ARCHITECTURE.md',
    'examples/01-video-read-loop.mjs',
    'examples/02-window-and-wav-snippet.mjs',
    'test/verify-examples.mjs'
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    for (const re of genericForbidden) {
      assert.equal(re.test(content), false, `Generic hygiene pattern ${re} matched in ${rel}`);
    }
  }
  assert.equal(buildEndpoint('https://a.example/v1/'), 'https://a.example/v1/responses');
});

console.log(`\nAll ${passed} checks passed (mocked HTTP).`);
