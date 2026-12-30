import { useMemo, useState, type ReactNode } from 'react';
import { PROMPT_TYPES, TEMPLATE_VARS, type LibraryItem, type LibraryKind, type PromptType } from '../../../shared/types';
import { invoke, useAction, useData } from '../api';
import { fmtTime, useSelection } from '../components';

const TEXT: Record<LibraryKind, { title: string; editor: string; namePh: string; contentPh: string; category?: string }> = {
  script: {
    title: 'Danh sách kịch bản',
    editor: 'Kịch bản',
    namePh: 'Ví dụ: La campana scene001-020',
    contentPh: 'Dán object JSON có Title và Steps vào đây',
  },
  prompt: {
    title: 'Danh sách mẫu prompt',
    editor: 'Mẫu prompt',
    namePh: 'Ví dụ: Viết cảnh v2',
    contentPh: 'Nội dung prompt, dùng {{IDEA}}, {{STYLE}}, {{CHARACTERS}}... (xem bảng biến bên dưới)',
    category: 'Dùng cho bước',
  },
  style: {
    title: 'Phong cách hình ảnh',
    editor: 'Phong cách',
    namePh: 'Ví dụ: Hoạt hình 3D',
    contentPh: 'Từ khoá phong cách bằng tiếng Anh, ví dụ: stylized 3D animation, soft global illumination...',
    category: 'Nhóm',
  },
  mood: {
    title: 'Mood (không khí)',
    editor: 'Mood',
    namePh: 'Ví dụ: Căng thẳng hồi hộp',
    contentPh: 'Từ khoá không khí, nhịp, ánh sáng: tense suspense, low-key light, slow push-in...',
    category: 'Nhóm',
  },
};

const EMPTY = { id: undefined as number | undefined, name: '', content: '', category: '' };
const categoryLabel = (kind: LibraryKind, category: string) =>
  kind === 'prompt' ? (PROMPT_TYPES[category as PromptType] ?? 'Chưa phân loại') : category;

