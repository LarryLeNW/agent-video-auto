import { useState } from 'react';
import { FLOW_ACCOUNT_PROVIDER, type Account, type AccountStatus, type ProviderInfo } from '../../../shared/types';
import { invoke, useAction, useData } from '../api';
import { fmtTime, useSelection } from '../components';

const STATUS: Record<AccountStatus, string> = {
  active: 'Hoạt động',
  cooldown: 'Tạm nghỉ',
  dead: 'Hỏng (DIE)',
  disabled: 'Đã tắt',
};

export function AccountsPage() {
  const { data: accounts = [] } = useData(() => invoke('accounts:list'), [], ['accounts']);
  const flow = accounts.filter((a) => a.providerId === FLOW_ACCOUNT_PROVIDER);
  const keys = accounts.filter((a) => a.providerId !== FLOW_ACCOUNT_PROVIDER);
  return (
    <div className="page scroll">
      <FlowAccounts accounts={flow} />
      <KeyAccounts accounts={keys} />
    </div>
  );
}

function ToggleButton({ account }: { account: Account }) {
  const act = useAction();
  return (
    <button
      className="small"
      onClick={(e) => {
        e.stopPropagation();
        void act(() => invoke('accounts:setStatus', account.id, account.status === 'active' ? 'disabled' : 'active'));
      }}
    >
      {account.status === 'active' ? 'Tắt' : account.status === 'disabled' ? 'Bật' : 'Kích hoạt lại'}
    </button>
  );
}

// ---------- Google Flow ----------

