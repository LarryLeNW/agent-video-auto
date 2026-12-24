# Video AI Agent

Electron + TypeScript desktop tool: AI script writing (from an idea or by cloning a YouTube video), characters,
script / prompt / style / mood libraries, image and video generation queue (Google Flow), video upscale.

Quy trình: **Tạo kịch bản** (Gemini viết dàn ý → viết cảnh từng phần, song song) → kịch bản vào **Thư viện kịch bản**
→ **Chuyển Flow** → tạo ảnh / video (thường, hoặc nối tiếp) → upscale.

## Chạy

```bash
npm install
npm run dev        # dev, có HMR
npm run check      # typecheck + test
npm run dist       # build file cài dist/Video-AI-Agent-Setup-<version>.exe
```

Hướng dẫn đầy đủ (build exe, đổi version, dữ liệu sau khi cài, công cụ upscale, checklist phát hành, lỗi thường gặp): [BUILD.md](BUILD.md).

Không cần build native module: database là `node:sqlite` có sẵn trong Electron (Node 24).
Dữ liệu ở `%APPDATA%\Video AI Agent\video-ai.db`. Đặt `VIDEO_AI_USER_DATA=<thư mục>` để dùng profile riêng (test, workspace thứ hai).

Upscale cần `ffmpeg`/`ffprobe` và `realesrgan-ncnn-vulkan` (đường dẫn chỉnh ở tab Cài đặt; nút "Kiểm tra ffmpeg / GPU" để thử).

## Dịch vụ AI

- **Viết chữ** (kịch bản, clone YouTube, tạo nhân vật): Gemini API, chỉ model chữ. Thêm API key ở tab Tài khoản,
  provider "Gemini API (viết kịch bản)"; model chỉnh ở tab Cài đặt (mặc định `gemini-flash-latest`).
- **Ảnh và video**: Google Flow, điều khiển qua cửa sổ trình duyệt trong app, người dùng tự đăng nhập. Adapter đang
  làm; `flow-image` / `flow-video` hiện là stub. Không giải captcha, không lưu mật khẩu Google.
- `mock-image` / `mock-video`: offline, để thử quy trình mà không tốn credit.

## Mẫu prompt

Mẫu trong Thư viện prompt có loại (bước dùng): chia phần, viết cảnh, clone YouTube, tạo nhân vật. Biến `{{IDEA}}`,
`{{STYLE}}`, `{{CHARACTERS}}`, `{{PART}}`... (danh sách đầy đủ: `TEMPLATE_VARS` trong `src/shared/types.ts`, hoặc mở
"Biến dùng trong mẫu prompt" trong app). Mẫu không có biến nào (nhập từ tool khác) được nối thêm khối INPUT chứa các giá trị.

Nút "Nhập file..." ở các thư viện đọc mảng JSON `{ Name, Content | Prompt, Group | Type }` (đọc được `style.json`,
`mood.json`, `prompts.json`, `scripts.json` của Veo3 PVL) hoặc file .txt.

## Cấu trúc

```
src/shared/       types + hợp đồng IPC (ipc.ts) dùng chung main ↔ renderer
src/main/
  services/container.ts   nối mọi thứ; không import Electron → chạy được trong test
  jobs/engine.ts          hàng đợi bền: luồng, delay, giới hạn theo loại, retry/backoff, huỷ, chạy tiếp sau restart
  jobs/tasks/             generate (submit → poll → download), upscale, text (Gemini → kiểm tra định dạng → lưu file)
  services/scripts.ts     viết kịch bản: job dàn ý → một job mỗi phần → ghép thành kịch bản trong thư viện
  services/flow.ts        bảng Flow: tạo ảnh/video, chạy nối tiếp (chuỗi lưu trong target của job), giọng nhân vật
  llm/gemini.ts           Gemini generateContent (link YouTube cho clone), danh sách model
  scripts/                điền biến vào mẫu prompt, tách dàn ý, kiểm tra định dạng trả lời
  library/                dữ liệu mặc định (seed một lần), nhập file
  providers/              mỗi dịch vụ AI một file, đăng ký trong registry.ts
  accounts/pool.ts        xoay vòng API key: ít bận nhất, LRU, cooldown khi 429, "dead" khi 401/403
  media/                  ffmpeg, ffprobe, Real-ESRGAN, quét thư mục video
  flow/script-parser.ts   JSON kịch bản → các dòng Flow (@HANDLE → ảnh nhân vật làm reference)
  db/                     migration + repository
  electron/               IPC handlers, protocol media://, mã hoá key bằng DPAPI
src/preload/      expose window.bridge (whitelist kênh)
src/renderer/     React UI, mỗi tab một file trong pages/
```

## Thêm một dịch vụ tạo ảnh / video

1. Tạo `src/main/providers/<ten>.ts` implement `GenerationProvider` (`types.ts`):
   API đồng bộ trả `{ type: 'done', assets }` từ `submit`; API dài trả `{ type: 'pending', remoteId }` và implement `poll`.
2. Lỗi HTTP ném qua `httpError(status, body, retryAfter)` để engine biết retry hay không, và pool biết cho tài khoản nghỉ hay loại.
3. Đăng ký trong `createDefaultRegistry()` (thay cho stub `notImplemented` tương ứng).

Provider có sẵn: `mock-image` / `mock-video` (offline, để test; prompt chứa `[fail]` hoặc `[reject]` để giả lập lỗi).
`flow-image` / `flow-video` là stub cho đến khi có adapter Google Flow.

Test: chạy `npm run check` từ đường dẫn có ổ đĩa viết hoa (`C:\...`). Mở terminal ở `c:\...` (chữ thường, hay gặp trong
VS Code) thì vitest nạp module hai lần và báo "failed to find the current suite".

## Thêm kênh IPC

Khai báo trong `ApiHandlers` và `channelMap` ở `src/shared/ipc.ts`; `src/main/electron/ipc.ts` sẽ báo lỗi compile cho đến khi có handler.
