import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACTIVE_STATUSES, type Job, type JobKind, type JobOf, type JobStatus } from '../../shared/types';
import { DeferError, toAppError } from '../errors';
import type { JobPatch, JobStore, NewJob } from './store';

/** What a task can do to its own job while it runs. */
export interface TaskContext {
  readonly signal: AbortSignal;
  setStatus(status: 'running' | 'polling' | 'downloading', message?: string): void;
  progress(value: number, message?: string): void;
  /** Persist resume data (e.g. a remote job id); null clears it. */
  checkpoint(data: Record<string, unknown> | null): void;
  /** Abortable sleep. */
  sleep(ms: number): Promise<void>;
}

export interface TaskResult {
  outputs: string[];
}

export type TaskHandler<K extends JobKind = JobKind> = (job: JobOf<K>, ctx: TaskContext) => Promise<TaskResult>;
export type TaskHandlers = { [K in JobKind]: TaskHandler<K> };

export interface EngineOptions {
  /** Jobs running at once, all kinds together. */
  concurrency: number;
  /** Minimum gap between two job starts. */
  startDelayMs: number;
  /** Per-kind caps on top of `concurrency`, e.g. { upscale: 1 } for GPU work. */
  kindLimits: Partial<Record<JobKind, number>>;
  /** Wait before retrying after the n-th failed attempt (n starts at 1). */
  backoffMs: (attempt: number) => number;
  /** How often to look for jobs whose backoff has passed. */
  tickMs: number;
}

const DEFAULTS: EngineOptions = {
  concurrency: 3,
  startDelayMs: 0,
  kindLimits: {},
  backoffMs: (n) => Math.min(60_000, 5_000 * 2 ** (n - 1)),
  tickMs: 1_000,
};

interface Running {
  kind: JobKind;
  controller: AbortController;
  done: Promise<void>;
}

interface EngineEvents {
  /** Any change to a job: progress, status, ... */
  job: [Job];
  /** A job reached done, failed or cancelled. */
  finished: [Job];
}

/**
 * Persistent job queue. Every feature (character images, flow images/videos, upscale) is a job;
 * features differ only in their task handler.
 *
 *   queued ──▶ running ──▶ polling ──▶ downloading ──▶ done
 *     ▲           │            │             │
 *     └─ retry ◀──┴────────────┴─────────────┴──▶ failed / cancelled
 */
export class JobEngine extends EventEmitter<EngineEvents> {
  private opts: EngineOptions;
  private readonly running = new Map<number, Running>();
  private lastStartAt = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private pumpScheduled = false;
  private started = false;
  private shuttingDown = false;

  constructor(
    private readonly store: JobStore,
    private readonly handlers: TaskHandlers,
    opts: Partial<EngineOptions> = {},
  ) {
    super();
    this.opts = { ...DEFAULTS, ...opts };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // Jobs in flight when the app last stopped go back to the queue; their checkpoint lets the task resume.
    for (const job of this.store.listByStatus(ACTIVE_STATUSES)) {
      this.save(job.id, { status: 'queued', message: 'Tiếp tục sau khi khởi động lại' });
    }
    this.tickTimer = setInterval(() => this.pump(), this.opts.tickMs);
    this.pump();
  }