function FlowAccounts({ accounts }: { accounts: Account[] }) {
  const act = useAction();
  const sel = useSelection(accounts.map((a) => a.id));
  const [label, setLabel] = useState('');
  // Re-checked whenever an account changes (window opened, navigated in Flow, closed, signed out).
  const ids = accounts.map((a) => a.id).join();
  const { data: statuses, reload } = useData(
    () => Promise.all(accounts.map(async (a) => [a.id, await invoke('flowAuth:status', a.id)] as const)).then((e) => new Map(e)),
    [ids],
    ['accounts'],
  );

  const add = () =>
    act(async () => {
      const account = await invoke('flowAuth:add', label.trim() || `Flow ${accounts.length + 1}`);
      setLabel('');
      await invoke('flowAuth:open', account.id);
    }, 'Đã mở cửa sổ Flow: đăng nhập Google trong cửa sổ đó');

  return (
    <section className="panel">
      <header>
        <h2>Tài khoản Google Flow</h2>
        <span className="pill">{accounts.length}</span>
        <span className="grow" />
        <input placeholder="Tên gợi nhớ (vd: Flow chính)" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="primary" onClick={add}>
          + Thêm và đăng nhập
        </button>
        <button onClick={reload}>Kiểm tra lại</button>
        <button
          className="danger"
          disabled={!sel.selected.length}
          onClick={() => act(() => invoke('accounts:remove', sel.selected), 'Đã xoá tài khoản và cookie đăng nhập')}
        >
          Xoá ({sel.selected.length})
        </button>
      </header>
      <p className="hint">
        Mỗi tài khoản có một trình duyệt riêng (cookie riêng) trong app. Bạn tự đăng nhập Google trong cửa sổ Flow; app không
        thấy và không lưu mật khẩu. Hoặc bấm <b>Nhập cookie</b> để nạp phiên đã đăng nhập từ trình duyệt khác (file
        cookie.json). Cookie đó là phiên Google của bạn — giữ kín như mật khẩu. "Đăng xuất" hoặc "Xoá" sẽ xoá cookie của
        trình duyệt đó.
      </p>
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>Tên</th>
              <th>Đăng nhập</th>
              <th>Trạng thái</th>
              <th>Luồng</th>
              <th>Dùng lần cuối</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => {
              const s = statuses?.get(a.id);
              return (
                <tr key={a.id} className={sel.has(a.id) ? 'selected' : ''} onClick={() => sel.toggle(a.id)}>
                  <td className="check">
                    <input type="checkbox" checked={sel.has(a.id)} readOnly />
                  </td>
                  <td>{a.label}</td>
                  <td>
                    {!s ? (
                      <span className="dim">Đang kiểm tra...</span>
                    ) : s.loggedIn ? (
                      <span className="badge done" title={s.email ?? ''}>
                        {s.name ?? s.email ?? 'Đã đăng nhập'}
                        {s.name && s.email ? ` · ${s.email}` : ''}
                      </span>
                    ) : (
                      <span className={`badge ${s.error ? 'failed' : 'queued'}`} title={s.error ?? ''}>
                        {s.error ? 'Không kiểm tra được' : 'Chưa đăng nhập'}
                      </span>
                    )}
                    {s?.windowOpen && <span className="dim small"> · cửa sổ đang mở</span>}
                  </td>
                  <td>
                    <span className={`badge acc-${a.status}`}>{STATUS[a.status]}</span>
                  </td>
                  <td>{a.maxConcurrent}</td>
                  <td className="dim">{fmtTime(a.lastUsedAt)}</td>
                  <td className="actions">
                    <button
                      className="primary small"
                      onClick={(e) => {
                        e.stopPropagation();
                        void act(() => invoke('flowAuth:open', a.id));
                      }}
                    >
                      {s?.loggedIn ? 'Mở Flow' : 'Đăng nhập'}
                    </button>{' '}
                    <button
                      className="small"
                      title="Nạp cookie đã xuất từ trình duyệt (file cookie.json)"
                      onClick={(e) => {
                        e.stopPropagation();
                        void act(
                          () => invoke('flowAuth:importCookies', a.id),
                          (r) => (!r ? 'Chưa chọn file' : r.signedIn ? `Đã nạp ${r.imported} cookie, tài khoản đã đăng nhập` : `Đã nạp ${r.imported} cookie nhưng thiếu cookie đăng nhập`),
                        ).then(() => reload());
                      }}
                    >
                      Nhập cookie
                    </button>{' '}
                    {s?.loggedIn && (
                      <button
                        className="small"
                        onClick={(e) => {
                          e.stopPropagation();
                          void act(() => invoke('flowAuth:signOut', a.id), 'Đã đăng xuất và xoá cookie');
                        }}
                      >
                        Đăng xuất
                      </button>
                    )}{' '}
                    <ToggleButton account={a} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {accounts.length === 0 && <p className="empty-note">Chưa có tài khoản Flow. Bấm "Thêm và đăng nhập".</p>}
      </div>
    </section>
  );
}

// ---------- API keys, one section per provider (Claude / OpenAI), like the Flow block ----------

function KeyAccounts({ accounts }: { accounts: Account[] }) {
  const { data: providers = [] } = useData(() => invoke('providers:list'), []);
  const keyed = providers.filter((p) => p.requiresAccount && !p.accountProvider);
  // An account whose provider is no longer listed still needs somewhere to appear.
  const orphans = accounts.filter((a) => !keyed.some((p) => p.id === a.providerId));
  return (
    <>
      {keyed.map((p) => (
        <ProviderKeys key={p.id} provider={p} accounts={accounts.filter((a) => a.providerId === p.id)} />
      ))}
      {orphans.length > 0 && (
        <ProviderKeys provider={{ id: '', label: 'Provider khác' } as ProviderInfo} accounts={orphans} readOnly />
      )}
    </>
  );
}

const KEY_HINT: Record<string, string> = {
  'claude-text': 'Lấy key ở console.anthropic.com. Dùng model Claude để tạo nhân vật từ văn bản.',
  'openai-text': 'Lấy key ở platform.openai.com/api-keys. Dùng model GPT để tạo nhân vật từ văn bản.',
  'openrouter-text':
    'Lấy key MIỄN PHÍ ở openrouter.ai/keys (đăng ký bằng Google rồi bấm Create Key). Chọn model đuôi ":free" ở tab Cài đặt để tạo nhân vật từ văn bản không mất tiền.',
};

function ProviderKeys({ provider, accounts, readOnly }: { provider: ProviderInfo; accounts: Account[]; readOnly?: boolean }) {
  const act = useAction();
  const sel = useSelection(accounts.map((a) => a.id));
  const [form, setForm] = useState({ label: '', secret: '', maxConcurrent: 1 });

  const add = () =>
    act(async () => {
      await invoke('accounts:create', { providerId: provider.id, ...form });
      setForm({ label: '', secret: '', maxConcurrent: form.maxConcurrent });
    }, `Đã thêm key ${provider.label}`);

  return (
    <section className="panel">
      <header>
        <h2>{provider.label}</h2>
        <span className="pill">{accounts.length}</span>
        <span className="grow" />
        {!readOnly && (
          <>
            <input placeholder="Tên gợi nhớ (vd: Key chính)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
            <input
              type="password"
              placeholder='API key, hoặc {"apiKey":"...","baseUrl":"..."}'
              value={form.secret}
              onChange={(e) => setForm({ ...form, secret: e.target.value })}
              style={{ flex: 2 }}
            />
            <label className="inline">
              Luồng
              <input
                type="number"
                min={1}
                value={form.maxConcurrent}
                onChange={(e) => setForm({ ...form, maxConcurrent: Math.max(1, Number(e.target.value) || 1) })}
                style={{ width: 56 }}
              />
            </label>
            <button className="primary" disabled={!form.label.trim() || !form.secret.trim()} onClick={add}>
              + Thêm key
            </button>
          </>
        )}
        <button className="danger" disabled={!sel.selected.length} onClick={() => act(() => invoke('accounts:remove', sel.selected), 'Đã xoá key')}>
          Xoá ({sel.selected.length})
        </button>
      </header>
      {KEY_HINT[provider.id] && <p className="hint">{KEY_HINT[provider.id]} Key được mã hoá bằng DPAPI của Windows, không gửi về giao diện.</p>}

      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th className="check">
                <input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} />
              </th>
              <th>Tên</th>
              <th>Trạng thái</th>
              <th>Nghỉ đến</th>
              <th>Luồng</th>
              <th>Dùng lần cuối</th>
              <th>Lỗi gần nhất</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id} className={sel.has(a.id) ? 'selected' : ''} onClick={() => sel.toggle(a.id)}>
                <td className="check">
                  <input type="checkbox" checked={sel.has(a.id)} readOnly />
                </td>
                <td>{a.label}</td>
                <td>
                  <span className={`badge acc-${a.status}`}>{STATUS[a.status]}</span>
                </td>
                <td className="dim">{a.status === 'cooldown' ? fmtTime(a.cooldownUntil) : ''}</td>
                <td>{a.maxConcurrent}</td>
                <td className="dim">{fmtTime(a.lastUsedAt)}</td>
                <td className="clip red" title={a.lastError ?? ''}>
                  {a.lastError}
                </td>
                <td>
                  <ToggleButton account={a} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {accounts.length === 0 && <p className="empty-note">Chưa có key {provider.label}.</p>}
      </div>
    </section>
  );
}
