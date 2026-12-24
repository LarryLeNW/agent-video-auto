import type { TextFormat } from '../../shared/types';
import { AppError } from '../errors';
import { parseScript } from '../flow/script-parser';
import { parseJsonReply } from '../util/json';
import { extractCharacters } from './outline';

/**
 * Checks a model reply against the format the job asked for and returns the text to save
 * (pretty-printed JSON for the JSON formats). A reply that does not fit throws a retryable error,
 * so the engine asks again instead of passing a broken result on.
 */
export function checkTextFormat(format: TextFormat, reply: string): string {
  if (format === 'text') return reply.trim();
  let data: unknown;
  try {
    data = parseJsonReply(reply);
  } catch (err) {
    throw new AppError('server', `AI trả về ${(err as Error).message}`);
  }
  const pretty = JSON.stringify(data, null, 2);
  if (format === 'scenes') {
    try {
      parseScript(pretty);
    } catch (err) {
      throw new AppError('server', `AI trả về kịch bản không đọc được: ${(err as Error).message}`);
    }
  }
  if (format === 'characters' && extractCharacters(data).length === 0) {
    throw new AppError('server', 'AI không trả về nhân vật nào (cần mảng "characters" có "name")');
  }
  return pretty;
}
