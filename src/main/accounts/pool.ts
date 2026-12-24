import type { AccountRecord, AccountsRepo } from '../db/repositories';
import { AppError, DeferError } from '../errors';

export interface Lease {
  readonly account: AccountRecord;
  release(): void;
}

const QUOTA_COOLDOWN_MS = 60 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

/**
 * Hands out provider accounts (API keys) to jobs: least-busy, then least-recently-used first,
 * never more than an account's maxConcurrent. Errors reported back move accounts to cooldown or dead.
 * In-use counts live in memory: after a restart every account starts free.
 */
export class AccountPool {
  private readonly inUse = new Map<number, number>();

  constructor(
    private readonly repo: AccountsRepo,
    private readonly onChange: () => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  tryAcquire(providerId: string): Lease | null {
    const now = this.now();
    const [best] = this.repo
      .listUsable(providerId)
      .filter((a) => a.secret !== null)
      .filter((a) => a.status === 'active' || (a.cooldownUntil ?? 0) <= now)
      .filter((a) => this.count(a.id) < a.maxConcurrent)
      .sort((a, b) => this.count(a.id) - this.count(b.id) || (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
    return best ? this.lease(best, now) : null;
  }

  /** Re-attach to the account that owns a remote job (to resume polling), ignoring its concurrency cap. */
  leaseById(id: number): Lease | null {
    const account = this.repo.get(id);
    if (!account || account.secret === null || account.status === 'dead' || account.status === 'disabled') return null;
    return this.lease(account, this.now());
  }

  /** True if some account could serve this provider now or after its cooldown. */
  hasUsable(providerId: string): boolean {
    return this.repo.listUsable(providerId).some((a) => a.secret !== null);
  }

  reportError(accountId: number, err: AppError): void {
    const now = this.now();
    switch (err.code) {
      case 'rate_limited':
        this.repo.setStatus(accountId, 'cooldown', {
          cooldownUntil: now + (err.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS),
          lastError: err.message,
        });
        break;
      case 'quota':
        this.repo.setStatus(accountId, 'cooldown', { cooldownUntil: now + QUOTA_COOLDOWN_MS, lastError: err.message });
        break;
      case 'auth':
        this.repo.setStatus(accountId, 'dead', { lastError: err.message });
        break;
      default:
        return;
    }
    this.onChange();
  }

  private lease(account: AccountRecord, now: number): Lease {
    if (account.status === 'cooldown') {
      this.repo.setStatus(account.id, 'active', { lastError: null });
      this.onChange();
    }
    this.inUse.set(account.id, this.count(account.id) + 1);
    this.repo.touch(account.id, now);
    let released = false;
    return {
      account,
      release: () => {
        if (released) return;
        released = true;
        this.inUse.set(account.id, Math.max(0, this.count(account.id) - 1));
      },
    };
  }

  private count(id: number): number {
    return this.inUse.get(id) ?? 0;
  }
}

/**
 * Lease for a job: the preferred account (the one that owns a remote job) if it is still usable, else the best free one.
 * No free account: the job waits in the queue (DeferError). No usable account at all: the job fails.
 */
export function acquireLease(pool: AccountPool, providerId: string, preferredId?: number, label = providerId): Lease {
  const lease = (preferredId !== undefined ? pool.leaseById(preferredId) : null) ?? pool.tryAcquire(providerId);
  if (lease) return lease;
  if (!pool.hasUsable(providerId)) {
    throw new AppError('no_account', `Chưa có tài khoản dùng được cho ${label} (thêm, bật lại hoặc đăng nhập lại ở tab Tài khoản)`);
  }
  throw new DeferError(3_000, 'Đang chờ tài khoản rảnh');
}
