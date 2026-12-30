import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/** Append-only: never edit a migration that has shipped, add a new one. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE characters (
    id          INTEGER PRIMARY KEY,
    handle      TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    prompt      TEXT NOT NULL DEFAULT '',
    image_path  TEXT,
    voice       TEXT,
    job_id      INTEGER,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE library (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('script', 'prompt')),
    name       TEXT NOT NULL,
    content    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE flow_items (
    id             INTEGER PRIMARY KEY,
    project        TEXT NOT NULL,
    idx            INTEGER NOT NULL,
    image_prompt   TEXT NOT NULL DEFAULT '',
    video_prompt   TEXT NOT NULL DEFAULT '',
    duration_sec   INTEGER NOT NULL DEFAULT 8,
    characters     TEXT NOT NULL DEFAULT '[]',
    image_path     TEXT,
    video_path     TEXT,
    upscaled_path  TEXT,
    image_job_id   INTEGER,
    video_job_id   INTEGER,
    upscale_job_id INTEGER,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX flow_items_project ON flow_items (project, idx);

  CREATE TABLE accounts (
    id             INTEGER PRIMARY KEY,
    provider_id    TEXT NOT NULL,
    label          TEXT NOT NULL,
    secret         TEXT,
    status         TEXT NOT NULL DEFAULT 'active',
    cooldown_until INTEGER,
    max_concurrent INTEGER NOT NULL DEFAULT 1,
    last_error     TEXT,
    last_used_at   INTEGER,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX accounts_provider ON accounts (provider_id, status);

  CREATE TABLE jobs (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL,
    status       TEXT NOT NULL,
    input        TEXT NOT NULL,
    target       TEXT,
    checkpoint   TEXT,
    outputs      TEXT NOT NULL DEFAULT '[]',
    progress     REAL NOT NULL DEFAULT 0,
    message      TEXT,
    error        TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    not_before   INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX jobs_runnable ON jobs (status, not_before, id);
  `,
  // v2: styles, moods and prompt types in the library; script writing runs; one-off flags.
  `
  CREATE TABLE library_v2 (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('script', 'prompt', 'style', 'mood')),
    category   TEXT NOT NULL DEFAULT '',
    name       TEXT NOT NULL,
    content    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO library_v2 (id, kind, name, content, created_at, updated_at)
    SELECT id, kind, name, content, created_at, updated_at FROM library;
  DROP TABLE library;
  ALTER TABLE library_v2 RENAME TO library;
  CREATE INDEX library_kind ON library (kind, updated_at);

  CREATE TABLE script_runs (
    id             INTEGER PRIMARY KEY,
    name           TEXT NOT NULL,
    input          TEXT NOT NULL,
    status         TEXT NOT NULL,
    error          TEXT,
    outline        TEXT,
    parts          TEXT NOT NULL DEFAULT '[]',
    part_outputs   TEXT NOT NULL DEFAULT '[]',
    part_job_ids   TEXT NOT NULL DEFAULT '[]',
    outline_job_id INTEGER,
    script_id      INTEGER,
    scene_count    INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  );

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v3: action tag per Flow row (e.g. "Veo", "Seedance") for script-to-video routing/filtering.
  `
  ALTER TABLE flow_items ADD COLUMN action TEXT NOT NULL DEFAULT '';
  `,
  // v4: explicit character image review state, independent from generation jobs.
  `
  ALTER TABLE characters ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
  `,
];

export function openDatabase(file: string): Db {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** "?, ?, ?" for an IN (...) clause. */
export function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}
