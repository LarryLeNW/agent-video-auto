import type { SQLInputValue } from 'node:sqlite';
import type { Job, JobKind, JobSpec, JobStatus, JobTarget } from '../../shared/types';
import { placeholders, type Db } from '../db/database';

export interface NewJob {
  spec: JobSpec;
  target?: JobTarget | null;
  maxAttempts?: number;
}

export type JobPatch = Partial<
  Pick<Job, 'status' | 'checkpoint' | 'outputs' | 'progress' | 'message' | 'error' | 'attempts' | 'notBefore'>
>;

interface JobRow {
  id: number;
  kind: JobKind;
  status: JobStatus;
  input: string;
  target: string | null;
  checkpoint: string | null;
  outputs: string;
  progress: number;
  message: string | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  not_before: number;
  created_at: number;
  updated_at: number;
}

const json = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));

function toJob(r: JobRow): Job {
  return {
    id: r.id,
    kind: r.kind,
    input: JSON.parse(r.input),
    status: r.status,
    target: json<JobTarget>(r.target),
    checkpoint: json<Record<string, unknown>>(r.checkpoint),
    outputs: JSON.parse(r.outputs) as string[],
    progress: r.progress,
    message: r.message,
    error: r.error,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    notBefore: r.not_before,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  } as Job;
}

const COLUMNS: Record<keyof JobPatch, string> = {
  status: 'status',
  checkpoint: 'checkpoint',
  outputs: 'outputs',
  progress: 'progress',
  message: 'message',
  error: 'error',
  attempts: 'attempts',
  notBefore: 'not_before',
};

function encode(key: keyof JobPatch, value: unknown): SQLInputValue {
  if (key === 'checkpoint' || key === 'outputs') return value === null ? null : JSON.stringify(value);
  return value as SQLInputValue;
}

export class JobStore {
  constructor(private readonly db: Db) {}

  insert(job: NewJob): Job {
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO jobs (kind, status, input, target, max_attempts, created_at, updated_at)
         VALUES (?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        job.spec.kind,
        JSON.stringify(job.spec.input),
        job.target ? JSON.stringify(job.target) : null,
        Math.max(1, job.maxAttempts ?? 3),
        now,
        now,
      );
    return this.mustGet(Number(lastInsertRowid));
  }

  get(id: number): Job | undefined {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row && toJob(row);
  }

  update(id: number, patch: JobPatch): Job {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined) as [keyof JobPatch, unknown][];
    const set = [...entries.map(([k]) => `${COLUMNS[k]} = ?`), 'updated_at = ?'].join(', ');
    this.db
      .prepare(`UPDATE jobs SET ${set} WHERE id = ?`)
      .run(...entries.map(([k, v]) => encode(k, v)), Date.now(), id);
    return this.mustGet(id);
  }

  /** Oldest queued job whose backoff has passed, skipping kinds that are at their concurrency limit. */
  nextRunnable(now: number, skipKinds: JobKind[] = []): Job | undefined {
    const kindFilter = skipKinds.length ? `AND kind NOT IN (${placeholders(skipKinds.length)})` : '';
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE status = 'queued' AND not_before <= ? ${kindFilter} ORDER BY id LIMIT 1`)
      .get(now, ...skipKinds) as JobRow | undefined;
    return row && toJob(row);
  }

  listByStatus(statuses: readonly JobStatus[]): Job[] {
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE status IN (${placeholders(statuses.length)}) ORDER BY id`)
      .all(...statuses) as unknown as JobRow[];
    return rows.map(toJob);
  }

  list(limit = 1000): Job[] {
    const rows = this.db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT ?').all(limit) as unknown as JobRow[];
    return rows.map(toJob);
  }

  deleteFinished(): number {
    const { changes } = this.db.prepare(`DELETE FROM jobs WHERE status IN ('done', 'failed', 'cancelled')`).run();
    return Number(changes);
  }

  private mustGet(id: number): Job {
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} không tồn tại`);
    return job;
  }
}
