import type { ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import { createFlowProvider, type FlowRunner } from './flow';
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
 * Images and videos come from Google Flow only, driven in the account's app window (`flow` is null outside
 * Electron: the Flow providers are then listed but fail their jobs). The mock providers are for testing.
 */
export function createDefaultRegistry(flow: FlowRunner | null = null): ProviderRegistry {
  return new ProviderRegistry()
    .register(createFlowProvider('image', flow))
    .register(createFlowProvider('video', flow))
    .register(createMockProvider('image'))
    .register(createMockProvider('video'));
}
