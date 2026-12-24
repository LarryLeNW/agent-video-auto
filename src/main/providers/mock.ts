import type { MediaKind } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest, GenerationProvider, RemoteAsset } from './types';

interface MockTicket {
  startedAt: number;
  prompt: string;
  aspectRatio: GenerateRequest['aspectRatio'];
}

/**
 * Offline provider for building the UI and testing the queue without spending credit.
 * The remote id encodes the ticket, so a job survives an app restart and resumes polling.
 * Prompt markers: "[reject]" fails at submit (content policy), "[fail]" fails at the end (server error, retried).
 */
export function createMockProvider(
  media: MediaKind,
  opts: { durationMs?: number; pollIntervalMs?: number } = {},
): GenerationProvider {
  const durationMs = opts.durationMs ?? (media === 'image' ? 3_000 : 8_000);
  return {
    info: {
      id: `mock-${media}`,
      label: `Mock ${media === 'image' ? 'ảnh' : 'video'} (offline, để test)`,
      media,
      requiresAccount: false,
      implemented: true,
      aspectRatios: ['16:9', '9:16', '1:1'],
      durations: media === 'video' ? [4, 6, 8] : undefined,
      imageToVideo: media === 'video',
    },
    pollIntervalMs: opts.pollIntervalMs ?? 500,

    async submit(req) {
      if (req.prompt.includes('[reject]')) throw new AppError('content_policy', 'Mock: prompt bị từ chối');
      const ticket: MockTicket = { startedAt: Date.now(), prompt: req.prompt, aspectRatio: req.aspectRatio };
      return { type: 'pending', remoteId: Buffer.from(JSON.stringify(ticket)).toString('base64url') };
    },

    async poll(remoteId) {
      const ticket = JSON.parse(Buffer.from(remoteId, 'base64url').toString()) as MockTicket;
      const elapsed = Date.now() - ticket.startedAt;
      if (elapsed < durationMs) return { type: 'pending', progress: elapsed / durationMs };
      if (ticket.prompt.includes('[fail]')) throw new AppError('server', 'Mock: lỗi server giả lập');
      return { type: 'done', assets: [media === 'image' ? svgAsset(ticket) : textAsset(ticket)] };
    },
  };
}

const SIZES = { '16:9': [1600, 900], '9:16': [900, 1600], '1:1': [1200, 1200] } as const;

function svgAsset(t: MockTicket): RemoteAsset {
  const [w, h] = SIZES[t.aspectRatio];
  const escape = (s: string) => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const lines = (t.prompt.match(/.{1,48}(\s|$)/g) ?? [t.prompt]).slice(0, 8);
  const text = lines
    .map((line, i) => `<text x="60" y="${160 + i * 56}" font-size="40" fill="#cfd8e3">${escape(line.trim())}</text>`)
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<rect width="100%" height="100%" fill="#1d2633"/><text x="60" y="90" font-size="48" fill="#5aa9ff">MOCK IMAGE</text>${text}</svg>`;
  return { data: Buffer.from(svg), ext: 'svg' };
}

function textAsset(t: MockTicket): RemoteAsset {
  return { data: Buffer.from(`MOCK VIDEO (${t.aspectRatio})\n\n${t.prompt}\n`), ext: 'txt' };
}
