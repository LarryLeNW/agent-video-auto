import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Job, JobStatus, MediaKind, ProviderInfo, UpscaleOptions } from '../../shared/types';
import { mediaUrl } from './api';

export const DEFAULT_UPSCALE: UpscaleOptions = {
  mode: 'ai',
  model: 'realesr-animevideov3',
  targetHeight: 1080,
  encoder: 'auto',
  casStrength: 0.35,
  crf: 19,
};

/** Number field that commits on blur / Enter, and reverts if the value is out of range. */
export function NumberInput(props: { value: number; min: number; max?: number; step?: number; onCommit(v: number): void }) {
  const [text, setText] = useState(String(props.value));
  useEffect(() => setText(String(props.value)), [props.value]);
  const commit = () => {
    const n = Number(text);
    const ok = text.trim() !== '' && Number.isFinite(n) && n >= props.min && (props.max === undefined || n <= props.max);
    if (!ok) setText(String(props.value));
    else if (n !== props.value) props.onCommit(n);
  };
  return (
    <input
      type="number"
      value={text}
      min={props.min}
      max={props.max}
      step={props.step}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  );
}

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: 'Chờ',
  running: 'Đang chạy',
  polling: 'Đang tạo',
  downloading: 'Đang tải',
  done: 'Xong',
  failed: 'Lỗi',
  cancelled: 'Đã huỷ',
};

export const isActive = (job?: Job) => !!job && ['queued', 'running', 'polling', 'downloading'].includes(job.status);

export function JobBadge({ job }: { job?: Job }) {
  if (!job) return <span className="badge new">Mới</span>;
  const pct = ['polling', 'running', 'downloading'].includes(job.status) ? ` ${Math.round(job.progress * 100)}%` : '';
  const title = job.error ?? job.message ?? undefined;
  return (
    <span className={`badge ${job.status}`} title={title}>
      {STATUS_LABEL[job.status]}
      {pct}
    </span>
  );
}

export function Progress({ value }: { value: number }) {
  return (
    <div className="progress-row">
      <div className="progress">
        <div style={{ width: `${Math.round(value * 100)}%` }} />
      </div>
      <span className="dim small">{Math.round(value * 100)}%</span>
    </div>
  );
}

export function Thumb({ path }: { path: string | null }) {
  if (!path) return <div className="thumb empty" />;
  if (!/\.(png|jpe?g|webp|gif|svg)$/i.test(path)) return <div className="thumb empty" title={path}>file</div>;
  return <img className="thumb" src={mediaUrl(path)} title={path} alt="" />;
}

/** Checkbox selection over a list of ids; drops ids that disappear from the list. */
export function useSelection(ids: number[]) {
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const selected = useMemo(() => ids.filter((id) => picked.has(id)), [ids, picked]);
  return {
    selected,
    has: (id: number) => picked.has(id),
    toggle: (id: number) =>
      setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    allChecked: ids.length > 0 && selected.length === ids.length,
    toggleAll: () => setPicked(selected.length === ids.length ? new Set() : new Set(ids)),
    clear: () => setPicked(new Set()),
  };
}

/** `id` if it is still a provider for `media`, else the first one (choices saved before a provider was removed). */
export function pickProvider(providers: ProviderInfo[], media: MediaKind, id: string): string {
  if (providers.some((p) => p.id === id && p.media === media)) return id;
  return providers.find((p) => p.media === media)?.id ?? id;
}

/** Text cell: double-click to edit, Ctrl+Enter or leaving the field saves, Esc cancels. */
export function EditableText(props: {
  value: string;
  onCommit(value: string): void;
  placeholder?: string;
  renderValue?: (value: string) => ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(props.value);
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing) setText(props.value);
  }, [props.value, editing]);

  if (!editing) {
    return (
      <div
        className="editable"
        title={`${props.value}\n\n(Nháy đúp để sửa)`}
        onDoubleClick={(e) => {
          e.stopPropagation();
          cancelled.current = false;
          setEditing(true);
        }}
      >
        {props.value ? props.renderValue?.(props.value) ?? props.value : <span className="dim">{props.placeholder ?? '—'}</span>}
      </div>
    );
  }
  const finish = () => {
    setEditing(false);
    if (!cancelled.current && text !== props.value) props.onCommit(text);
  };
  return (
    <textarea
      className="cell-editor"
      autoFocus
      value={text}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => setText(e.target.value)}
      onBlur={finish}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          cancelled.current = true;
          setEditing(false);
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          finish();
        }
      }}
    />
  );
}

/** Library items as <option>s grouped by category. */
export function GroupedOptions({ items }: { items: { id: number; name: string; category: string }[] }) {
  const groups = new Map<string, typeof items>();
  for (const item of items) groups.set(item.category, [...(groups.get(item.category) ?? []), item]);
  return (
    <>
      {[...groups.entries()].map(([group, list]) =>
        group ? (
          <optgroup key={group} label={group}>
            {list.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </optgroup>
        ) : (
          list.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name}
            </option>
          ))
        ),
      )}
    </>
  );
}

export function ProviderSelect(props: {
  providers: ProviderInfo[];
  media: MediaKind;
  value: string;
  onChange(id: string): void;
}) {
  const options = props.providers.filter((p) => p.media === props.media);
  return (
    <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      {options.map((p) => (
        <option key={p.id} value={p.id}>
          {p.label}
          {p.implemented ? '' : ' (chưa có adapter)'}
        </option>
      ))}
    </select>
  );
}

/** Free-text model name with the provider's known models as suggestions. */
export function ModelInput(props: { provider?: ProviderInfo; value: string; onChange(v: string): void }) {
  const listId = `models-${props.provider?.id ?? 'none'}`;
  return (
    <>
      <input
        list={listId}
        value={props.value}
        placeholder={props.provider?.models?.[0] ?? 'mặc định'}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <datalist id={listId}>
        {props.provider?.models?.map((m) => <option key={m} value={m} />)}
      </datalist>
    </>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export const fmtTime = (ms: number | null) => (ms ? new Date(ms).toLocaleString('vi-VN') : '');
