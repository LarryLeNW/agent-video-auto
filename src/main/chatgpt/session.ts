import { randomUUID } from 'node:crypto';

export const CHATGPT_URL = 'https://chatgpt.com/';
export const CHATGPT_HOST = 'chatgpt.com';

/** A random persistent Electron partition stores only this ChatGPT profile's cookies and browser storage. */
export function newChatGPTSecret(): string {
  return JSON.stringify({ partition: `persist:chatgpt-${randomUUID()}` });
}

export function chatGPTPartition(secret: string | null): string {
  try {
    const partition = (JSON.parse(secret ?? '') as { partition?: unknown }).partition;
    if (typeof partition === 'string' && /^persist:chatgpt-[\w-]+$/.test(partition)) return partition;
  } catch {
    // fall through
  }
  throw new Error('Tài khoản ChatGPT hỏng (thiếu phân vùng trình duyệt): xoá và thêm lại');
}

export function isChatGPTUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value);
    return protocol === 'https:' && /(^|\.)(chatgpt\.com|openai\.com|oaiusercontent\.com|openaiusercontent\.com)$/.test(hostname);
  } catch {
    return false;
  }
}

/** Accept cookies for the ChatGPT and OpenAI authentication domains only. */
export function isChatGPTCookieDomain(domain: string): boolean {
  const host = domain.replace(/^\./, '').toLowerCase();
  return /(^|\.)(chatgpt\.com|openai\.com)$/.test(host);
}
