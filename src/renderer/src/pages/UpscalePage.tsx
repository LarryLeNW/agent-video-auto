import { useState } from 'react';
import type { ToolReport, UpscaleMode, VideoFile } from '../../../shared/types';
import { invoke, useAction, useData, useJobs, usePersistentState } from '../api';
import { DEFAULT_UPSCALE, Field, JobBadge, NumberInput, Progress, isActive, useSelection } from '../components';

const MODELS = [
  ['realesr-animevideov3', 'animevideov3: video, nhanh (x2/x3/x4)'],
  ['realesrgan-x4plus', 'x4plus: ảnh thật, chậm (x4)'],
  ['realesrgan-x4plus-anime', 'x4plus-anime: hoạt hình (x4)'],
];
const ENCODERS = ['auto', 'libx264', 'h264_nvenc', 'hevc_nvenc', 'h264_qsv', 'h264_amf'];

export function UpscalePage() {
  const jobs = useJobs();
  const act = useAction();
  const { data: settings } = useData(() => invoke('settings:get'), [], ['settings']);
  const [dirs, setDirs] = usePersistentState<string[]>('upscale.dirs', []);
  const [scan, setScan] = usePersistentState('upscale.scan', { recursive: true, skipDone: true });
  const [opts, setOpts] = usePersistentState('upscale.options', DEFAULT_UPSCALE);
  const [files, setFiles] = useState<VideoFile[]>([]);
  const [jobByPath, setJobByPath] = useState<Record<string, number>>({});
  const [report, setReport] = useState<ToolReport>();
  const [pickedDir, setPickedDir] = useState<string>();
  const sel = useSelection(files.map((_, i) => i));

  const addDir = () =>
    act(async () => {
      const dir = await invoke('dialog:pickFolder');
      if (dir && !dirs.includes(dir)) setDirs([...dirs, dir]);
    });

  const runScan = () =>
    act(async () => {
      const found = await invoke('upscale:scan', { dirs, ...scan, targetHeight: opts.targetHeight });
      setFiles(found);
      sel.clear();
      return found;
    }, (found) => `Tìm thấy ${found.length} video`);

  const start = () =>
    act(async () => {
      const chosen = sel.selected.map((i) => files[i]);
      const created = await invoke(
        'upscale:enqueue',
        chosen.map((f) => ({ sourcePath: f.path, outputPath: f.outputPath })),
        opts,
      );
      setJobByPath((prev) => ({ ...prev, ...Object.fromEntries(chosen.map((f, i) => [f.path, created[i].id])) }));
      return created;
    }, (created) => `Đã xếp ${created.length} job upscale`);

  const stop = () => {
    const ids = Object.values(jobByPath).filter((id) => isActive(jobs.get(id)));
    return act(() => invoke('jobs:cancel', ids));
  };

  const set = (patch: Partial<typeof opts>) => setOpts({ ...opts, ...patch });

  return (
    <div className="page sidebar-layout">
      <aside className="panel sidebar">
        <h3>Thư mục nguồn</h3>
        <div className="dir-list">
          {dirs.map((d) => (
            <div key={d} className={pickedDir === d ? 'active' : ''} onClick={() => setPickedDir(d)} title={d}>
              {d}
            </div>
          ))}
        </div>
        <div className="row">
          <button className="primary" onClick={addDir}>+ Thêm</button>
          <button className="danger" disabled={!pickedDir} onClick={() => setDirs(dirs.filter((d) => d !== pickedDir))}>
            Bỏ
          </button>
          <button disabled={!dirs.length} onClick={runScan}>Quét</button>
        </div>
        <label className="inline">
          <input type="checkbox" checked={scan.recursive} onChange={(e) => setScan({ ...scan, recursive: e.target.checked })} />
          Quét cả thư mục con
        </label>
        <label className="inline">
          <input type="checkbox" checked={scan.skipDone} onChange={(e) => setScan({ ...scan, skipDone: e.target.checked })} />
          Bỏ qua file đã có bản upscale
        </label>

        <h3>Cài đặt upscale</h3>
        <Field label="Chế độ">
          <select value={opts.mode} onChange={(e) => set({ mode: e.target.value as UpscaleMode })}>
            <option value="ai">AI Real-ESRGAN (nét, cần GPU)</option>
            <option value="ffmpeg">ffmpeg lanczos + CAS (nhanh)</option>
          </select>
        </Field>
        {opts.mode === 'ai' && (
          <Field label="Model AI">
            <select value={opts.model} onChange={(e) => set({ model: e.target.value })}>
              {MODELS.map(([id, label]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Độ phân giải đích">
          <select value={opts.targetHeight} onChange={(e) => set({ targetHeight: Number(e.target.value) })}>
            {[1080, 1440, 2160].map((h) => (
              <option key={h} value={h}>{h}p</option>
            ))}
          </select>
        </Field>
        <Field label="Encoder">
          <select value={opts.encoder} onChange={(e) => set({ encoder: e.target.value })}>
            {ENCODERS.map((e) => (
              <option key={e} value={e}>{e === 'auto' ? 'Tự động' : e}</option>
            ))}
          </select>
        </Field>
        <Field label="Độ nét CAS (0–1, khuyên 0.3–0.4)">
          <NumberInput value={opts.casStrength} min={0} max={1} step={0.05} onCommit={(casStrength) => set({ casStrength })} />
        </Field>
        <Field label="Chất lượng CQ/CRF (14 đẹp – 28 nhẹ)">
          <NumberInput value={opts.crf} min={0} max={51} onCommit={(crf) => set({ crf })} />
        </Field>
        {settings && (
          <Field label="Số file chạy song song">
            <NumberInput
              value={settings.upscaleConcurrency}
              min={1}
              max={8}
              onCommit={(upscaleConcurrency) => act(() => invoke('settings:update', { upscaleConcurrency }))}
            />
          </Field>
        )}
        <button onClick={() => act(async () => setReport(await invoke('upscale:checkTools')))}>Kiểm tra ffmpeg / GPU</button>
        {report && (
          <div className="report small">
            <div className={report.ffmpeg.ok ? 'green' : 'red'}>ffmpeg: {report.ffmpeg.detail}</div>
            <div className={report.ffprobe.ok ? 'green' : 'red'}>ffprobe: {report.ffprobe.ok ? 'OK' : report.ffprobe.detail}</div>
            <div className={report.realesrgan.ok ? 'green' : 'red'}>Real-ESRGAN: {report.realesrgan.detail}</div>
            <div>GPU encoder: {report.encoders.filter((e) => e.ok).map((e) => e.name).join(', ') || 'không có'}</div>
            <div>Tự động chọn: <b>{report.autoEncoder}</b></div>
          </div>
        )}
      </aside>

      <div className="column">
        <div className="toolbar">
          <button className="success" disabled={!sel.selected.length} onClick={start}>
            ▶ Bắt đầu upscale ({sel.selected.length})
          </button>
          <button className="warn" onClick={stop}>■ Dừng</button>
          <span className="grow" />
          <span className="dim small">Bản upscale lưu vào thư mục con "Upscale" cạnh file gốc; file gốc giữ nguyên.</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="check">
                  <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
                </th>
                <th>Tên file</th>
                <th>Thư mục</th>
                <th>MB</th>
                <th>Đã có bản upscale</th>
                <th>Tiến độ</th>
                <th>Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {files.map((f, i) => {
                const job = jobByPath[f.path] === undefined ? undefined : jobs.get(jobByPath[f.path]);
                return (
                  <tr key={f.path} className={sel.has(i) ? 'selected' : ''} onClick={() => sel.toggle(i)}>
                    <td className="check">
                      <input type="checkbox" checked={sel.has(i)} readOnly />
                    </td>
                    <td>{f.name}</td>
                    <td className="clip dim" title={f.dir}>{f.dir}</td>
                    <td>{f.sizeMb.toFixed(1)}</td>
                    <td>{f.hasOutput ? 'Có' : ''}</td>
                    <td style={{ width: 160 }}>{job && <Progress value={job.progress} />}</td>
                    <td title={job?.error ?? job?.message ?? ''}>
                      {job && <JobBadge job={job} />} <span className="dim small">{job?.message}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {files.length === 0 && <p className="empty-note">Thêm thư mục chứa video rồi bấm Quét.</p>}
        </div>
      </div>
    </div>
  );
}
