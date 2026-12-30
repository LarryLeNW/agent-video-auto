import { useEffect, useMemo, useRef, useState } from 'react';
import type { Character } from '../../../shared/types';
import { invoke, mediaUrl, useAction, useData, useJobs } from '../api';
import { isActive } from '../components';

const CHARACTER_GENERATION_OPTIONS = { providerId: 'chatgpt-image', aspectRatio: '16:9' as const };

interface CharacterDraft {
  handle: string;
  description: string;
}

function parseCharacterBatch(text: string): { entries: CharacterDraft[]; errors: string[] } {
  const blocks = text.trim() ? text.replace(/\r\n?/g, '\n').trim().split(/\n[\t ]*\n+/).filter(Boolean) : [];
  const entries: CharacterDraft[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  blocks.forEach((block, index) => {
    let handle = '';
    let description = '';
    const wrapped = /^(@[A-Za-z0-9_]+)\s*(?:\(([\s\S]*)\))?$/.exec(block.trim());
    if (wrapped) {
      handle = wrapped[1].toUpperCase();
      description = wrapped[2]?.trim() ?? '';
    } else {
      const lines = block.trim().split('\n');
      const firstLine = /^(@[A-Za-z0-9_]+)(?:\s+(.+))?$/.exec(lines[0].trim());
      if (!firstLine) {
        errors.push(`Mục ${index + 1}: bắt đầu bằng @HANDLE, ví dụ @GONZALO4 (mô tả).`);
        return;
      }
      handle = firstLine[1].toUpperCase();
      description = [firstLine[2], ...lines.slice(1)].filter(Boolean).join(' ').trim();
    }

    if (seen.has(handle)) {
      errors.push(`Mục ${index + 1}: ${handle} bị lặp trong danh sách.`);
      return;
    }
    seen.add(handle);
    entries.push({ handle, description });
  });

  return { entries, errors };
}

export function CharactersPage() {
  const { data: characters = [] } = useData(() => invoke('characters:list'), [], ['characters']);
  const act = useAction();
  const jobs = useJobs();

  const [query, setQuery] = useState('');
  const batchFileInputRef = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? characters.filter((c) => `${c.handle} ${c.description} ${c.voice ?? ''}`.toLowerCase().includes(q)) : characters;
  }, [characters, query]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<number>>(() => new Set());
  const selected = selectedId === null ? null : shown.find((character) => character.id === selectedId) ?? null;
  const selectedImageUrl = selected?.imagePath ? mediaUrl(selected.imagePath) : null;
  const selectedImageJob = selected?.jobId == null ? undefined : jobs.get(selected.jobId);
  const imageGenerating = isActive(selectedImageJob);
  const checkedCharacters = characters.filter((character) => checkedIds.has(character.id));
  const allShownChecked = shown.length > 0 && shown.every((character) => checkedIds.has(character.id));
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [form, setForm] = useState({ handle: '', description: '' });
  const [addOpen, setAddOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<{ src: string; handle: string } | null>(null);
  const [addMode, setAddMode] = useState<'batch' | 'single'>('batch');
  const [batchText, setBatchText] = useState('');
  const batch = useMemo(() => parseCharacterBatch(batchText), [batchText]);
  const existingHandles = useMemo(() => new Set(characters.map((character) => character.handle.toUpperCase())), [characters]);
  const batchToCreate = batch.entries.filter((entry) => !existingHandles.has(entry.handle));
  const skippedExisting = batch.entries.length - batchToCreate.length;

  useEffect(() => {
    if (selectedId !== null && !shown.some((character) => character.id === selectedId)) setSelectedId(null);
  }, [selectedId, shown]);

  useEffect(() => setDescriptionDraft(selected?.description ?? ''), [selected?.id, selected?.description]);

  useEffect(() => {
    if (!addOpen && !imagePreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAddOpen(false);
        setImagePreview(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [addOpen, imagePreview]);

  const add = () =>
    act(async () => {
      const created = await invoke('characters:create', { ...form, voice: null });
      setSelectedId(created.id);
      setForm({ handle: '', description: '' });
      setAddOpen(false);
    }, 'Đã thêm nhân vật');

  const addBatch = () => {
    if (batch.errors.length > 0 || batchToCreate.length === 0) return;
    void act(async () => {
      let lastCreated: Character | undefined;
      for (const entry of batchToCreate) {
        lastCreated = await invoke('characters:create', { ...entry, voice: null });
      }
      const count = batchToCreate.length;
      if (lastCreated) setSelectedId(lastCreated.id);
      setBatchText('');
      setAddOpen(false);
      return count;
    }, (count) => `Đã thêm ${count} nhân vật`);
  };

  const saveDescription = () => {
    if (!selected || selected.description === descriptionDraft) return;
    void act(
      () => invoke('characters:update', selected.id, { description: descriptionDraft }),
      'Đã lưu mô tả nhân vật',
    );
  };

  const removeSelected = () => {
    if (!selected) return;
    void act(async () => {
      await invoke('characters:remove', [selected.id]);
      setCheckedIds((current) => {
        const next = new Set(current);
        next.delete(selected.id);
        return next;
      });
      setSelectedId(null);
    }, `Đã xoá ${selected.handle}`);
  };

  const toggleChecked = (id: number) => {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllShown = () => {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (allShownChecked) shown.forEach((character) => next.delete(character.id));
      else shown.forEach((character) => next.add(character.id));
      return next;
    });
  };

  const removeChecked = () => {
    const ids = checkedCharacters.map((character) => character.id);
    if (ids.length === 0) return;
    void act(async () => {
      await invoke('characters:remove', ids);
      setCheckedIds(new Set());
      if (selectedId !== null && ids.includes(selectedId)) setSelectedId(null);
    }, `Đã xoá ${ids.length} nhân vật`);
  };

  const toggleApproved = () => {
    if (!selected) return;
    const next = !selected.approved;
    void act(
      () => invoke('characters:setApproved', selected.id, next),
      next ? 'Đã duyệt nhân vật' : 'Đã bỏ duyệt nhân vật',
    );
  };

  const generateImage = () => {
    if (!selected) return;
    void act(
      () => invoke('characters:generate', [selected.id], CHARACTER_GENERATION_OPTIONS),
      () => 'Đã xếp job tạo ảnh nhân vật',
    );
  };

  const importImage = () => {
    if (!selected) return;
    void act(
      () => invoke('characters:importImage', selected.id),
      (character) => character ? `Đã đổi ảnh ${character.handle}` : 'Chưa chọn ảnh',
    );
  };

  return (
    <div className="page">
      <div className="toolbar">
        <input placeholder="Tìm nhân vật..." value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 240 }} />
        <span className="grow" />
        <button className="danger" disabled={checkedCharacters.length === 0} onClick={removeChecked}>
          Xoá đã chọn ({checkedCharacters.length})
        </button>
        <button className="primary" onClick={() => { setAddMode('batch'); setAddOpen(true); }}>+ Thêm nhân vật</button>
      </div>

      <div className={selected ? 'characters-layout has-selection' : 'characters-layout'}>
        <section className="characters-list-panel table-wrap" aria-label="Danh sách nhân vật">
          <table className="characters-table">
            <thead>
              <tr>
                <th className="character-check-cell">
                  <input
                    type="checkbox"
                    aria-label="Chọn tất cả nhân vật đang hiển thị"
                    checked={allShownChecked}
                    onChange={toggleAllShown}
                  />
                </th>
                <th>Tên</th>
                <th>Ảnh</th>
                <th>Mô tả</th>
                <th>Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((character) => (
                <tr
                  key={character.id}
                  className={selected?.id === character.id ? 'selected' : ''}
                  aria-selected={selected?.id === character.id}
                  tabIndex={0}
                  onClick={() => setSelectedId(character.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedId(character.id);
                    }
                  }}
                >
                  <td className="character-check-cell">
                    <input
                      type="checkbox"
                      aria-label={`Chọn ${character.handle} để xoá`}
                      checked={checkedIds.has(character.id)}
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => event.stopPropagation()}
                      onChange={() => toggleChecked(character.id)}
                    />
                  </td>
                  <td className="mono">{character.handle}</td>
                  <td>
                    <div className="character-list-thumb">
                      {character.imagePath
                        ? <img src={mediaUrl(character.imagePath)} alt={`Ảnh ${character.handle}`} />
                        : <span>Chưa có ảnh</span>}
                    </div>
                  </td>
                  <td className="character-list-description">{character.description || <span className="dim">Chưa có mô tả</span>}</td>
                  <td>
                    <span className={`approval-badge ${character.approved ? 'approved' : 'unapproved'}`}>
                      {character.approved ? 'Duyệt' : 'Chưa duyệt'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {shown.length === 0 && (
            <p className="empty-note">{characters.length === 0 ? 'Chưa có nhân vật. Thêm @HANDLE ở phía trên.' : 'Không tìm thấy nhân vật phù hợp.'}</p>
          )}
        </section>

        {selected && (
          <aside className="characters-detail-panel" aria-label={`Chi tiết nhân vật ${selected.handle}`}>
              <header className="character-detail-head">
                <div>
                  <h2>{selected.handle}</h2>
                  <span className={`approval-badge ${selected.approved ? 'approved' : 'unapproved'}`}>
                    {selected.approved ? 'Duyệt' : 'Chưa duyệt'}
                  </span>
                </div>
                <button className="small" aria-label="Bỏ chọn nhân vật" onClick={() => setSelectedId(null)}>Đóng</button>
              </header>

              <div className="character-detail-preview">
                {selectedImageUrl ? (
                  <button
                    type="button"
                    className="character-detail-image character-detail-image-button"
                    aria-label={`Phóng to ảnh nhân vật ${selected.handle}`}
                    onClick={() => setImagePreview({ src: selectedImageUrl, handle: selected.handle })}
                  >
                    <img src={selectedImageUrl} alt={`Ảnh nhân vật ${selected.handle}`} />
                  </button>
                ) : (
                  <div className="character-detail-image"><span>Nhân vật chưa có ảnh</span></div>
                )}
                {imageGenerating && selectedImageJob && (
                  <div className="character-image-loading" role="status" aria-live="polite">
                    <span className="character-image-spinner" aria-hidden="true" />
                    <span>
                      <strong>Đang tạo ảnh mới…</strong>
                      {selectedImageJob.progress > 0 && <small>{Math.round(selectedImageJob.progress * 100)}%</small>}
                    </span>
                  </div>
                )}
              </div>

              <label className="character-detail-description">
                <span>Mô tả</span>
                <textarea value={descriptionDraft} onChange={(event) => setDescriptionDraft(event.target.value)} />
              </label>
              <button className="primary" disabled={descriptionDraft === selected.description} onClick={saveDescription}>Lưu mô tả</button>

              <div className="character-detail-actions">
                <button className="success" disabled={imageGenerating} onClick={generateImage}>
                  {imageGenerating ? 'Đang tạo ảnh…' : selected.imagePath ? 'Tạo lại ảnh' : 'Tạo ảnh'}
                </button>
                <button onClick={importImage}>Chọn ảnh từ máy</button>
                <button className={selected.approved ? '' : 'primary'} onClick={toggleApproved}>
                  {selected.approved ? 'Bỏ duyệt nhân vật' : 'Duyệt nhân vật'}
                </button>
                <button className="danger character-detail-delete" onClick={removeSelected}>Xoá nhân vật</button>
              </div>
          </aside>
        )}
      </div>

      {imagePreview && (
        <div className="image-viewer-backdrop" onClick={() => setImagePreview(null)}>
          <section
            className="image-viewer"
            role="dialog"
            aria-modal="true"
            aria-label={`Ảnh nhân vật ${imagePreview.handle}`}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="image-viewer-head">
              <h2>{imagePreview.handle}</h2>
              <button className="small" aria-label="Đóng ảnh phóng to" onClick={() => setImagePreview(null)}>Đóng</button>
            </header>
            <div className="image-viewer-stage">
              <img src={imagePreview.src} alt={`Ảnh nhân vật ${imagePreview.handle}`} />
            </div>
          </section>
        </div>
      )}

      {addOpen && (
        <div className="character-modal-backdrop" onClick={() => setAddOpen(false)}>
          <section className="character-modal" role="dialog" aria-modal="true" aria-labelledby="character-modal-title" onClick={(e) => e.stopPropagation()}>
            <header className="character-modal-head">
              <h2 id="character-modal-title">Thêm nhân vật</h2>
              <button className="small" aria-label="Đóng" onClick={() => setAddOpen(false)}>Đóng</button>
            </header>
            <p className="character-modal-intro">Lưu mã nhân vật và mô tả để dùng nhất quán trong prompt.</p>
            <div className="segmented character-add-modes" role="tablist" aria-label="Kiểu thêm nhân vật">
              <button type="button" role="tab" aria-selected={addMode === 'batch'} className={addMode === 'batch' ? 'active' : ''} onClick={() => setAddMode('batch')}>Dán nhiều</button>
              <button type="button" role="tab" aria-selected={addMode === 'single'} className={addMode === 'single' ? 'active' : ''} onClick={() => setAddMode('single')}>Thêm từng người</button>
            </div>
            <form className="character-modal-form" onSubmit={(event) => { event.preventDefault(); if (addMode === 'batch') addBatch(); else if (form.handle.trim()) add(); }}>
              {addMode === 'batch' ? (
                <>
                  <label className="character-form-field character-form-wide">
                    <div className="character-batch-field-head">
                      <span>Danh sách nhân vật</span>
                      <button type="button" className="small" onClick={() => batchFileInputRef.current?.click()}>
                        Chọn file .txt
                      </button>
                      <input
                        ref={batchFileInputRef}
                        type="file"
                        accept=".txt,text/plain"
                        hidden
                        aria-label="Chọn file .txt chứa danh sách nhân vật"
                        onChange={(event) => {
                          const input = event.currentTarget;
                          const file = input.files?.[0];
                          input.value = '';
                          if (!file) return;
                          void act(async () => {
                            setBatchText(await file.text());
                            return file.name;
                          }, (name) => `Đã đọc ${name}`);
                        }}
                      />
                    </div>
                    <textarea
                      autoFocus
                      className="character-batch-input"
                      placeholder={'@GONZALO4 (38-year-old Spanish man, very muscular, short dark hair...)\n\n@GRA5 (5-year-old Spanish daughter, caramel curls, ivory lace dress...)'}
                      value={batchText}
                      onChange={(e) => setBatchText(e.target.value)}
                    />
                    <small>Mỗi nhân vật một khối, cách nhau bằng một dòng trống. Dạng: @HANDLE (mô tả).</small>
                  </label>
                  {batch.errors.length > 0 && (
                    <div className="character-batch-errors" role="alert">
                      {batch.errors.map((error) => <div key={error}>{error}</div>)}
                    </div>
                  )}
                  {batch.entries.length > 0 && (
                    <div className="character-batch-summary">
                      <strong>{batchToCreate.length} nhân vật sẽ được thêm</strong>
                      {skippedExisting > 0 && <span>{skippedExisting} mã đã có sẽ được bỏ qua.</span>}
                      {batchToCreate.length > 0 && <p>{batchToCreate.map((entry) => entry.handle).join(' · ')}</p>}
                    </div>
                  )}
                </>
              ) : (
                <div className="character-form-grid">
                  <label className="character-form-field character-form-wide">
                    <span>Mã nhân vật</span>
                    <input autoFocus placeholder="@CONGCHUA" value={form.handle} onChange={(e) => setForm({ ...form, handle: e.target.value })} />
                    <small>Dùng mã này để gọi nhân vật trong prompt.</small>
                  </label>
                  <label className="character-form-field character-form-wide">
                    <span>Mô tả ngoại hình</span>
                    <textarea
                      placeholder="Mô tả tuổi, khuôn mặt, tóc, trang phục và đặc điểm dễ nhận biết..."
                      value={form.description}
                      onChange={(e) => setForm({ ...form, description: e.target.value })}
                    />
                    <small>Mô tả cụ thể giúp giữ nhân vật nhất quán giữa các cảnh.</small>
                  </label>
                </div>
              )}
              <footer className="character-modal-actions">
                <button type="button" onClick={() => setAddOpen(false)}>Huỷ</button>
                <button
                  className="primary"
                  type="submit"
                  disabled={addMode === 'batch' ? batch.errors.length > 0 || batchToCreate.length === 0 : !form.handle.trim()}
                >
                  {addMode === 'batch' ? `Thêm ${batchToCreate.length} nhân vật` : 'Thêm nhân vật'}
                </button>
              </footer>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
