import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { acquireLease, type AccountPool } from '../../accounts/pool';
import { AppError } from '../../errors';
import { getTextLlm } from '../../llm/registry';
import { checkTextFormat } from '../../scripts/format';
import type { TaskHandler } from '../engine';

/** Long scripts take a few minutes to write. */
const TIMEOUT_MS = 6 * 60_000;

export interface TextTaskDeps {
  pool: AccountPool;
  fetch?: typeof fetch;
}

/** One LLM call (Claude/OpenAI/OpenRouter); the reply is checked against the format and saved to input.outputPath. */
export function createTextTask(deps: TextTaskDeps): TaskHandler<'text'> {
  const http = deps.fetch ?? fetch;

  return async (job, ctx) => {
    const { input } = job;
    const llm = getTextLlm(input.providerId);
    const lease = acquireLease(deps.pool, llm.info.id, undefined, llm.info.label);
    try {
      ctx.setStatus('running', `${llm.info.label} đang viết (${lease.account.label})`);
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      const reply = await llm.generate(
        { model: input.model || llm.defaultModel, prompt: input.prompt, json: input.format !== 'text', video: input.video },
        { secret: lease.account.secret, signal, fetch: http },
      );
      const text = checkTextFormat(input.format, reply);
      await mkdir(dirname(input.outputPath), { recursive: true });
      await writeFile(input.outputPath, text, 'utf8');
      return { outputs: [input.outputPath] };
    } catch (err) {
      if (err instanceof AppError) {
        deps.pool.reportError(lease.account.id, err);
        // The account sits out its Retry-After; the job retries soon, on another key if there is one.
        if (err.retryAfterMs !== undefined) throw new AppError(err.code, err.message);
      }
      throw err;
    } finally {
      lease.release();
    }
  };
}
