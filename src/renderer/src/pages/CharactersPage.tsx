import { useEffect, useMemo, useState } from 'react';
import type { AspectRatio, Character, CharacterInput } from '../../../shared/types';
import { invoke, mediaUrl, useAction, useData, useJobs, usePersistentState } from '../api';
import { JobBadge, ModelInput, ProviderSelect, Thumb, fmtTime, pickProvider, useSelection } from '../components';

export function CharactersPage() {
  const { data: characters = [] } = useData(() => invoke('characters:list'), [], ['characters']);
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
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
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<CharacterInput | null>(null);
  const [previewId, setPreviewId] = useState<number | null>(null);
  const previewCharacter = previewId === null ? null : characters.find((character) => character.id === previewId) ?? null;

  useEffect(() => {
    if (previewId === null || shown.length === 0) return;
    const currentIndex = shown.findIndex((character) => character.id === previewId);
    if (currentIndex < 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreviewId(null);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setPreviewId(shown[(currentIndex - 1 + shown.length) % shown.length].id);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setPreviewId(shown[(currentIndex + 1) % shown.length].id);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [previewId, shown]);

  const add = () =>
    act(async () => {
      await invoke('characters:create', { ...form, voice: form.voice.trim() || null });
      setForm({ handle: '', description: '', voice: '' });
    });

  const beginEdit = (character: Character) => {
    setEditingId(character.id);
    setEditDraft({ handle: character.handle, description: character.description, prompt: character.prompt, voice: character.voice });
  };
  const updateDraft = (patch: Partial<CharacterInput>) => setEditDraft((current) => current ? { ...current, ...patch } : current);
  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft(null);
  };
  const saveEdit = () => {
    if (editingId === null || !editDraft?.handle.trim()) return;
    void act(async () => {
      await invoke('characters:update', editingId, { ...editDraft, handle: editDraft.handle.trim(), voice: editDraft.voice?.trim() || null });
      cancelEdit();
    }, 'Đã cập nhật nhân vật');
  };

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

  const regenerate = (id: number) =>
    act(
      () => invoke('characters:generate', [id], { providerId, aspectRatio: opts.aspectRatio, model: opts.model || undefined }),
      () => 'Đã xếp job tạo lại ảnh nhân vật',
    );

  const importImage = (id: number) =>
    act(
      () => invoke('characters:importImage', id),
      (character) => character ? `Đã đổi ảnh ${character.handle}` : 'Chưa chọn ảnh',
    );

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

      <div className="table-wrap">
        <table className="characters-table">
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>Tên</th>
              <th>Ảnh</th>
              <th>Mô tả</th>
              <th>Giọng</th>
              <th>Trạng thái</th>
              <th>Tạo lúc</th>
              <th>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => {
              const editing = editingId === c.id && editDraft !== null;
              return (
                <tr key={c.id} className={sel.has(c.id) ? 'selected' : ''} onClick={() => sel.toggle(c.id)}>
                  <td className="check">
                    <input type="checkbox" checked={sel.has(c.id)} readOnly />
                  </td>
                  <td className="mono">
                    {editing ? <input className="row-editor" value={editDraft.handle} onClick={(e) => e.stopPropagation()} onChange={(e) => updateDraft({ handle: e.target.value })} /> : c.handle}
                  </td>
                  <td>
                    <button className="thumb-open" title="Bấm để xem ảnh lớn" onClick={(e) => { e.stopPropagation(); setPreviewId(c.id); }}>
                      <Thumb path={c.imagePath} />
                    </button>
                  </td>
                  <td>
                    {editing ? <textarea className="row-editor area" value={editDraft.description ?? ''} onClick={(e) => e.stopPropagation()} onChange={(e) => updateDraft({ description: e.target.value })} /> : c.description}
                  </td>
                  <td>
                    {editing ? <input className="row-editor" value={editDraft.voice ?? ''} onClick={(e) => e.stopPropagation()} onChange={(e) => updateDraft({ voice: e.target.value })} /> : (c.voice || <span className="dim">—</span>)}
                  </td>
                  <td><JobBadge job={c.jobId === null ? undefined : jobs.get(c.jobId)} /></td>
                  <td className="dim">{fmtTime(c.createdAt)}</td>
                  <td className="actions">
                    {editing ? <>
                      <button className="success small" disabled={!editDraft.handle.trim()} onClick={(e) => { e.stopPropagation(); saveEdit(); }}>Lưu</button>{' '}
                      <button className="small" onClick={(e) => { e.stopPropagation(); cancelEdit(); }}>Huỷ</button>
                    </> : <>
                      <button className="small" onClick={(e) => { e.stopPropagation(); beginEdit(c); }}>Sửa</button>{' '}
                      <button className="danger small" onClick={(e) => { e.stopPropagation(); void act(() => invoke('characters:remove', [c.id]), `Đã xoá ${c.handle}`); }}>Xoá</button>
                    </>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {characters.length === 0 && (
          <p className="empty-note">Chưa có nhân vật. Thêm @HANDLE và mô tả ở trên.</p>
        )}
      </div>
      {previewCharacter && (
        <div className="image-viewer-backdrop" onClick={() => setPreviewId(null)}>
          <section className="image-viewer" role="dialog" aria-modal="true" aria-label={`Ảnh nhân vật ${previewCharacter.handle}`} onClick={(e) => e.stopPropagation()}>
            <header className="image-viewer-head">
              <h2>{previewCharacter.handle}</h2>
              <button className="small" aria-label="Đóng" onClick={() => setPreviewId(null)}>Đóng</button>
            </header>
            <div className="image-viewer-stage">
              {previewCharacter.imagePath ? <img src={mediaUrl(previewCharacter.imagePath)} alt={`Ảnh ${previewCharacter.handle}`} /> :
                <span className="dim">Nhân vật chưa có ảnh</span>}
            </div>
            <footer className="image-viewer-actions">
              <JobBadge job={previewCharacter.jobId === null ? undefined : jobs.get(previewCharacter.jobId)} />
              <span className="grow" />
              <button className="small" onClick={() => void importImage(previewCharacter.id)}>Đổi ảnh từ máy</button>
              <button className="success small" onClick={() => void regenerate(previewCharacter.id)}>Tạo lại bằng AI</button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
