import { useState } from 'react';
import { CHATGPT_ACCOUNT_PROVIDER, FLOW_ACCOUNT_PROVIDER, GEMINI_ACCOUNT_PROVIDER, type Account, type AccountStatus, type ProviderInfo } from '../../../shared/types';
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
  const chatgpt = accounts.filter((a) => a.providerId === CHATGPT_ACCOUNT_PROVIDER);
  const gemini = accounts.filter((a) => a.providerId === GEMINI_ACCOUNT_PROVIDER);
  const keys = accounts.filter((a) => a.providerId !== FLOW_ACCOUNT_PROVIDER && a.providerId !== CHATGPT_ACCOUNT_PROVIDER && a.providerId !== GEMINI_ACCOUNT_PROVIDER);
  return (
    <div className="page scroll">
      <FlowAccounts accounts={flow} />
      <ChatGPTAccounts accounts={chatgpt} />
      <GeminiAccounts accounts={gemini} />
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

// ---------- Gemini browser profiles ----------

function GeminiAccounts({ accounts }: { accounts: Account[] }) {
  const act = useAction();
  const sel = useSelection(accounts.map((a) => a.id));
  const [label, setLabel] = useState('');
  const ids = accounts.map((a) => a.id).join();
  const { data: statuses, reload } = useData(
    () => Promise.all(accounts.map(async (a) => [a.id, await invoke('geminiAuth:status', a.id)] as const)).then((e) => new Map(e)),
    [ids],
    ['accounts'],
  );
  const add = () =>
    act(async () => {
      const account = await invoke('geminiAuth:add', label.trim() || `Gemini ${accounts.length + 1}`);
      setLabel('');
      await invoke('geminiAuth:open', account.id);
    }, 'Đã mở cửa sổ Gemini: đăng nhập Google trong cửa sổ đó');

  return (
    <section className="panel">
      <header>
        <h2>Tài khoản Gemini</h2>
        <span className="pill">{accounts.length}</span>
        <span className="grow" />
        <input placeholder="Tên gợi nhớ (vd: Gemini chính)" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="primary" onClick={add}>+ Thêm và đăng nhập</button>
        <button onClick={reload}>Kiểm tra lại</button>
        <button className="danger" disabled={!sel.selected.length} onClick={() => act(() => invoke('accounts:remove', sel.selected), 'Đã xoá tài khoản và cookie đăng nhập')}>
          Xoá ({sel.selected.length})
        </button>
      </header>
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th className="check"><input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} /></th>
              <th>Tên</th><th>Đăng nhập</th><th>Trạng thái</th><th>Luồng</th><th>Dùng lần cuối</th><th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => {
              const status = statuses?.get(account.id);
              return (
                <tr key={account.id} className={sel.has(account.id) ? 'selected' : ''} onClick={() => sel.toggle(account.id)}>
                  <td className="check"><input type="checkbox" checked={sel.has(account.id)} readOnly /></td>
                  <td>{account.label}</td>
                  <td>
                    {!status ? <span className="dim">Đang kiểm tra...</span> : status.loggedIn ? <span className="badge done">Đã đăng nhập</span> :
                      <span className={`badge ${status.error ? 'failed' : 'queued'}`} title={status.error ?? ''}>{status.error ? 'Không kiểm tra được' : 'Chưa đăng nhập'}</span>}
                    {status?.windowOpen && <span className="dim small"> · cửa sổ đang mở</span>}
                  </td>
                  <td><span className={`badge acc-${account.status}`}>{STATUS[account.status]}</span></td>
                  <td>{account.maxConcurrent}</td>
                  <td className="dim">{fmtTime(account.lastUsedAt)}</td>
                  <td className="actions">
                    <button className="primary small" onClick={(event) => { event.stopPropagation(); void act(() => invoke('geminiAuth:open', account.id)); }}>
                      {status?.loggedIn ? 'Mở Gemini' : 'Đăng nhập'}
                    </button>{' '}
                    <button
                      className="small"
                      title="Nạp cookie Google từ file cookie.json đã xuất từ trình duyệt"
                      onClick={(event) => {
                        event.stopPropagation();
                        void act(
                          () => invoke('geminiAuth:importCookies', account.id),
                          (result) => !result ? 'Chưa chọn file' : result.signedIn ? `Đã nạp ${result.imported} cookie, tài khoản đã đăng nhập` : `Đã nạp ${result.imported} cookie nhưng thiếu cookie đăng nhập`,
                        ).then(() => reload());
                      }}
                    >Nhập cookie</button>{' '}
                    {status?.loggedIn && <button className="small" onClick={(event) => { event.stopPropagation(); void act(() => invoke('geminiAuth:signOut', account.id), 'Đã đăng xuất và xoá cookie'); }}>Đăng xuất</button>}{' '}
                    <ToggleButton account={account} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {accounts.length === 0 && <p className="empty-note">Chưa có tài khoản Gemini. Bấm “Thêm và đăng nhập”.</p>}
      </div>
    </section>
  );
}

// ---------- ChatGPT browser profiles ----------

function ChatGPTAccounts({ accounts }: { accounts: Account[] }) {
  const act = useAction();
  const sel = useSelection(accounts.map((a) => a.id));
  const [label, setLabel] = useState('');
  const ids = accounts.map((a) => a.id).join();
  const { data: statuses, reload } = useData(
    () => Promise.all(accounts.map(async (a) => [a.id, await invoke('chatgptAuth:status', a.id)] as const)).then((e) => new Map(e)),
    [ids],
    ['accounts'],
  );
  const add = () =>
    act(async () => {
      const account = await invoke('chatgptAuth:add', label.trim() || `ChatGPT ${accounts.length + 1}`);
      setLabel('');
      await invoke('chatgptAuth:open', account.id);
    }, 'Đã mở cửa sổ ChatGPT: đăng nhập OpenAI trong cửa sổ đó');

  return (
    <section className="panel">
      <header>
        <h2>Tài khoản ChatGPT</h2>
        <span className="pill">{accounts.length}</span>
        <span className="grow" />
        <input placeholder="Tên gợi nhớ (vd: ChatGPT chính)" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="primary" onClick={add}>+ Thêm và đăng nhập</button>
        <button onClick={reload}>Kiểm tra lại</button>
        <button className="danger" disabled={!sel.selected.length} onClick={() => act(() => invoke('accounts:remove', sel.selected), 'Đã xoá tài khoản và cookie đăng nhập')}>
          Xoá ({sel.selected.length})
        </button>
      </header>
      <div className="table-wrap compact">
        <table>
          <thead>
            <tr>
              <th className="check"><input type="checkbox" checked={sel.allChecked} onChange={sel.toggleAll} /></th>
              <th>Tên</th><th>Đăng nhập</th><th>Trạng thái</th><th>Luồng</th><th>Dùng lần cuối</th><th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => {
              const status = statuses?.get(account.id);
              return (
                <tr key={account.id} className={sel.has(account.id) ? 'selected' : ''} onClick={() => sel.toggle(account.id)}>
                  <td className="check"><input type="checkbox" checked={sel.has(account.id)} readOnly /></td>
                  <td>{account.label}</td>
                  <td>
                    {!status ? <span className="dim">Đang kiểm tra...</span> : status.loggedIn ? <span className="badge done">Đã đăng nhập</span> :
                      <span className={`badge ${status.error ? 'failed' : 'queued'}`} title={status.error ?? ''}>{status.error ? 'Không kiểm tra được' : 'Chưa đăng nhập'}</span>}
                    {status?.windowOpen && <span className="dim small"> · cửa sổ đang mở</span>}
                  </td>
                  <td><span className={`badge acc-${account.status}`}>{STATUS[account.status]}</span></td>
                  <td>{account.maxConcurrent}</td>
                  <td className="dim">{fmtTime(account.lastUsedAt)}</td>
                  <td className="actions">
                    <button className="primary small" onClick={(event) => { event.stopPropagation(); void act(() => invoke('chatgptAuth:open', account.id)); }}>
                      {status?.loggedIn ? 'Mở ChatGPT' : 'Đăng nhập'}
                    </button>{' '}
                    <button
                      className="small"
                      title="Nạp cookie ChatGPT/OpenAI từ file cookie.json đã xuất từ trình duyệt"
                      onClick={(event) => {
                        event.stopPropagation();
                        void act(
                          () => invoke('chatgptAuth:importCookies', account.id),
                          (result) => !result ? 'Chưa chọn file' : result.signedIn ? `Đã nạp ${result.imported} cookie, tài khoản đã đăng nhập` : `Đã nạp ${result.imported} cookie nhưng thiếu cookie đăng nhập`,
                        ).then(() => reload());
                      }}
                    >
                      Nhập cookie
                    </button>{' '}
                    {status?.loggedIn && <button className="small" onClick={(event) => { event.stopPropagation(); void act(() => invoke('chatgptAuth:signOut', account.id), 'Đã đăng xuất và xoá cookie'); }}>Đăng xuất</button>}{' '}
                    <ToggleButton account={account} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {accounts.length === 0 && <p className="empty-note">Chưa có tài khoản ChatGPT. Bấm “Thêm và đăng nhập”.</p>}
      </div>
    </section>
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
  const hiddenProviderIds = new Set(['claude-text', 'openai-text', 'openrouter-text']);
  const visibleAccounts = accounts.filter((account) => !hiddenProviderIds.has(account.providerId));
  const keyed = providers.filter((p) => p.requiresAccount && !p.accountProvider && !hiddenProviderIds.has(p.id));
  // An account whose provider is no longer listed still needs somewhere to appear.
  const orphans = visibleAccounts.filter((a) => !keyed.some((p) => p.id === a.providerId));
  return (
    <>
      {keyed.map((p) => (
        <ProviderKeys key={p.id} provider={p} accounts={visibleAccounts.filter((a) => a.providerId === p.id)} />
      ))}
      {orphans.length > 0 && (
        <ProviderKeys provider={{ id: '', label: 'Provider khác' } as ProviderInfo} accounts={orphans} readOnly />
      )}
    </>
  );
}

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
