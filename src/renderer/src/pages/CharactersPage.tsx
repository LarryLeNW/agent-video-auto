import { useMemo, useState } from 'react';
import type { AspectRatio, CharacterInput } from '../../../shared/types';
import { invoke, useAction, useData, useJobs, usePersistentState } from '../api';
import { EditableText, JobBadge, ModelInput, ProviderSelect, Thumb, fmtTime, pickProvider, useSelection } from '../components';

export function CharactersPage() {
  const { data: characters = [] } = useData(() => invoke('characters:list'), [], ['characters']);
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
  const { data: prompts = [] } = useData(() => invoke('library:list', 'prompt'), [], ['library']);
  const jobs = useJobs();
  const act = useAction();

  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? characters.filter((c) => `${c.handle} ${c.description} ${c.voice ?? ''}`.toLowerCase().includes(q)) : characters;
  }, [characters, query]);
  const sel = useSelection(shown.map((c) => c.id));

  const [opts, setOpts] = usePersistentState('characters.options', {
    providerId: 'flow-image',
    model: '',
    aspectRatio: '16:9' as AspectRatio,
  });
  const providerId = pickProvider(providers, 'image', opts.providerId);
  const provider = providers.find((p) => p.id === providerId);
  const [form, setForm] = useState({ handle: '', description: '', voice: '' });

  const characterPrompts = prompts.filter((p) => p.category === 'character');
  const [ai, setAi] = usePersistentState('characters.ai', { text: '', promptId: null as number | null });
  const aiPromptId = ai.promptId !== null && prompts.some((p) => p.id === ai.promptId) ? ai.promptId : (characterPrompts[0]?.id ?? null);
  const [aiJobId, setAiJobId] = useState<number | null>(null);

  const add = () =>
    act(async () => {
      await invoke('characters:create', { ...form, voice: form.voice.trim() || null });
      setForm({ handle: '', description: '', voice: '' });
    });

  const update = (id: number, patch: Partial<CharacterInput>) => act(() => invoke('characters:update', id, patch));

  const generate = () =>
    act(
      () =>
        invoke('characters:generate', sel.selected, {
          providerId,
          aspectRatio: opts.aspectRatio,
          model: opts.model || undefined,
        }),
      (jobs) => `Đã xếp ${jobs.length} job tạo ảnh`,
    );

  const fromText = () =>
    act(async () => {
      const job = await invoke('characters:fromText', ai.text, aiPromptId ?? -1);
      setAiJobId(job.id);
      return job;
    }, 'Gemini đang viết nhân vật, xong sẽ tự thêm vào danh sách');

  return (
    <div className="page">
      <div className="toolbar">
        <input
          placeholder="@HANDLE"
          value={form.handle}
          onChange={(e) => setForm({ ...form, handle: e.target.value })}
          style={{ width: 140 }}
        />
        <input
          placeholder="Mô tả nhân vật (tuổi, ngoại hình, trang phục...)"
          value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
          style={{ flex: 2 }}
        />
        <input
          placeholder="Giọng (vd: nam trẻ, trầm ấm, nói chậm)"
          value={form.voice}
          onChange={(e) => setForm({ ...form, voice: e.target.value })}
          style={{ flex: 1 }}
        />
        <button className="primary" disabled={!form.handle.trim()} onClick={add}>
          + Thêm
        </button>
      </div>

      <div className="toolbar">
        <input placeholder="Tìm nhân vật..." value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 200 }} />
        <span className="sep" />
        <ProviderSelect providers={providers} media="image" value={providerId} onChange={(providerId) => setOpts({ ...opts, providerId })} />
        <ModelInput provider={provider} value={opts.model} onChange={(model) => setOpts({ ...opts, model })} />
        <select value={opts.aspectRatio} onChange={(e) => setOpts({ ...opts, aspectRatio: e.target.value as AspectRatio })}>
          {(provider?.aspectRatios ?? ['16:9']).map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
        <button className="success" disabled={!sel.selected.length} onClick={generate}>
          Tạo ảnh nhân vật ({sel.selected.length})
        </button>
        <button
          className="danger"
          disabled={!sel.selected.length}
          onClick={() => act(() => invoke('characters:remove', sel.selected))}
        >
          Xoá
        </button>
      </div>

      <div className="panel">
      <details className="help">
        <summary>Tạo nhân vật bằng AI (Gemini) từ một đoạn văn</summary>
        <div className="ai-box">
          <textarea
            value={ai.text}
            placeholder="Dán câu chuyện hoặc mô tả, ví dụ: Ba học sinh lớp 7: Oren hay pha trò, Pinki nhút nhát, Jevin bình tĩnh..."
            onChange={(e) => setAi({ ...ai, text: e.target.value })}
          />
          <div className="row">
            <select value={aiPromptId ?? ''} onChange={(e) => setAi({ ...ai, promptId: Number(e.target.value) })}>
              {aiPromptId === null && <option value="">(chưa có mẫu "Tạo nhân vật" trong Thư viện prompt)</option>}
              {[...characterPrompts, ...prompts.filter((p) => !p.category)].map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button className="success" disabled={!ai.text.trim()} onClick={fromText}>
              Tạo nhân vật
            </button>
            {aiJobId !== null && <JobBadge job={jobs.get(aiJobId)} />}
          </div>
        </div>
      </details>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>Tên</th>
              <th>Ảnh</th>
              <th>Mô tả</th>
              <th>Giọng</th>
              <th>Prompt ảnh riêng</th>
              <th>Trạng thái</th>
              <th>Tạo lúc</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.id} className={sel.has(c.id) ? 'selected' : ''} onClick={() => sel.toggle(c.id)}>
                <td className="check">
                  <input type="checkbox" checked={sel.has(c.id)} readOnly />
                </td>
                <td className="mono">{c.handle}</td>
                <td>
                  <Thumb path={c.imagePath} />
                </td>
                <td>
                  <EditableText value={c.description} onCommit={(description) => void update(c.id, { description })} />
                </td>
                <td>
                  <EditableText value={c.voice ?? ''} onCommit={(voice) => void update(c.id, { voice: voice.trim() || null })} />
                </td>
                <td>
                  <EditableText
                    value={c.prompt}
                    placeholder="(tự tạo từ mô tả)"
                    onCommit={(prompt) => void update(c.id, { prompt })}
                  />
                </td>
                <td>
                  <JobBadge job={c.jobId === null ? undefined : jobs.get(c.jobId)} />
                </td>
                <td className="dim">{fmtTime(c.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {characters.length === 0 && (
          <p className="empty-note">Chưa có nhân vật. Thêm @HANDLE và mô tả ở trên, hoặc để AI tạo từ một đoạn văn.</p>
        )}
      </div>
    </div>
  );
}