  /** Stops starting jobs and aborts running ones, leaving them resumable on next start. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    const pending = [...this.running.values()];
    for (const r of pending) r.controller.abort();
    await Promise.allSettled(pending.map((r) => r.done));
  }

  setOptions(patch: Partial<EngineOptions>): void {
    this.opts = { ...this.opts, ...patch };
    this.schedulePump();
  }

  enqueue(job: NewJob): Job {
    const created = this.store.insert(job);
    this.emit('job', created);
    this.schedulePump();
    return created;
  }

  cancel(ids: number[]): void {
    for (const id of ids) {
      const running = this.running.get(id);
      if (running) {
        running.controller.abort(); // status is set once the task settles
        continue;
      }
      if (this.store.get(id)?.status === 'queued') {
        this.emit('finished', this.save(id, { status: 'cancelled', message: 'Đã huỷ' }));
      }
    }
  }

  retry(ids: number[]): void {
    for (const id of ids) {
      const job = this.store.get(id);
      if (job?.status !== 'failed' && job?.status !== 'cancelled') continue;
      this.save(id, { status: 'queued', attempts: 0, progress: 0, error: null, message: null, notBefore: 0 });
    }
    this.schedulePump();
  }

  isRunning(id: number): boolean {
    return this.running.has(id);
  }

  /** Undefined if the job no longer exists (cleared from the queue). */
  jobStatus(id: number): JobStatus | undefined {
    return this.store.get(id)?.status;
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (!this.started || this.shuttingDown) return;
    while (this.running.size < this.opts.concurrency) {
      const now = Date.now();
      const wait = this.lastStartAt + this.opts.startDelayMs - now;
      if (wait > 0) {
        this.wakeIn(wait);
        return;
      }
      const job = this.store.nextRunnable(now, this.kindsAtLimit());
      if (!job) return;
      this.lastStartAt = now;
      this.launch(job);
    }
  }

  private wakeIn(ms: number): void {
    if (this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.pump();
    }, ms);
  }

  private kindsAtLimit(): JobKind[] {
    const counts = new Map<JobKind, number>();
    for (const r of this.running.values()) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
    return (Object.entries(this.opts.kindLimits) as [JobKind, number][])
      .filter(([kind, limit]) => (counts.get(kind) ?? 0) >= limit)
      .map(([kind]) => kind);
  }

  private launch(queued: Job): void {
    const controller = new AbortController();
    const job = this.save(queued.id, { status: 'running', message: null });
    const entry: Running = { kind: job.kind, controller, done: Promise.resolve() };
    this.running.set(job.id, entry);
    entry.done = this.execute(job, controller.signal).finally(() => {
      this.running.delete(job.id);
      this.schedulePump();
    });
  }

  private async execute(job: Job, signal: AbortSignal): Promise<void> {
    try {
      const handler = this.handlers[job.kind] as TaskHandler;
      const result = await handler(job as JobOf<JobKind>, this.context(job.id, signal));
      const done = this.save(job.id, { status: 'done', progress: 1, outputs: result.outputs, message: null, error: null });
      this.emit('finished', done);
    } catch (err) {
      this.fail(job, err, signal);
    }
  }

  private fail(job: Job, err: unknown, signal: AbortSignal): void {
    if (signal.aborted) {
      if (this.shuttingDown) return; // left active on purpose: resumed on next start
      this.emit('finished', this.save(job.id, { status: 'cancelled', message: 'Đã huỷ' }));
      return;
    }
    if (err instanceof DeferError) {
      this.save(job.id, { status: 'queued', notBefore: Date.now() + err.delayMs, message: err.message });
      return;
    }
    const error = toAppError(err);
    const attempts = job.attempts + 1;
    if (error.retryable && attempts < job.maxAttempts) {
      const delay = error.retryAfterMs ?? this.opts.backoffMs(attempts);
      this.save(job.id, {
        status: 'queued',
        attempts,
        notBefore: Date.now() + delay,
        error: error.message,
        message: `Thử lại lần ${attempts + 1}/${job.maxAttempts} sau ${Math.ceil(delay / 1000)}s`,
      });
      return;
    }
    this.emit('finished', this.save(job.id, { status: 'failed', attempts, error: error.message, message: null }));
  }

  private context(id: number, signal: AbortSignal): TaskContext {
    return {
      signal,
      setStatus: (status, message) => {
        if (!signal.aborted) this.save(id, { status, message: message ?? null });
      },
      progress: (value, message) => {
        if (!signal.aborted) this.save(id, { progress: Math.min(1, Math.max(0, value)), message });
      },
      checkpoint: (data) => {
        this.store.update(id, { checkpoint: data });
      },
      sleep: (ms) => sleep(ms, undefined, { signal }),
    };
  }

  private save(id: number, patch: JobPatch): Job {
    const job = this.store.update(id, patch);
    this.emit('job', job);
    return job;
  }
}
