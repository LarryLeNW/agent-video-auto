import { useMemo } from 'react';
import type { Job } from '../../../shared/types';
import { invoke, useAction, useJobs, usePersistentState } from '../api';
import { JobBadge, Progress, fmtTime, isActive, useSelection } from '../components';

type Filter = 'all' | 'active' | 'failed' | 'done';

const TEXT_TARGET: Record<string, string> = {
  'characters-ai': 'tạo nhân vật',
};

function describe(job: Job): string {
  if (job.kind === 'upscale') return `upscale ${job.input.targetHeight}p · ${job.input.sourcePath.split(/[\\/]/).pop()}`;
  if (job.kind === 'text') {
    const what = TEXT_TARGET[job.target?.type ?? ''] ?? 'văn bản';
    return `${job.input.providerId} · ${what} · ${job.input.model}`;
  }
  return `${job.input.media} · ${job.input.providerId} · ${job.input.prompt.slice(0, 80)}`;
}

export function JobsPage() {
  const jobs = useJobs();
  const act = useAction();
  const [filter, setFilter] = usePersistentState<Filter>('jobs.filter', 'all');

  const list = useMemo(() => {
    const all = [...jobs.values()].sort((a, b) => b.id - a.id);
    if (filter === 'active') return all.filter(isActive);
    if (filter === 'failed') return all.filter((j) => j.status === 'failed' || j.status === 'cancelled');
    if (filter === 'done') return all.filter((j) => j.status === 'done');
    return all;
  }, [jobs, filter]);
  const sel = useSelection(list.map((j) => j.id));

  return (
    <div className="page">
      <div className="toolbar">
        <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          <option value="all">Tất cả ({jobs.size})</option>
          <option value="active">Đang chạy / chờ</option>
          <option value="failed">Lỗi / đã huỷ</option>
          <option value="done">Xong</option>
        </select>
        <button className="primary" disabled={!sel.selected.length} onClick={() => act(() => invoke('jobs:retry', sel.selected))}>
          Chạy lại ({sel.selected.length})
        </button>
        <button className="warn" disabled={!sel.selected.length} onClick={() => act(() => invoke('jobs:cancel', sel.selected))}>
          Huỷ ({sel.selected.length})
        </button>
        <span className="grow" />
        <button onClick={() => act(() => invoke('jobs:clearFinished'), (n) => `Đã xoá ${n} job đã xong`)}>Dọn job đã xong</button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>#</th>
              <th>Việc</th>
              <th>Trạng thái</th>
              <th>Tiến độ</th>
              <th>Thông tin</th>
              <th>Lần lỗi</th>
              <th>Tạo lúc</th>
            </tr>
          </thead>
          <tbody>
            {list.map((job) => (
              <tr key={job.id} className={sel.has(job.id) ? 'selected' : ''} onClick={() => sel.toggle(job.id)}>
                <td className="check">
                  <input type="checkbox" checked={sel.has(job.id)} readOnly />
                </td>
                <td>{job.id}</td>
                <td className="clip" title={describe(job)}>{describe(job)}</td>
                <td><JobBadge job={job} /></td>
                <td style={{ width: 140 }}><Progress value={job.progress} /></td>
                <td className={`job-message ${job.error?.includes('\n') || job.message?.includes('\n') ? 'multiline' : 'clip'} ${job.status === 'failed' ? 'red' : 'dim'}`} title={job.error ?? job.message ?? job.outputs.join('\n')}>
                  {job.status === 'done' ? job.outputs.join(', ') : (job.error ?? job.message)}
                </td>
                <td>{job.attempts}/{job.maxAttempts}</td>
                <td className="dim">{fmtTime(job.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.length === 0 && <p className="empty-note">Không có job.</p>}
      </div>
    </div>
  );
}
