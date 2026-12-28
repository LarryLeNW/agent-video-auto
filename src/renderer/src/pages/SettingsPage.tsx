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

  const textProviders = providers.filter((p) => p.media === 'text');
  const current = textProviders.find((p) => p.id === draft.textProvider) ?? textProviders[0];

  const text = (key: keyof Settings, placeholder?: string) => (
    <input
      value={String(draft[key])}
      placeholder={placeholder}
      onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
    />
  );
  const number = (key: keyof Settings) => (
    <input type="number" min={0} value={Number(draft[key])} onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })} />
  );

  return (
    <div className="page scroll">
      <section className="panel narrow">
        <h2>Cài đặt</h2>
        <Field label="Thư mục lưu kết quả">
          <div className="row">
            {text('outputDir')}
            <button
              onClick={() =>
                act(async () => {
                  const dir = await invoke('dialog:pickFolder');
                  if (dir) setDraft({ ...draft, outputDir: dir });
                })
              }
            >
              Chọn...
            </button>
          </div>
        </Field>
        <Field label="Chế độ trang trình duyệt (Flow / ChatGPT / Gemini)">
          <select
            value={draft.browserPageMode}
            onChange={(e) => setDraft({ ...draft, browserPageMode: e.target.value as Settings['browserPageMode'] })}
          >
            <option value="debug">Debug — hiện cửa sổ để theo dõi</option>
            <option value="production">Production — chạy ẩn nền</option>
          </select>
        </Field>
        <Field label="AI tạo nhân vật từ văn bản">
          <div className="row">
            <select
              value={current?.id ?? ''}
              onChange={(e) => {
                setModels([]);
                setDraft({ ...draft, textProvider: e.target.value, textModel: '' });
              }}
            >
              {textProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <input
              list="text-models"
              value={draft.textModel}
              placeholder={current?.defaultModel ?? 'model mặc định'}
              onChange={(e) => setDraft({ ...draft, textModel: e.target.value })}
            />
            <datalist id="text-models">
              {(models.length ? models : (current?.models ?? [])).map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <button
              onClick={() =>
                act(async () => {
                  const list = await invoke('llm:models', current?.id ?? draft.textProvider);
                  setModels(list);
                  return list;
                }, (list) => `Có ${list.length} model, chọn trong ô`)
              }
            >
              Lấy danh sách
            </button>
          </div>
          <p className="hint">
            Để trống ô model = dùng mặc định của provider. Cần API key tương ứng ở tab Tài khoản.
          </p>
        </Field>
        <Field label="Số job chạy đồng thời (mọi loại)">{number('concurrency')}</Field>
        <Field label="Khoảng cách giữa hai lần bắt đầu job (ms)">{number('startDelayMs')}</Field>
        <Field label="Số job upscale chạy đồng thời">{number('upscaleConcurrency')}</Field>
        <Field label="ffmpeg">{text('ffmpegPath', 'ffmpeg (trong PATH) hoặc C:\\tools\\ffmpeg\\bin\\ffmpeg.exe')}</Field>
        <Field label="ffprobe (để trống = cạnh ffmpeg)">{text('ffprobePath')}</Field>
        <Field label="realesrgan-ncnn-vulkan">{text('realesrganPath', 'C:\\tools\\realesrgan\\realesrgan-ncnn-vulkan.exe')}</Field>
        <div className="row">
          <button className="primary" onClick={() => act(() => invoke('settings:update', draft), 'Đã lưu cài đặt')}>
            Lưu
          </button>
          <button onClick={() => setDraft(saved)}>Hoàn tác</button>
        </div>
      </section>
    </div>
  );
}
