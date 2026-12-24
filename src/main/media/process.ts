import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { AppError } from '../errors';

export interface RunOptions {
  cwd?: string;
  signal?: AbortSignal;
  onStdoutLine?(line: string): void;
  onStderrLine?(line: string): void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURE = 64 * 1024;
const keepTail = (s: string) => (s.length > MAX_CAPTURE ? s.slice(-MAX_CAPTURE) : s);

/** Spawns a process, streaming lines; aborting the signal kills it. Never throws on a non-zero exit. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, signal: opts.signal, windowsHide: true });
    let stdout = '';
    let stderr = '';
    createInterface({ input: child.stdout }).on('line', (line) => {
      stdout = keepTail(`${stdout}${line}\n`);
      opts.onStdoutLine?.(line);
    });
    createInterface({ input: child.stderr }).on('line', (line) => {
      stderr = keepTail(`${stderr}${line}\n`);
      opts.onStderrLine?.(line);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'ENOENT'
          ? new AppError('tool_missing', `Không tìm thấy "${cmd}". Cài đặt hoặc sửa đường dẫn trong tab Cài đặt.`)
          : err,
      );
    });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export async function runChecked(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const result = await run(cmd, args, opts);
  if (result.code !== 0) {
    const tail = result.stderr.trim().split('\n').slice(-4).join(' | ');
    throw new AppError('tool_failed', `${basename(cmd)} lỗi (exit ${result.code}): ${tail}`);
  }
  return result;
}