export function LibraryPage(props: { kind: LibraryKind; onImported?: (project: string) => void; kindSwitch?: ReactNode }) {
  const { kind } = props;
  const { data: items = [] } = useData(() => invoke('library:list', kind), [kind], ['library']);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((i) => `${i.name} ${i.category} ${i.content}`.toLowerCase().includes(q)) : items;
  }, [items, query]);
  const sel = useSelection(shown.map((i) => i.id));
  const act = useAction();
  const [draft, setDraft] = useState(EMPTY);
  const isScript = kind === 'script';
  const t = TEXT[kind];
  const groups = useMemo(() => [...new Set(items.map((i) => i.category).filter(Boolean))], [items]);

  const edit = (item: LibraryItem) => setDraft({ id: item.id, name: item.name, content: item.content, category: item.category });
  const save = () =>
    act(async () => {
      const saved = await invoke('library:save', { ...draft, kind });
      setDraft({ id: saved.id, name: saved.name, content: saved.content, category: saved.category });
    }, 'Đã lưu');

  const toFlow = (item: LibraryItem) =>
    act(async () => {
      const result = await invoke('flow:importScript', item.id);
      props.onImported?.(result.project);
      return result;
    }, (r) => `Đã thêm ${r.count} dòng vào flow "${r.project}"`);

  const importFiles = () =>
    act(() => invoke('library:import', kind), (r) => (r ? `Đã nhập ${r.count} mục` : 'Đã huỷ'));

  return (
    <div className={`page split ${isScript ? 'script-library-page' : ''}`}>
      <section className={`panel ${isScript ? 'script-library-list' : ''}`}>
        <header className={isScript ? 'script-library-heading' : ''}>
          <div className="library-heading-copy">
            <h2>{t.title}</h2>
            {isScript && <p>Quản lý kịch bản và nạp nhanh vào Flow.</p>}
          </div>
          <span className="pill">{items.length}</span>
          {props.kindSwitch}
          <span className="grow" />
          <button className="primary small" onClick={importFiles} title="Nhập file .json hoặc .txt (nhiều file cùng lúc)">
            + Nhập file
          </button>
        </header>
        <div className={`row library-search-row ${isScript ? 'script-library-search' : ''}`}>
          <input placeholder="Tìm theo tên, nhóm, nội dung..." value={query} onChange={(e) => setQuery(e.target.value)} />
          <label className="inline">
            <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} /> Chọn tất cả
          </label>
        </div>
        <div className="list">
          {shown.length === 0 && (
            <div className="library-empty-state">
              <span className="library-empty-icon">{isScript ? 'JSON' : '—'}</span>
              <strong>{items.length === 0 ? `Chưa có ${t.editor.toLowerCase()} nào` : 'Không tìm thấy kết quả'}</strong>
              <p>{items.length === 0 ? 'Nhập file để thêm vào thư viện, hoặc tạo mới ở khung bên cạnh.' : 'Thử từ khoá khác hoặc xoá nội dung tìm kiếm.'}</p>
            </div>
          )}
          {shown.map((item) => (
            <div key={item.id} className={`list-item ${draft.id === item.id ? 'active' : ''}`} onClick={() => edit(item)}>
              <input
                type="checkbox"
                checked={sel.has(item.id)}
                onClick={(e) => e.stopPropagation()}
                onChange={() => sel.toggle(item.id)}
              />
              <div className="grow">
                <div className="title">
                  {item.name} {t.category && <span className="badge cat">{categoryLabel(kind, item.category)}</span>}
                </div>
                <div className="preview">{item.content.slice(0, 140)}</div>
                {isScript && <div className="script-created-at">Ngày tạo: {fmtTime(item.createdAt)}</div>}
              </div>
              {!isScript && <span className="dim small">{fmtTime(item.updatedAt)}</span>}
              {kind === 'script' && (
                <button
                  className="success small"
                  onClick={(e) => {
                    e.stopPropagation();
                    void toFlow(item);
                  }}
                >
                  Chuyển Flow →
                </button>
              )}
            </div>
          ))}
        </div>
        <footer className={isScript ? 'script-library-footer' : ''}>
          <button
            className="danger"
            disabled={!sel.selected.length}
            onClick={() => act(() => invoke('library:remove', sel.selected))}
          >
            Xoá đã chọn ({sel.selected.length})
          </button>
        </footer>
      </section>

      <section className={`panel ${isScript ? 'script-library-editor' : ''}`}>
        <header className={isScript ? 'script-editor-heading' : ''}>
          <div>
            <h2>{draft.id ? `Sửa ${t.editor.toLowerCase()}` : `Tạo ${t.editor.toLowerCase()} mới`}</h2>
            {isScript && <span>{draft.id ? 'Chỉnh sửa nội dung kịch bản' : 'Tạo mục mới trong thư viện'}</span>}
          </div>
          <button className="small" onClick={() => setDraft(EMPTY)}>{isScript ? '+ Kịch bản mới' : '+ Tạo mới'}</button>
        </header>
        <div className="row">
          <label className="field grow">
            <span>Tên</span>
            <input value={draft.name} placeholder={t.namePh} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          {kind === 'prompt' && (
            <label className="field">
              <span>{t.category}</span>
              <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
                <option value="">Chưa phân loại</option>
                {Object.entries(PROMPT_TYPES).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(kind === 'style' || kind === 'mood') && (
            <label className="field">
              <span>{t.category}</span>
              <input list={`groups-${kind}`} value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
              <datalist id={`groups-${kind}`}>
                {groups.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </label>
          )}
        </div>
        <label className={`field grow ${isScript ? 'script-content-field' : ''}`}>
          <span>{isScript ? 'JSON kịch bản' : 'Nội dung'}</span>
          {isScript && <small className="script-json-help">Dán một object JSON hoàn chỉnh. Dùng Title để đặt tên và Steps để chứa các cảnh.</small>}
          <textarea
            className={isScript ? 'script-json-editor' : ''}
            value={draft.content}
            placeholder={t.contentPh}
            spellCheck={!isScript}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          />
        </label>
        {kind === 'prompt' && (
          <details className="help">
            <summary>Biến dùng trong mẫu prompt</summary>
            <table>
              <tbody>
                {Object.entries(TEMPLATE_VARS).map(([name, label]) => (
                  <tr key={name}>
                    <td className="mono">{`{{${name}}}`}</td>
                    <td>{label}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="hint">Mẫu không có biến nào (ví dụ mẫu nhập từ tool khác) sẽ được nối thêm phần INPUT chứa các giá trị trên.</p>
          </details>
        )}
        <footer className={isScript ? 'script-editor-footer' : ''}>
          <span>{isScript ? (draft.id ? 'Các thay đổi chưa lưu' : 'Kịch bản sẽ xuất hiện trong danh sách bên trái') : ''}</span>
          <button className="primary" disabled={!draft.name.trim()} onClick={save}>
            {isScript ? (draft.id ? 'Lưu thay đổi' : 'Lưu kịch bản') : (draft.id ? 'Lưu' : 'Lưu mới')}
          </button>
        </footer>
      </section>
    </div>
  );
}
