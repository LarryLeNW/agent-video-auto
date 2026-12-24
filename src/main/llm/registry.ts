import type { ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import { claudeLlm } from './anthropic';
import { openaiLlm } from './openai';
import { openrouterLlm } from './openrouter';
import type { TextLlm } from './types';

/** All text (LLM) providers, in the order they appear in the UI. */
export const TEXT_LLMS: TextLlm[] = [claudeLlm, openaiLlm, openrouterLlm];

export const TEXT_PROVIDER_INFOS: ProviderInfo[] = TEXT_LLMS.map((l) => l.info);

export function getTextLlm(providerId: string): TextLlm {
  const llm = TEXT_LLMS.find((l) => l.info.id === providerId);
  if (!llm) throw new AppError('bad_request', `Không có provider AI chữ "${providerId}"`);
  return llm;
}

/** The chosen provider's info, falling back to the first when the id is unknown (e.g. an old setting). */
export function textLlmOrDefault(providerId: string | undefined): TextLlm {
  return TEXT_LLMS.find((l) => l.info.id === providerId) ?? TEXT_LLMS[0];
}
