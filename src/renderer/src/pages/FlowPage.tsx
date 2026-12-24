import { useEffect } from 'react';
import type { AspectRatio, FlowItemPatch, Settings } from '../../../shared/types';
import { invoke, useAction, useData, useJobs, usePersistentState } from '../api';
import {
  DEFAULT_UPSCALE,
  EditableText,
  Field,
  JobBadge,
  ModelInput,
  NumberInput,
  ProviderSelect,
  Thumb,
  isActive,
  pickProvider,
  useSelection,
} from '../components';

/** "@a, b  @C" -> ["@A", "@B", "@C"] */
const parseHandles = (text: string) =>
  [...new Set(text.split(/[\s,;]+/).filter(Boolean).map((h) => `@${h.replace(/^@+/, '').toUpperCase()}`))];

const fileName = (p: string | null) => (p ? p.split(/[\\/]/).pop() : '');

export function FlowPage({ project, onProjectChange }: { project: string; onProjectChange(p: string): void }) {
  const { data: projects = [] } = useData(() => invoke('flow:projects'), [], ['flow']);
  const { data: items = [] } = useData(
    () => (project ? invoke('flow:list', project) : Promise.resolve([])),
    [project],
    ['flow'],
  );
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
  const { data: settings } = useData(() => invoke('settings:get'), [], ['settings']);
  const jobs = useJobs();
  const act = useAction();
  const sel = useSelection(items.map((i) => i.id));

  const [opts, setOpts] = usePersistentState('flow.options', {
    aspectRatio: '16:9' as AspectRatio,
    imageProvider: 'flow-image',
    imageModel: '',
    videoProvider: 'flow-video',
    videoModel: '',
    videoQuality: '',
    imageToVideo: false,
    upscale: false,
    sequentialImages: false,
    sequentialVideos: false,
    withVoices: true,
  });
  const [upscaleOpts] = usePersistentState('upscale.options', DEFAULT_UPSCALE);
  const set = (patch: Partial<typeof opts>) => setOpts({ ...opts, ...patch });
  const updateSettings = (patch: Partial<Settings>) => act(() => invoke('settings:update', patch));

  useEffect(() => {
    if (projects.length && !projects.includes(project)) onProjectChange(projects[0]);
  }, [projects, project, onProjectChange]);

  const imageProviderId = pickProvider(providers, 'image', opts.imageProvider);
  const videoProviderId = pickProvider(providers, 'video', opts.videoProvider);
  const imageProvider = providers.find((p) => p.id === imageProviderId);
  const videoProvider = providers.find((p) => p.id === videoProviderId);
  // No selection = act on every row of the project.
  const targets = sel.selected.length ? sel.selected : items.map((i) => i.id);
  const sequentialNote = (n: number, on: boolean) => (on && targets.length > 1 ? ` (chạy lần lượt ${targets.length} dòng)` : ` ${n} job`);

  const generateImages = () =>
    act(
      () =>
        invoke('flow:generateImages', targets, {
          providerId: imageProviderId,
          aspectRatio: opts.aspectRatio,
          model: opts.imageModel || undefined,
          sequential: opts.sequentialImages,
        }),
      (jobs) => `Đã xếp tạo ảnh:${sequentialNote(jobs.length, opts.sequentialImages)}`,
    );

  const generateVideos = () =>
    act(
      () =>
        invoke('flow:generateVideos', targets, {
          providerId: videoProviderId,
          aspectRatio: opts.aspectRatio,
          model: opts.videoModel || undefined,
          quality: opts.videoQuality || undefined,
          imageToVideo: opts.imageToVideo,
          upscale: opts.upscale ? upscaleOpts : null,
          sequential: opts.sequentialVideos,
          withVoices: opts.withVoices,
        }),
      (jobs) => `Đã xếp tạo video:${sequentialNote(jobs.length, opts.sequentialVideos)}`,
    );

  const update = (id: number, patch: FlowItemPatch) => act(() => invoke('flow:update', id, patch));
  const done = (pick: (i: (typeof items)[number]) => string | null) => items.filter((i) => pick(i)).length;

  const stop = () => {
    const ids = items
      .filter((i) => targets.includes(i.id))
      .flatMap((i) => [i.imageJobId, i.videoJobId, i.upscaleJobId])
      .filter((id): id is number => id !== null && isActive(jobs.get(id)));
    return act(() => invoke('jobs:cancel', ids), `Đã dừng ${ids.length} job`);
  };

  const jobOf = (id: number | null) => (id === null ? undefined : jobs.get(id));

  return (
    <div className="page sidebar-layout">
      <aside className="panel sidebar">
        <div className="button-grid">
          <button className="success" disabled={!targets.length} onClick={generateImages}>
            Tạo ảnh ({targets.length})
          </button>
          <button className="primary" disabled={!targets.length} onClick={generateVideos}>
            Tạo video ({targets.length})
          </button>
          <button className="warn" disabled={!targets.length} onClick={stop}>
            Dừng
          </button>
          <button
            className="danger"
            disabled={!sel.selected.length}
            onClick={() => act(() => invoke('flow:remove', sel.selected))}
          >
            Xoá ({sel.selected.length})
          </button>
        </div>

        <h3>Dự án</h3>
        <select value={project} onChange={(e) => onProjectChange(e.target.value)}>
          {projects.length === 0 && <option value="">(chưa có — chuyển từ Thư viện kịch bản)</option>}
          {projects.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        {items.length > 0 && (
          <div className="stats">
            <span>Ảnh: {done((i) => i.imagePath)}/{items.length}</span>
            <span>Video: {done((i) => i.videoPath)}/{items.length}</span>
            <span>Upscale: {done((i) => i.upscaledPath)}/{items.length}</span>
          </div>
        )}

        <h3>Cài đặt chung</h3>
        <Field label="Tỉ lệ">
          <select value={opts.aspectRatio} onChange={(e) => set({ aspectRatio: e.target.value as AspectRatio })}>
            <option value="16:9">Ngang (16:9)</option>
            <option value="9:16">Dọc (9:16)</option>
            <option value="1:1">Vuông (1:1)</option>
          </select>
        </Field>
        {settings && (
          <>
            <Field label="Số luồng chạy đồng thời">
              <NumberInput value={settings.concurrency} min={1} max={50} onCommit={(concurrency) => updateSettings({ concurrency })} />
            </Field>
            <Field label="Delay giữa các luồng (giây)">
              <NumberInput
                value={settings.startDelayMs / 1000}
                min={0}
                step={0.5}
                onCommit={(s) => updateSettings({ startDelayMs: Math.round(s * 1000) })}
              />
            </Field>
          </>
        )}

        <h3>Ảnh</h3>
        <Field label="Provider ảnh">
          <ProviderSelect providers={providers} media="image" value={imageProviderId} onChange={(imageProvider) => set({ imageProvider })} />
        </Field>
        <Field label="Model ảnh">
          <ModelInput provider={imageProvider} value={opts.imageModel} onChange={(imageModel) => set({ imageModel })} />
        </Field>
        <label className="inline">
          <input type="checkbox" checked={opts.sequentialImages} onChange={(e) => set({ sequentialImages: e.target.checked })} />
          Tạo ảnh nối tiếp (lần lượt, ảnh dòng trước làm tham chiếu)
        </label>

        <h3>Video</h3>
        <Field label="Provider video">
          <ProviderSelect providers={providers} media="video" value={videoProviderId} onChange={(videoProvider) => set({ videoProvider, videoQuality: '' })} />
        </Field>
        <Field label="Model video">
          <ModelInput provider={videoProvider} value={opts.videoModel} onChange={(videoModel) => set({ videoModel })} />
        </Field>
        {!!videoProvider?.qualities?.length && (
          <Field label="Chất lượng">
            <select value={opts.videoQuality} onChange={(e) => set({ videoQuality: e.target.value })}>
              <option value="">Mặc định</option>
              {videoProvider.qualities.map((q) => (
                <option key={q}>{q}</option>
              ))}
            </select>
          </Field>
        )}
        <label className="inline">
          <input type="checkbox" checked={opts.imageToVideo} onChange={(e) => set({ imageToVideo: e.target.checked })} />
          Image to Video (dùng ảnh của dòng làm frame đầu)
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.sequentialVideos} onChange={(e) => set({ sequentialVideos: e.target.checked })} />
          Tạo video nối tiếp (khung cuối video trước làm khung đầu video sau, cần ffmpeg)
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.withVoices} onChange={(e) => set({ withVoices: e.target.checked })} />
          Thêm giọng nhân vật vào prompt video
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.upscale} onChange={(e) => set({ upscale: e.target.checked })} />
          Upscale video sau khi tạo ({upscaleOpts.targetHeight}p, chỉnh ở tab Upscale)
        </label>
      </aside>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>STT</th>
              <th>Ảnh</th>
              <th>Prompt ảnh</th>
              <th>Prompt video</th>
              <th>Giây</th>
              <th>Nhân vật</th>
              <th>Trạng thái ảnh</th>
              <th>Video</th>
              <th>Upscale</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.id} className={sel.has(it.id) ? 'selected' : ''} onClick={() => sel.toggle(it.id)}>
                <td className="check">
                  <input type="checkbox" checked={sel.has(it.id)} readOnly />
                </td>
                <td>{it.idx}</td>
                <td>
                  <Thumb path={it.imagePath} />
                </td>
                <td>
                  <EditableText value={it.imagePrompt} onCommit={(imagePrompt) => void update(it.id, { imagePrompt })} />
                </td>
                <td>
                  <EditableText value={it.videoPrompt} onCommit={(videoPrompt) => void update(it.id, { videoPrompt })} />
                </td>
                <td onClick={(e) => e.stopPropagation()} style={{ width: 64 }}>
                  <NumberInput value={it.durationSec} min={1} max={60} onCommit={(durationSec) => void update(it.id, { durationSec })} />
                </td>
                <td className="mono small">
                  <EditableText
                    value={it.characters.join(' ')}
                    onCommit={(text) => void update(it.id, { characters: parseHandles(text) })}
                  />
                </td>
                <td>
                  <JobBadge job={jobOf(it.imageJobId)} />
                </td>
                <td title={it.videoPath ?? ''}>
                  <JobBadge job={jobOf(it.videoJobId)} />
                  <div className="dim small">{fileName(it.videoPath)}</div>
                </td>
                <td title={it.upscaledPath ?? ''}>
                  {it.upscaleJobId !== null && <JobBadge job={jobOf(it.upscaleJobId)} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {items.length === 0 && (
          <p className="empty-note">
            Chưa có dòng nào. Viết kịch bản ở tab Tạo kịch bản, hoặc vào Thư viện kịch bản bấm "Chuyển Flow". Nháy đúp vào ô
            prompt hoặc nhân vật để sửa.
          </p>
        )}
      </div>
    </div>
  );
}
