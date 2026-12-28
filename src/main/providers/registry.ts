import type { ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import { createFlowProvider, type FlowRunner } from './flow';
import { createChatGPTImageProvider, type ChatGPTRunner } from './chatgpt';
import { createGeminiImageProvider, type GeminiRunner } from './gemini';
import { createMockProvider } from './mock';
import type { GenerationProvider } from './types';

export class ProviderRegistry {
  private readonly providers = new Map<string, GenerationProvider>();

  register(provider: GenerationProvider): this {
    if (this.providers.has(provider.info.id)) throw new Error(`Provider "${provider.info.id}" đã đăng ký`);
    this.providers.set(provider.info.id, provider);
    return this;
  }

  get(id: string): GenerationProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new AppError('bad_request', `Không có provider "${id}"`);
    return provider;
  }

  list(): ProviderInfo[] {
    return [...this.providers.values()].map((p) => p.info);
  }
}

/**
 * Google Flow handles images and videos, and ChatGPT handles images, through their account browser windows.
 * The mock providers are for offline UI and queue work.
 */
export function createDefaultRegistry(
  flow: FlowRunner | null = null,
  chatgpt: ChatGPTRunner | null = null,
  gemini: GeminiRunner | null = null,
): ProviderRegistry {
  return new ProviderRegistry()
    .register(createFlowProvider('image', flow))
    .register(createFlowProvider('video', flow))
    .register(createChatGPTImageProvider(chatgpt))
    .register(createGeminiImageProvider(gemini))
    .register(createMockProvider('image'))
    .register(createMockProvider('video'));
}
