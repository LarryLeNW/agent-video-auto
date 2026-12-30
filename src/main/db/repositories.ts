import type { SQLInputValue } from 'node:sqlite';
import type {
  Account,
  AccountInput,
  AccountStatus,
  Character,
  CharacterInput,
  FlowItem,
  FlowItemPatch,
  LibraryInput,
  LibraryItem,
  LibraryKind,
  Settings,
} from '../../shared/types';
import { normalizeHandle } from '../flow/handles';
import type { SecretBox } from '../secrets';
import { placeholders, transaction, type Db } from './database';

function updateColumns(db: Db, table: string, id: number, cols: Record<string, SQLInputValue | undefined>): void {
  const entries = Object.entries(cols).filter(([, v]) => v !== undefined) as [string, SQLInputValue][];
  if (entries.length === 0) return;
  const set = entries.map(([k]) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE ${table} SET ${set} WHERE id = ?`).run(...entries.map(([, v]) => v), id);
}

function removeIds(db: Db, table: string, ids: number[]): void {
  if (ids.length === 0) return;
  db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders(ids.length)})`).run(...ids);
}

function mustExist<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} không tồn tại`);
  return value;
}

// ---------- Settings ----------

export class SettingsRepo {
  constructor(
    private readonly db: Db,
    private readonly defaults: Settings,
  ) {}

  get(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const result: Settings = { ...this.defaults };
    for (const { key, value } of rows) {
      if (key in this.defaults) (result as unknown as Record<string, unknown>)[key] = JSON.parse(value);
    }
    return result;
  }

  update(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    );
    for (const [key, value] of Object.entries(patch)) {
      if (key in this.defaults && value !== undefined) stmt.run(key, JSON.stringify(value));
    }
    return this.get();
  }
}

// ---------- Characters ----------

interface CharacterRow {
  id: number;
  handle: string;
  description: string;
  prompt: string;
  image_path: string | null;
  approved: number;
  voice: string | null;
  job_id: number | null;
  created_at: number;
}

const toCharacter = (r: CharacterRow): Character => ({
  id: r.id,
  handle: r.handle,
  description: r.description,
  prompt: r.prompt,
  imagePath: r.image_path,
  approved: r.approved !== 0,
  voice: r.voice,
  jobId: r.job_id,
  createdAt: r.created_at,
});

export class CharactersRepo {
  constructor(private readonly db: Db) {}

  list(): Character[] {
    return (this.db.prepare('SELECT * FROM characters ORDER BY id DESC').all() as unknown as CharacterRow[]).map(
      toCharacter,
    );
  }

  get(id: number): Character | undefined {
    const row = this.db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as CharacterRow | undefined;
    return row && toCharacter(row);
  }

  getByHandles(handles: string[]): Character[] {
    if (handles.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM characters WHERE handle IN (${placeholders(handles.length)})`)
      .all(...handles) as unknown as CharacterRow[];
    return rows.map(toCharacter);
  }

  create(input: CharacterInput): Character {
    const handle = normalizeHandle(input.handle);
    try {
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO characters (handle, description, prompt, voice, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(handle, input.description ?? '', input.prompt ?? '', input.voice ?? null, Date.now());
      return mustExist(this.get(Number(lastInsertRowid)), 'Nhân vật');
    } catch (err) {
      if (String(err).includes('UNIQUE')) throw new Error(`Nhân vật ${handle} đã tồn tại`);
      throw err;
    }
  }

  update(id: number, patch: Partial<CharacterInput>): Character {
    updateColumns(this.db, 'characters', id, {
      handle: patch.handle === undefined ? undefined : normalizeHandle(patch.handle),
      description: patch.description,
      prompt: patch.prompt,
      voice: patch.voice,
    });
    return mustExist(this.get(id), 'Nhân vật');
  }

  setJob(id: number, jobId: number): void {
    updateColumns(this.db, 'characters', id, { job_id: jobId });
  }

  setImage(id: number, path: string): void {
    updateColumns(this.db, 'characters', id, { image_path: path });
  }

  setApproved(id: number, approved: boolean): Character {
    updateColumns(this.db, 'characters', id, { approved: approved ? 1 : 0 });
    return mustExist(this.get(id), 'Nhân vật');
  }

  remove(ids: number[]): void {
    removeIds(this.db, 'characters', ids);
  }
}

// ---------- Library (scripts, prompts, styles, moods) ----------

interface LibraryRow {
  id: number;
  kind: LibraryKind;
  category: string;
  name: string;
  content: string;
  created_at: number;
  updated_at: number;
}

