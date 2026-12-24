# Hướng dẫn chạy và build

Tất cả lệnh chạy trong thư mục gốc của project, bằng PowerShell, CMD hoặc Git Bash.

## 1. Yêu cầu

| | Phiên bản | Ghi chú |
|---|---|---|
| Windows | 10 / 11, 64-bit | |
| Node.js | 22 trở lên | Kiểm tra: `node -v` |
| npm | 10 trở lên | Đi kèm Node |
| Internet | lần build đầu | electron-builder tải Electron, 7-Zip, NSIS rồi cache lại |

Không cần Visual Studio hay Python: project không có native module (database dùng `node:sqlite` có sẵn trong Electron).

## 2. Cài dependency

```bash
npm install
```

Chạy lại mỗi khi `package.json` thay đổi (ví dụ sau khi `git pull`).

## 3. Chạy khi phát triển

```bash
npm run dev
```

Mở cửa sổ app, tự reload khi sửa code trong `src/renderer`, tự khởi động lại khi sửa `src/main` hoặc `src/preload`.

Thử nhanh không cần tài khoản: chọn provider **Mock ảnh** / **Mock video** (offline). Viết kịch bản cần API key Gemini (tab Tài khoản). Prompt chứa `[fail]` giả lập lỗi server (để xem retry), `[reject]` giả lập bị chặn nội dung.

## 4. Kiểm tra code

```bash
npm run check      # typecheck + unit test
```

Hoặc riêng từng bước: `npm run typecheck`, `npm test`.

## 5. Build file cài `.exe`

```bash
npm run dist
```

Lệnh này lần lượt: typecheck, chạy test, bundle code vào `out/`, đóng gói bằng electron-builder.
Dừng ngay nếu typecheck hoặc test lỗi, nên không bao giờ đóng gói được bản đang hỏng.

Kết quả trong `dist/`:

| File | Dùng để |
|---|---|
| `Video-AI-Agent-Setup-<version>.exe` | **File cài, gửi cho người dùng** (~116 MB) |
| `win-unpacked/Video AI Agent.exe` | Bản chạy thẳng, không cần cài: dùng để test |
| `*.blockmap`, `builder-debug.yml` | File phụ của electron-builder, không cần gửi |

Lần đầu mất vài phút vì phải tải công cụ; các lần sau khoảng 30 giây.

### Các lệnh build khác

| Lệnh | Khi nào dùng |
|---|---|
| `npm run dist:dir` | Chỉ tạo `dist/win-unpacked/` (bỏ qua bước tạo installer và check): nhanh hơn, để thử bản đóng gói |
| `npm run build` rồi `npm start` | Chạy bản build từ `out/` mà không đóng gói |

## 6. Đổi phiên bản

Sửa `"version"` trong `package.json`, hoặc:

```bash
npm version patch    # 0.1.0 -> 0.1.1   (minor: 0.2.0, major: 1.0.0)
```

Tên file cài đổi theo: `Video-AI-Agent-Setup-0.1.1.exe`. Cài bản mới đè lên bản cũ, dữ liệu giữ nguyên.

## 7. Sau khi cài: dữ liệu nằm ở đâu

| | Đường dẫn |
|---|---|
| App | `%LOCALAPPDATA%\Programs\Video AI Agent\` (mặc định, người cài có thể đổi) |
| Database, cài đặt, API key | `%APPDATA%\Video AI Agent\video-ai.db` |
| Ảnh / video tạo ra | `Documents\VideoAI\` (đổi ở tab Cài đặt) |

- Installer cài cho user hiện tại, không cần quyền Admin.
- Gỡ app **không** xoá dữ liệu trong `%APPDATA%`.
- API key được mã hoá bằng tài khoản Windows (DPAPI): copy database sang máy hoặc user khác thì phải nhập lại key.
- Chạy với bộ dữ liệu riêng (test, workspace thứ hai): đặt biến môi trường `VIDEO_AI_USER_DATA=<thư mục>` trước khi mở app.

## 8. Công cụ ngoài cho Upscale

Installer **không** kèm ffmpeg và Real-ESRGAN. Trên máy cần upscale:

1. Tải [ffmpeg cho Windows](https://www.gyan.dev/ffmpeg/builds/) (bản "release full"), giải nén.
2. Tải [Real-ESRGAN ncnn-vulkan](https://github.com/xinntao/Real-ESRGAN/releases) (file `realesrgan-ncnn-vulkan-*-windows.zip`), giải nén, giữ nguyên thư mục `models/` cạnh file exe.
3. Trong app, tab **Cài đặt**: điền đường dẫn `ffmpeg.exe` và `realesrgan-ncnn-vulkan.exe` (hoặc để `ffmpeg` nếu đã có trong PATH).
4. Tab **Upscale video** → **Kiểm tra ffmpeg / GPU** để xác nhận và xem encoder GPU nào dùng được.

## 9. Trước khi phát hành cho người dùng

- [ ] **Icon**: đặt `build/icon.ico` (tối thiểu 256×256). Chưa có thì app dùng icon mặc định của Electron.
- [ ] **appId**: đổi `build.appId` trong `package.json` (đang là `com.video-ai-agent.app`) sang domain của bạn, và **không đổi nữa** sau lần phát hành đầu.
- [ ] **author**: thêm `"author"` vào `package.json` (hiện trong mục Publisher của installer).
- [ ] **Ký số (code signing)**: chưa ký thì Windows SmartScreen hiện "Windows protected your PC" và người dùng phải bấm *More info → Run anyway*. Có chứng chỉ thì cấu hình `win.signtoolOptions` của electron-builder.
- [ ] **Bảo vệ code**: code JavaScript nằm trong `resources\app.asar`, ai cũng giải nén và đọc được. Phần nhạy cảm (kiểm tra license...) nên đặt ở server.

## 10. Lỗi thường gặp

| Hiện tượng | Cách xử lý |
|---|---|
| `npm run dist` dừng ở bước typecheck hoặc test | Sửa lỗi được in ra, hoặc dùng `npm run dist:dir` nếu chỉ cần thử nhanh |
| `EBUSY` / `EPERM` khi build lại | Đang mở `dist\win-unpacked\Video AI Agent.exe`: tắt app rồi build lại |
| Tải Electron / NSIS lỗi hoặc rất chậm | Chạy lại lệnh; mạng chặn GitHub thì đặt biến `ELECTRON_MIRROR` sang mirror khác |
| `Port 5173 is in use` khi `npm run dev` | Không sao, Vite tự chọn cổng khác |
| `npm install` báo vulnerabilities (minimatch) | Nằm trong electron-builder, chỉ dùng lúc build, không có trong app. **Không** chạy `npm audit fix --force` (lệnh này hạ cấp electron-builder) |
| App mở hai lần không lên cửa sổ thứ hai | Cố ý: chỉ cho chạy một instance để hai hàng đợi không cùng ghi một database |
