import { randomUUID } from 'node:crypto';

export const GEMINI_URL = 'https://gemini.google.com/app';
export const GEMINI_HOST = 'gemini.google.com';

/** A dedicated persistent Google browser partition for each Gemini account. */
export function newGeminiSecret(): string {
  return JSON.stringify({ partition: `persist:gemini-${randomUUID()}` });
}

export function geminiPartition(secret: string | null): string {
  try {
    const partition = (JSON.parse(secret ?? '') as { partition?: unknown }).partition;
    if (typeof partition === 'string' && /^persist:gemini-[\w-]+$/.test(partition)) return partition;
  } catch {
    // fall through
  }
  throw new Error('Tài khoản Gemini hỏng (thiếu phân vùng trình duyệt): xoá và thêm lại');
}