const toLibraryItem = (r: LibraryRow): LibraryItem => ({
  id: r.id,
  kind: r.kind,
  category: r.category,
  name: r.name,
  content: r.content,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class LibraryRepo {
  constructor(private readonly db: Db) {}

  list(kind: LibraryKind): LibraryItem[] {
    const rows = this.db
      .prepare('SELECT * FROM library WHERE kind = ? ORDER BY updated_at DESC')
      .all(kind) as unknown as LibraryRow[];
    return rows.map(toLibraryItem);
  }

  get(id: number): LibraryItem | undefined {
    const row = this.db.prepare('SELECT * FROM library WHERE id = ?').get(id) as LibraryRow | undefined;
    return row && toLibraryItem(row);
  }

  save(input: LibraryInput): LibraryItem {
    const name = input.name.trim();
    if (!name) throw new Error('Tên không được để trống');
    const category = input.category?.trim();
    const now = Date.now();
    if (input.id !== undefined) {
      updateColumns(this.db, 'library', input.id, { name, category, content: input.content, updated_at: now });
      return mustExist(this.get(input.id), 'Mục thư viện');
    }
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO library (kind, category, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.kind, category ?? '', name, input.content, now, now);
    return mustExist(this.get(Number(lastInsertRowid)), 'Mục thư viện');
  }

  saveMany(inputs: LibraryInput[]): number {
    return transaction(this.db, () => {
      for (const input of inputs) this.save(input);
      return inputs.length;
    });
  }

  remove(ids: number[]): void {
    removeIds(this.db, 'library', ids);
  }
}

// ---------- Flow items ----------

interface FlowRow {
  id: number;
  project: string;
  idx: number;
  image_prompt: string;
  video_prompt: string;
  duration_sec: number;
  action: string;
  characters: string;
  image_path: string | null;
  video_path: string | null;
  upscaled_path: string | null;
  image_job_id: number | null;
  video_job_id: number | null;
  upscale_job_id: number | null;
  created_at: number;
}

const toFlowItem = (r: FlowRow): FlowItem => ({
  id: r.id,
  project: r.project,
  idx: r.idx,
  imagePrompt: r.image_prompt,
  videoPrompt: r.video_prompt,
  durationSec: r.duration_sec,
  action: r.action ?? '',
  characters: JSON.parse(r.characters) as string[],
  imagePath: r.image_path,
  videoPath: r.video_path,
  upscaledPath: r.upscaled_path,
  imageJobId: r.image_job_id,
  videoJobId: r.video_job_id,
  upscaleJobId: r.upscale_job_id,
  createdAt: r.created_at,
});

export type FlowStage = 'image' | 'video' | 'upscale';
const STAGE_COLUMNS: Record<FlowStage, { job: string; path: string }> = {
  image: { job: 'image_job_id', path: 'image_path' },
  video: { job: 'video_job_id', path: 'video_path' },
  upscale: { job: 'upscale_job_id', path: 'upscaled_path' },
};

export interface NewFlowItem {
  imagePrompt: string;
  videoPrompt: string;
  durationSec: number;
  action?: string;
  characters: string[];
}

export class FlowRepo {
  constructor(private readonly db: Db) {}

  projects(): string[] {
    const rows = this.db.prepare('SELECT project FROM flow_items GROUP BY project ORDER BY MAX(id) DESC').all() as {
      project: string;
    }[];
    return rows.map((r) => r.project);
  }

  list(project: string): FlowItem[] {
    const rows = this.db
      .prepare('SELECT * FROM flow_items WHERE project = ? ORDER BY idx')
      .all(project) as unknown as FlowRow[];
    return rows.map(toFlowItem);
  }

  get(id: number): FlowItem | undefined {
    const row = this.db.prepare('SELECT * FROM flow_items WHERE id = ?').get(id) as FlowRow | undefined;
    return row && toFlowItem(row);
  }

  getMany(ids: number[]): FlowItem[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM flow_items WHERE id IN (${placeholders(ids.length)}) ORDER BY project, idx`)
      .all(...ids) as unknown as FlowRow[];
    return rows.map(toFlowItem);
  }

  insertMany(project: string, items: NewFlowItem[]): number {
    return transaction(this.db, () => {
      const { next } = this.db
        .prepare('SELECT COALESCE(MAX(idx), 0) + 1 AS next FROM flow_items WHERE project = ?')
        .get(project) as { next: number };
      const stmt = this.db.prepare(
        `INSERT INTO flow_items (project, idx, image_prompt, video_prompt, duration_sec, action, characters, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = Date.now();
      items.forEach((it, i) =>
        stmt.run(
          project,
          next + i,
          it.imagePrompt,
          it.videoPrompt,
          it.durationSec,
          it.action ?? '',
          JSON.stringify(it.characters),
          now,
        ),
      );
      return items.length;
    });
  }

  update(id: number, patch: FlowItemPatch): FlowItem {
    updateColumns(this.db, 'flow_items', id, {
      image_prompt: patch.imagePrompt,
      video_prompt: patch.videoPrompt,
      duration_sec: patch.durationSec,
      action: patch.action,
      characters: patch.characters && JSON.stringify(patch.characters),
    });
    return mustExist(this.get(id), 'Dòng flow');
  }

  /** Attaches an image or video file loaded from disk without requiring a job id. */
  setMedia(id: number, stage: FlowStage, path: string): void {
    const col = STAGE_COLUMNS[stage].path;
    this.db.prepare(`UPDATE flow_items SET ${col} = ? WHERE id = ?`).run(path, id);
  }

  /** Renames a project (updates every row belonging to `oldName`). */
  renameProject(oldName: string, newName: string): number {
    const target = newName.trim();
    if (!target) throw new Error('Tên dự án không được để trống');
    if (oldName === target) return this.list(oldName).length;
    const { changes } = this.db.prepare('UPDATE flow_items SET project = ? WHERE project = ?').run(target, oldName);
    return Number(changes);
  }

  setJob(id: number, stage: FlowStage, jobId: number): void {
    updateColumns(this.db, 'flow_items', id, { [STAGE_COLUMNS[stage].job]: jobId });
  }

  /** Stores a result only if `jobId` is still the item's current job for that stage. */
  setResult(id: number, stage: FlowStage, jobId: number, path: string): boolean {
    const { job, path: col } = STAGE_COLUMNS[stage];
    const { changes } = this.db
      .prepare(`UPDATE flow_items SET ${col} = ? WHERE id = ? AND ${job} = ?`)
      .run(path, id, jobId);
    return Number(changes) > 0;
  }

  remove(ids: number[]): void {
    removeIds(this.db, 'flow_items', ids);
  }
}

// ---------- Accounts ----------

interface AccountRow {
  id: number;
  provider_id: string;
  label: string;
  secret: string | null;
  status: AccountStatus;
  cooldown_until: number | null;
  max_concurrent: number;
  last_error: string | null;
  last_used_at: number | null;
  created_at: number;
}

/** Main-process only: includes the decrypted secret. */
export type AccountRecord = Account & { secret: string | null };

export class AccountsRepo {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretBox,
  ) {}

  private toView(r: AccountRow): Account {
    return {
      id: r.id,
      providerId: r.provider_id,
      label: r.label,
      status: r.status,
      cooldownUntil: r.cooldown_until,
      maxConcurrent: r.max_concurrent,
      lastError: r.last_error,
      lastUsedAt: r.last_used_at,
      hasSecret: r.secret !== null,
      createdAt: r.created_at,
    };
  }

  private toRecord(r: AccountRow): AccountRecord {
    let secret: string | null = null;
    if (r.secret !== null) {
      try {
        secret = this.secrets.decrypt(r.secret);
      } catch {
        secret = null; // e.g. the DB was copied to another Windows user: re-enter the key
      }
    }
    return { ...this.toView(r), secret };
  }

  list(): Account[] {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY provider_id, id').all() as unknown as AccountRow[];
    return rows.map((r) => this.toView(r));
  }

  /** Accounts that may be used now or after a cooldown. */
  listUsable(providerId: string): AccountRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM accounts WHERE provider_id = ? AND status IN ('active', 'cooldown') ORDER BY id`)
      .all(providerId) as unknown as AccountRow[];
    return rows.map((r) => this.toRecord(r));
  }

  get(id: number): AccountRecord | undefined {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
    return row && this.toRecord(row);
  }

  view(id: number): Account {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
    return this.toView(mustExist(row, 'Tài khoản'));
  }

  create(input: AccountInput): Account {
    const label = input.label.trim();
    if (!label) throw new Error('Tên tài khoản không được để trống');
    const secret = input.secret?.trim() ? this.secrets.encrypt(input.secret.trim()) : null;
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO accounts (provider_id, label, secret, max_concurrent, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.providerId, label, secret, Math.max(1, input.maxConcurrent ?? 1), Date.now());
    return this.view(Number(lastInsertRowid));
  }

  setStatus(id: number, status: AccountStatus, extra: { cooldownUntil?: number | null; lastError?: string | null } = {}): void {
    updateColumns(this.db, 'accounts', id, {
      status,
      cooldown_until: status === 'cooldown' ? (extra.cooldownUntil ?? null) : null,
      last_error: extra.lastError,
    });
  }

  touch(id: number, at: number): void {
    updateColumns(this.db, 'accounts', id, { last_used_at: at });
  }

  remove(ids: number[]): void {
    removeIds(this.db, 'accounts', ids);
  }
}

// ---------- Meta (one-off flags such as "defaults seeded") ----------

export class MetaRepo {
  constructor(private readonly db: Db) {}

  get(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  set(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  delete(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }
}
