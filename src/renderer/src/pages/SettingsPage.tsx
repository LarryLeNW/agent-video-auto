import { useEffect, useState } from 'react';
import type { Settings } from '../../../shared/types';
import { invoke, useAction, useData } from '../api';
import { Field } from '../components';

export function SettingsPage() {
  const { data: saved } = useData(() => invoke('settings:get'), [], ['settings']);
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
  const act = useAction();
  const [draft, setDraft] = useState<Settings>();
  const [models, setModels] = useState<string[]>([]);

  useEffect(() => setDraft(saved), [saved]);
  if (!draft) return null;

  const textProviders = providers.filter((provider) => provider.media === 'text');
  const current = textProviders.find((provider) => provider.id === draft.textProvider) ?? textProviders[0];
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(draft);

  const text = (key: keyof Settings, placeholder?: string) => (
    <input
      value={String(draft[key])}
      placeholder={placeholder}
      onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
    />
  );
  const number = (key: keyof Settings, min = 0) => (
    <input
      type="number"
      min={min}
      step={1}
      value={Number(draft[key])}
      onChange={(event) => setDraft({ ...draft, [key]: Math.max(min, Number(event.target.value) || min) })}
    />
  );
  const save = () =>
    act(async () => {
      const next = await invoke('settings:update', draft);
      setDraft(next);
      return next;
    }, 'Đã lưu cài đặt');

  return (
    <div className="page scroll settings-page">
      <header className="settings-heading">
        <div>
          <h2>Cài đặt</h2>
          <p>Thiết lập AI, tốc độ xử lý và công cụ dùng cho dự án.</p>
        </div>
        <span className={`settings-save-state ${dirty ? 'pending' : ''}`}>
          <i /> {dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ'}
        </span>
      </header>

      <div className="settings-grid">
        <section className="panel settings-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon">01</span>
            <div>
              <h3>AI tạo nhân vật</h3>
              <p>Chọn provider và model dùng khi tạo nhân vật từ văn bản.</p>
            </div>
          </div>
          <div className="settings-model-grid">
            <Field label="Provider">
              <select
                value={current?.id ?? ''}
                onChange={(event) => {
                  setModels([]);
                  setDraft({ ...draft, textProvider: event.target.value, textModel: '' });
                }}
              >
                {textProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>{provider.label}</option>
                ))}
              </select>
            </Field>
            <Field label="Model">
              <input
                list="text-models"
                value={draft.textModel}
                placeholder={current?.defaultModel ?? 'Model mặc định'}
                onChange={(event) => setDraft({ ...draft, textModel: event.target.value })}
              />
              <datalist id="text-models">
                {(models.length ? models : (current?.models ?? [])).map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </Field>
            <button
              className="settings-model-button"
              disabled={!current}
              onClick={() =>
                act(async () => {
                  const list = await invoke('llm:models', current?.id ?? draft.textProvider);
                  setModels(list);
                  return list;
                }, (list) => `Có ${list.length} model`)
              }
            >
              Tải model
            </button>
          </div>
          <p className="settings-hint">Để trống model để dùng mặc định. API key được quản lý trong mục Tài khoản.</p>
        </section>

        <section className="panel settings-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon">02</span>
            <div>
              <h3>Lưu trữ & trình duyệt</h3>
              <p>Chọn nơi lưu file và cách hiển thị cửa sổ tự động hoá.</p>
            </div>
          </div>
          <Field label="Thư mục lưu kết quả">
            <div className="settings-path-row">
              {text('outputDir', 'Chọn thư mục lưu video và ảnh')}
              <button
                onClick={() =>
                  act(async () => {
                    const dir = await invoke('dialog:pickFolder');
                    if (dir) setDraft((currentDraft) => currentDraft ? { ...currentDraft, outputDir: dir } : currentDraft);
                    return dir;
                  }, (dir) => dir ? 'Đã cập nhật thư mục' : 'Chưa chọn thư mục')
                }
              >
                Chọn thư mục
              </button>
            </div>
          </Field>
          <Field label="Cửa sổ trình duyệt">
            <select
              value={draft.browserPageMode}
              onChange={(event) => setDraft({ ...draft, browserPageMode: event.target.value as Settings['browserPageMode'] })}
            >
              <option value="debug">Hiện cửa sổ — dễ theo dõi</option>
              <option value="production">Chạy ẩn nền</option>
            </select>
          </Field>
        </section>

        <section className="panel settings-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon">03</span>
            <div>
              <h3>Hiệu năng</h3>
              <p>Điều chỉnh số job chạy song song và khoảng chờ giữa các job.</p>
            </div>
          </div>
          <div className="settings-number-grid">
            <Field label="Job chạy đồng thời">
              {number('concurrency', 1)}
            </Field>
            <Field label="Job upscale đồng thời">
              {number('upscaleConcurrency', 1)}
            </Field>
            <Field label="Độ trễ giữa các job">
              <div className="settings-unit-input">
                <input
                  type="number"
                  min={0}
                  step={0.1}
                  value={draft.startDelayMs / 1000}
                  onChange={(event) => setDraft({ ...draft, startDelayMs: Math.max(0, Math.round(Number(event.target.value || 0) * 1000)) })}
                />
                <span>giây</span>
              </div>
            </Field>
          </div>
        </section>

        <section className="panel settings-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon">04</span>
            <div>
              <h3>Công cụ media</h3>
              <p>Đường dẫn chương trình xử lý video. Có thể để trống nếu đã có trong PATH.</p>
            </div>
          </div>
          <Field label="FFmpeg">
            {text('ffmpegPath', 'ffmpeg hoặc C:\\tools\\ffmpeg\\bin\\ffmpeg.exe')}
          </Field>
          <Field label="FFprobe">
            {text('ffprobePath', 'Để trống để tự tìm cạnh FFmpeg')}
          </Field>
          <Field label="Real-ESRGAN">
            {text('realesrganPath', 'C:\\tools\\realesrgan\\realesrgan-ncnn-vulkan.exe')}
          </Field>
        </section>
      </div>

      <footer className="settings-actions">
        <div>
          <strong>{dirty ? 'Bạn có thay đổi chưa lưu' : 'Cài đặt đã được lưu'}</strong>
          <span>{dirty ? 'Lưu để áp dụng cho các job tiếp theo.' : 'Thay đổi sẽ được áp dụng cho các job mới.'}</span>
        </div>
        <div className="settings-action-buttons">
          <button disabled={!dirty} onClick={() => saved && setDraft(saved)}>Hoàn tác</button>
          <button className="primary" disabled={!dirty} onClick={() => void save()}>Lưu thay đổi</button>
        </div>
      </footer>
    </div>
  );
}
