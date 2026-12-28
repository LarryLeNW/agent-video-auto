import { useEffect, useMemo, useState } from 'react';
import type { ActionVideoRoute, AspectRatio, FlowItem, FlowItemPatch, Job, Settings } from '../../../shared/types';
import { invoke, mediaUrl, useAction, useData, useJobs, usePersistentState } from '../api';
import {
  DEFAULT_UPSCALE,
  EditableText,
  Field,
  JobBadge,
  ModelInput,
  NumberInput,
  Progress,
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

function statusMessageClass(job?: Job): string {
  if (!job) return 'dim';
  if (job.status === 'done') return 'green';
  if (job.status === 'failed') return 'red';
  if (job.status === 'running' || job.status === 'polling' || job.status === 'downloading') return 'orange';
  return 'dim';
}

export function FlowPage({ project, onProjectChange }: { project: string; onProjectChange(p: string): void }) {
  const { data: projects = [] } = useData(() => invoke('flow:projects'), [], ['flow']);
  const { data: scripts = [] } = useData(() => invoke('library:list', 'script'), [], ['library']);
  const { data: items = [] } = useData(
    () => (project ? invoke('flow:list', project) : Promise.resolve([])),
    [project],
    ['flow'],
  );
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
  const { data: settings } = useData(() => invoke('settings:get'), [], ['settings']);
  const jobs = useJobs();
  const act = useAction();

  const [query, setQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [projectNameDraft, setProjectNameDraft] = useState(project);
  const [pickScriptId, setPickScriptId] = useState<string>('');
  const [actionRoutes, setActionRoutes] = usePersistentState<Record<string, ActionVideoRoute>>('flow.actionRoutes', {});
  const [viewerImage, setViewerImage] = useState<{ title: string; path: string } | null>(null);
  const [viewerVideo, setViewerVideo] = useState<{ title: string; path: string } | null>(null);

  useEffect(() => setProjectNameDraft(project), [project]);
  useEffect(() => {
    if (!viewerImage && !viewerVideo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setViewerImage(null);
        setViewerVideo(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewerImage, viewerVideo]);

  const actionValues = useMemo(
    () => [...new Set(items.map((i) => i.action.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [items],
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (actionFilter === '__empty__' && it.action.trim() !== '') return false;
      if (actionFilter && actionFilter !== '__empty__' && it.action.trim().toLowerCase() !== actionFilter.toLowerCase()) {
        return false;
      }
      if (!q) return true;
      return `${it.idx} ${it.imagePrompt} ${it.videoPrompt} ${it.action} ${it.characters.join(' ')} ${it.videoPath ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [items, query, actionFilter]);

  const sel = useSelection(shown.map((i) => i.id));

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

  // No selection = act on every currently visible row.
  const targets = sel.selected.length ? sel.selected : shown.map((i) => i.id);
  const targetSet = new Set(targets);
  const actionTargets = shown.filter((item) => targetSet.has(item.id) && item.action.trim());
  const sequentialNote = (n: number, on: boolean) => (on && targets.length > 1 ? ` (chạy lần lượt ${targets.length} dòng)` : ` ${n} job`);

  const generateImages = (ids = targets) =>
    act(
      () =>
        invoke('flow:generateImages', ids, {
          providerId: imageProviderId,
          aspectRatio: opts.aspectRatio,
          model: opts.imageModel || undefined,
          sequential: opts.sequentialImages,
        }),
      (created) => `Đã xếp tạo ảnh:${sequentialNote(created.length, opts.sequentialImages)}`,
    );

  const generateVideos = (ids = targets) =>
    act(
      () =>
        invoke('flow:generateVideos', ids, {
          providerId: videoProviderId,
          aspectRatio: opts.aspectRatio,
          model: opts.videoModel || undefined,
          quality: opts.videoQuality || undefined,
          imageToVideo: opts.imageToVideo,
          upscale: opts.upscale ? upscaleOpts : null,
          sequential: opts.sequentialVideos,
          withVoices: opts.withVoices,
        }),
      (created) => `Đã xếp tạo video:${sequentialNote(created.length, opts.sequentialVideos)}`,
    );

  const runAction = () => {
    if (actionTargets.length === 0) return;
    const groups = new Map<string, { providerId: string; model?: string; quality?: string; ids: number[] }>();
    for (const item of actionTargets) {
      const route = actionRoutes[item.action.trim().toLowerCase()];
      const providerId = pickProvider(providers, 'video', route?.providerId ?? videoProviderId);
      const configured = !!route && route.providerId === providerId;
      const model = configured ? route.model || undefined : opts.videoModel || undefined;
      const quality = configured ? route.quality || undefined : opts.videoQuality || undefined;
      const key = JSON.stringify([providerId, model ?? '', quality ?? '']);
      const group = groups.get(key) ?? { providerId, model, quality, ids: [] };
      group.ids.push(item.id);
      groups.set(key, group);
    }
    return act(
      async () => {
        const created = await Promise.all(
          [...groups.values()].map((group) =>
            invoke('flow:generateVideos', group.ids, {
              providerId: group.providerId,
              aspectRatio: opts.aspectRatio,
              model: group.model,
              quality: group.quality,
              imageToVideo: opts.imageToVideo,
              upscale: opts.upscale ? upscaleOpts : null,
              sequential: opts.sequentialVideos,
              withVoices: opts.withVoices,
            }),
          ),
        );
        return created.flat();
      },
      (created) => `Đã xếp ${created.length} job theo Action (${groups.size} route)`,
    );
  };

  const updateActionRoute = (action: string, patch: Partial<ActionVideoRoute>) => {
    const key = action.trim().toLowerCase();
    const current = actionRoutes[key] ?? { providerId: videoProviderId, model: opts.videoModel, quality: opts.videoQuality };
    setActionRoutes({ ...actionRoutes, [key]: { ...current, ...patch } });
  };

  const selectActionProvider = (action: string, providerId: string) => {
    const key = action.trim().toLowerCase();
    if (providerId === '__global__') {
      const next = { ...actionRoutes };
      delete next[key];
      setActionRoutes(next);
      return;
    }
    const current = actionRoutes[key];
    setActionRoutes({
      ...actionRoutes,
      [key]: {
        providerId,
        model: current?.providerId === providerId ? current.model : '',
        quality: current?.providerId === providerId ? current.quality : '',
      },
    });
  };

  const importFromScript = () => {
    const id = Number(pickScriptId || scripts[0]?.id);
    if (!id) return;
    return act(async () => {
      const result = await invoke('flow:importScript', id);
      onProjectChange(result.project);
      setActionFilter('');
      setQuery('');
      return result;
    }, (r) => `Đã chuyển ${r.count} cảnh vào "${r.project}"`);
  };

  const renameProject = () => {
    const next = projectNameDraft.trim();
    if (!project || !next || next === project) return;
    return act(async () => {
      const result = await invoke('flow:renameProject', project, next);
      onProjectChange(result.project);
      return result;
    }, (r) => `Đã đổi tên dự án thành "${r.project}"`);
  };

  const loadMedia = () => {
    if (!project) return;
    return act(
      () => invoke('flow:loadMediaFromDir', project),
      (r) => (r ? `Đã gắn ${r.matchedImages} ảnh và ${r.matchedVideos} video` : 'Đã huỷ'),
    );
  };

  const update = (id: number, patch: FlowItemPatch) => act(() => invoke('flow:update', id, patch));
  const done = (pick: (i: FlowItem) => string | null) => items.filter((i) => pick(i)).length;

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
          <button className="success" disabled={!targets.length} onClick={() => void generateImages()}>
            Tạo ảnh ({targets.length})
          </button>
          <button className="primary" disabled={!targets.length} onClick={() => void generateVideos()}>
            Tạo video ({targets.length})
          </button>
          <button
            className="warn"
            disabled={!actionTargets.length}
            title="Chạy các cảnh có Action theo provider đã gán cho từng Action"
            onClick={() => void runAction()}
          >
            Action ({actionTargets.length})
          </button>
          <button className="danger" disabled={!targets.length} onClick={() => void stop()}>
            Dừng
          </button>
        </div>
        {sel.selected.length > 0 && (
          <button
            className="danger small"
            onClick={() => act(() => invoke('flow:remove', sel.selected))}
          >
            Xoá đã chọn ({sel.selected.length})
          </button>
        )}

        <h3>Dự án</h3>
        <select value={project} onChange={(e) => onProjectChange(e.target.value)}>
          {projects.length === 0 && <option value="">(chưa có — nhập từ kịch bản bên dưới)</option>}
          {projects.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        {project && (
          <Field label="Tên dự án lưu ảnh / video">
            <div className="row">
              <input
                value={projectNameDraft}
                onChange={(e) => setProjectNameDraft(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void renameProject()}
              />
              <button
                className="small"
                disabled={!projectNameDraft.trim() || projectNameDraft.trim() === project}
                onClick={() => void renameProject()}
              >
                Đổi
              </button>
            </div>
          </Field>
        )}
        {scripts.length > 0 && (
          <Field label="Chuyển nhanh từ kịch bản">
            <div className="row">
              <select
                value={pickScriptId || String(scripts[0]?.id ?? '')}
                onChange={(e) => setPickScriptId(e.target.value)}
              >
                {scripts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <button className="primary small" onClick={() => void importFromScript()}>
                Nạp
              </button>
            </div>
          </Field>
        )}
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
          Tạo ảnh nối tiếp (ảnh dòng trước làm tham chiếu)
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
        {actionValues.length > 0 && (
          <details className="help">
            <summary>Provider, model theo Action</summary>
            {actionValues.map((action) => {
              const key = action.trim().toLowerCase();
              const route = actionRoutes[key];
              const routeProviderId = pickProvider(providers, 'video', route?.providerId ?? videoProviderId);
              const routeIsGlobal = !route || route.providerId !== routeProviderId;
              const routeProvider = providers.find((p) => p.id === routeProviderId);
              return (
                <div className="field" key={key}>
                  <span>Action: {action}</span>
                  <select
                    value={routeIsGlobal ? '__global__' : routeProviderId}
                    onChange={(e) => selectActionProvider(action, e.target.value)}
                  >
                    <option value="__global__">Theo cài đặt video chung</option>
                    {providers.filter((p) => p.media === 'video').map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}{p.implemented ? '' : ' (chưa có adapter)'}
                      </option>
                    ))}
                  </select>
                  <ModelInput
                    provider={routeProvider}
                    value={routeIsGlobal ? opts.videoModel : route?.model ?? ''}
                    onChange={(model) => updateActionRoute(action, { model })}
                  />
                  {!!routeProvider?.qualities?.length && (
                    <select
                      value={routeIsGlobal ? opts.videoQuality : route?.quality ?? ''}
                      onChange={(e) => updateActionRoute(action, { quality: e.target.value })}
                    >
                      <option value="">Mặc định chất lượng</option>
                      {routeProvider.qualities.map((quality) => <option key={quality}>{quality}</option>)}
                    </select>
                  )}
                </div>
              );
            })}
            <p className="hint">Nút Action xếp job riêng theo provider và model của từng nhãn Action.</p>
          </details>
        )}
        <label className="inline">
          <input type="checkbox" checked={opts.imageToVideo} onChange={(e) => set({ imageToVideo: e.target.checked })} />
          Image to Video (dùng ảnh dòng làm frame đầu)
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.sequentialVideos} onChange={(e) => set({ sequentialVideos: e.target.checked })} />
          Tạo video nối tiếp (cần ffmpeg)
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.withVoices} onChange={(e) => set({ withVoices: e.target.checked })} />
          Thêm giọng nhân vật vào prompt video
        </label>
        <label className="inline">
          <input type="checkbox" checked={opts.upscale} onChange={(e) => set({ upscale: e.target.checked })} />
          Upscale video sau khi tạo ({upscaleOpts.targetHeight}p)
        </label>

        <button className="success" disabled={!items.length} onClick={() => void loadMedia()}>
          Load video + ảnh từ thư mục
        </button>
      </aside>

      <div className="column">
        <div className="toolbar">
          <input
            className="grow"
            placeholder="Tìm kiếm video, ảnh, prompt, nhân vật..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}>
            <option value="">Tất cả Action ({items.length})</option>
            {actionValues.map((a) => (
              <option key={a} value={a}>
                {a} ({items.filter((i) => i.action.trim() === a).length})
              </option>
            ))}
            {items.some((i) => !i.action.trim()) && (
              <option value="__empty__">(Chưa gắn Action)</option>
            )}
          </select>
          <span className="pill">
            {shown.length}/{items.length} cảnh
          </span>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="check">
                  <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
                </th>
                <th>STT</th>
                <th>Prompt ảnh</th>
                <th>Prompt video</th>
                <th>Giây</th>
                <th>Action</th>
                <th>Nhân vật</th>
                <th>Kết quả ảnh</th>
                <th>Trạng thái tạo video</th>
                <th>Kết quả video</th>
                <th>Upscale</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((it) => {
                const imgJob = jobOf(it.imageJobId);
                const vidJob = jobOf(it.videoJobId);
                const upJob = jobOf(it.upscaleJobId);
                return (
                  <tr key={it.id} className={sel.has(it.id) ? 'selected' : ''} onClick={() => sel.toggle(it.id)}>
                    <td className="check">
                      <input type="checkbox" checked={sel.has(it.id)} readOnly />
                    </td>
                    <td>{it.idx}</td>
                    <td>
                      <EditableText value={it.imagePrompt} onCommit={(imagePrompt) => void update(it.id, { imagePrompt })} />
                    </td>
                    <td>
                      <EditableText value={it.videoPrompt} onCommit={(videoPrompt) => void update(it.id, { videoPrompt })} />
                    </td>
                    <td onClick={(e) => e.stopPropagation()} style={{ width: 64 }}>
                      <NumberInput value={it.durationSec} min={1} max={60} onCommit={(durationSec) => void update(it.id, { durationSec })} />
                    </td>
                    <td style={{ width: 92 }}>
                      <EditableText
                        value={it.action}
                        placeholder="—"
                        onCommit={(action) => void update(it.id, { action: action.trim() })}
                      />
                    </td>
                    <td className="mono small">
                      <EditableText
                        value={it.characters.join(' ')}
                        onCommit={(text) => void update(it.id, { characters: parseHandles(text) })}
                      />
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="flow-media-cell">
                        {it.imagePath ? (
                          <button
                            className="thumb-open"
                            title="Bấm để xem ảnh lớn"
                            onClick={() => setViewerImage({ title: `Cảnh ${it.idx} · Ảnh`, path: it.imagePath! })}
                          >
                            <Thumb path={it.imagePath} />
                          </button>
                        ) : (
                          <Thumb path={null} />
                        )}
                        {imgJob && <JobBadge job={imgJob} />}
                      </div>
                    </td>
                    <td style={{ minWidth: 165 }}>
                      <JobBadge job={vidJob} />
                      {vidJob && isActive(vidJob) && (
                        <div style={{ marginTop: 4 }}>
                          <Progress value={vidJob.progress} />
                        </div>
                      )}
                      {(vidJob?.error || vidJob?.message) && (
                        <div className={`small flow-status-note ${statusMessageClass(vidJob)}`} title={vidJob.error ?? vidJob.message ?? ''}>
                          {vidJob.error ?? vidJob.message}
                        </div>
                      )}
                    </td>
                    <td onClick={(e) => e.stopPropagation()} title={it.videoPath ?? ''}>
                      {it.videoPath ? (
                        <div className="flow-media-cell">
                          <button
                            className="video-preview-btn"
                            title={`Phát ${fileName(it.videoPath)}`}
                            onClick={() => setViewerVideo({ title: `Cảnh ${it.idx} · ${fileName(it.videoPath)}`, path: it.videoPath! })}
                          >
                            ▶
                          </button>
                          <span className="dim small clip-inline">{fileName(it.videoPath)}</span>
                        </div>
                      ) : (
                        <div className="video-placeholder dim small">—</div>
                      )}
                    </td>
                    <td onClick={(e) => e.stopPropagation()} title={it.upscaledPath ?? ''}>
                      <div className="flow-media-cell">
                        {it.upscaledPath && (
                          <button
                            className="video-preview-btn small"
                            title={`Phát ${fileName(it.upscaledPath)}`}
                            onClick={() => setViewerVideo({ title: `Cảnh ${it.idx} · Upscale`, path: it.upscaledPath! })}
                          >
                            ▶
                          </button>
                        )}
                        {upJob && <JobBadge job={upJob} />}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {shown.length === 0 && (
            <p className="empty-note">
              {items.length === 0
                ? 'Chưa có dòng nào. Chọn kịch bản ở mục "Chuyển nhanh từ kịch bản" bên trái hoặc vào Thư viện kịch bản bấm "Chuyển Flow →". Nháy đúp vào ô prompt, Action hoặc nhân vật để sửa.'
                : 'Không có cảnh nào khớp bộ lọc tìm kiếm / Action.'}
            </p>
          )}
        </div>
      </div>

      {viewerImage && (
        <div className="image-viewer-backdrop" onClick={() => setViewerImage(null)}>
          <div className="image-viewer" onClick={(e) => e.stopPropagation()}>
            <div className="image-viewer-head">
              <h2>{viewerImage.title}</h2>
              <button className="small" onClick={() => setViewerImage(null)}>Đóng</button>
            </div>
            <div className="image-viewer-stage">
              <img src={mediaUrl(viewerImage.path)} alt={viewerImage.title} />
            </div>
            <div className="dim small">{viewerImage.path}</div>
          </div>
        </div>
      )}

      {viewerVideo && (
        <div className="image-viewer-backdrop" onClick={() => setViewerVideo(null)}>
          <div className="image-viewer" onClick={(e) => e.stopPropagation()}>
            <div className="image-viewer-head">
              <h2>{viewerVideo.title}</h2>
              <button className="small" onClick={() => setViewerVideo(null)}>Đóng</button>
            </div>
            <div className="image-viewer-stage">
              <video src={mediaUrl(viewerVideo.path)} controls autoPlay />
            </div>
            <div className="dim small">{viewerVideo.path}</div>
          </div>
        </div>
      )}
    </div>
  );
}
