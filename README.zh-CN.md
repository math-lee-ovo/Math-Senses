# Math · Senses

[English](./README.md)

用于接入 GPT-6.3 Astra 的独立视频视听参考示例，非 OpenAI 官方项目。

> **定位说明**：本仓库提供 `video_read` 的协议规范与最小参考实现，聚焦核心闭环与适配器接线示例；具体媒体采集与业务侧集成请按自身技术栈接入。本仓提供 GPT-6.3 Astra 的一起看视频接入说明与示例代码，不包含完整应用。

> **密钥安全提示**：抽帧与音频切片可以在浏览器完成，但长期 API Key 必须留在服务端或后端代理，切勿下发到浏览器端。

---

## 目录结构

```text
Math-Senses/
├─ README.md                                  # 英文说明
├─ README.zh-CN.md                            # 中文说明（本页）
├─ docs/
│  ├─ PROTOCOL-6.3-ASTRA.md                   # 官方协议口径与兼容中转实测记录
│  └─ ARCHITECTURE.md                         # 整体方案思路与五条工程护栏
├─ examples/
│  ├─ 01-video-read-loop.mjs                  # 无状态 video_read 闭环示例（适配器注入）
│  └─ 02-window-and-wav-snippet.mjs           # 6 秒已播放夹窗、帧时刻表、16 kHz WAV 编码
├─ test/
│  └─ verify-examples.mjs                     # 零依赖本地 mock 自检
└─ package.json
```

## 核心流程

1. **只发本地引用，不上传整段视频**：首轮发送 `input_video_reference`、锁定的播放头 `playheadSec` 以及显式授权模态（`frames` / `audio`）。
2. **无状态客户端工具闭环**：请求携带 `store: false`，首轮起按官方无状态续轮要求附带 `include: ["reasoning.encrypted_content"]`，由客户端自行累积 `input + output + tool_output`，走完 `video_metadata_call` → `video_read_call` → `message`。
3. **客户端边界控制**：只夹取 `[max(0, lockedPlayhead - 6), lockedPlayhead)` 已播放区间防剧透，按 `consent` 拦截未授权模态，用 `timelineVersion` 作废拖动进度后的在途结果，并按真实 UTF-8 字节守住 8 MiB 请求上限。

协议细节与中转实测差异见 [`docs/PROTOCOL-6.3-ASTRA.md`](./docs/PROTOCOL-6.3-ASTRA.md) 与 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

## 最小接线示意（适配器模式）

```js
import { runVideoReadLoop } from './examples/01-video-read-loop.mjs';

const result = await runVideoReadLoop({
  base: 'https://your-backend-proxy.example/v1',
  apiKey: process.env.OPENAI_API_KEY, // 仅留在服务端，切勿下发给浏览器
  videoId: 'demo_clip',
  videoTitle: '示例视频',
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

## 运行自检（本地 Mock）

```bash
node test/verify-examples.mjs
```

> 说明：`test/verify-examples.mjs` 使用本地 mock HTTP 响应验证闭环逻辑、护栏与 WAV 编码，不代表 OpenAI 直连端到端验收。

## 范围说明

- 目标线路：`gpt-6.3-astra`（Responses API `video_read` 客户端工具）。
- 仓库聚焦协议闭环、滑窗算法与 WAV 头编码；浏览器 DOM 抽帧状态机、长视频音频缓冲、演示页面与后端代理按宿主环境自行接入。
- 异常采用快速失败模式，直接抛出带 `code` 的 `Error`（`CONSENT_REQUIRED`、`STALE_TIMELINE`、`HTTP_*`、`REQUEST_TOO_LARGE` 等）。

## 声明

本仓库是 `math-lee-ovo` 发布的公开技术参考。

此仓库可作参考，具体请按落地设计来。每个人的情况不同：有人做前端，有人写 HTML，有人直接接 API，有人做软件。

但作者的初衷，是让它真正做到，陪你走过年轮岁月。

> 彩蛋：此方案 Gemini 4 系列可复用，但模型结构不同，不可全部照搬。
