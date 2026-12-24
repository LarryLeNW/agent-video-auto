import { EventEmitter } from 'node:events';
import type { Entity } from '../../shared/ipc';
import type { ProviderInfo, Settings, UpscaleOptions } from '../../shared/types';
import { AccountPool } from '../accounts/pool';
import { openDatabase } from '../db/database';
import { AccountsRepo, CharactersRepo, FlowRepo, LibraryRepo, MetaRepo, SettingsRepo } from '../db/repositories';
import { JobEngine, type EngineOptions, type TaskHandler } from '../jobs/engine';
import { JobStore } from '../jobs/store';
import { createGenerateTask } from '../jobs/tasks/generate';
import { createTextTask } from '../jobs/tasks/text';
import { createUpscaleTask } from '../jobs/tasks/upscale';
import { seedDefaults } from '../library/defaults';
import { getTextLlm, TEXT_PROVIDER_INFOS } from '../llm/registry';
import { scanVideos } from '../media/scan';
import { extractLastFrame, MediaTools, toolPaths } from '../media/tools';
import { createDefaultRegistry, type ProviderRegistry } from '../providers/registry';
import type { SecretBox } from '../secrets';
import { CharacterService } from './characters';
import { FlowService } from './flow';

export interface AppServicesOptions {
  dbFile: string;
  defaults: Settings;
  secrets: SecretBox;
  providers?: ProviderRegistry;
  fetch?: typeof fetch;
  /** Replaces the text task (tests). */
  textTask?: TaskHandler<'text'>;
}

const clampInt = (v: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(v) || min));

function engineOptions(s: Settings): Partial<EngineOptions> {
  return {
    concurrency: clampInt(s.concurrency, 1, 50),
    startDelayMs: Math.max(0, s.startDelayMs || 0),
    kindLimits: { upscale: clampInt(s.upscaleConcurrency, 1, 8) },
  };
}

/** Wires everything together. No Electron imports here, so it also runs under plain Node (tests, CLI). */
export function createAppServices(opts: AppServicesOptions) {
  const db = openDatabase(opts.dbFile);
  const settings = new SettingsRepo(db, opts.defaults);
  const repos = {
    characters: new CharactersRepo(db),
    library: new LibraryRepo(db),
    flow: new FlowRepo(db),
    accounts: new AccountsRepo(db, opts.secrets),
    meta: new MetaRepo(db),
  };
  seedDefaults(repos.library, repos.meta);
  const events = new EventEmitter<{ changed: [Entity] }>();
  const changed = (entity: Entity) => events.emit('changed', entity);

  const providers = opts.providers ?? createDefaultRegistry();
  const pool = new AccountPool(repos.accounts, () => changed('accounts'));
  const media = new MediaTools(() => toolPaths(settings.get()));
  const jobs = new JobStore(db);
  const engine = new JobEngine(
    jobs,
    {
      generate: createGenerateTask({
        providers,
        pool,
        fetch: opts.fetch,
        extractLastFrame: (video, out, signal) => extractLastFrame(media.paths().ffmpeg, video, out, signal),
      }),
      upscale: createUpscaleTask(media),
      text: opts.textTask ?? createTextTask({ pool, fetch: opts.fetch }),
    },
    engineOptions(settings.get()),
  );

  const characters = new CharacterService(repos.characters, repos.library, engine, () => settings.get());
  const flow = new FlowService(repos.flow, repos.library, repos.characters, engine, () => settings.get());

  engine.on('finished', (job) => {
    if (characters.onJobFinished(job)) changed('characters');
    if (flow.onJobFinished(job)) changed('flow');
  });

  return {
    db,
    settings,
    repos,
    providers,
    pool,
    media,
    jobs,
    engine,
    characters,
    flow,
    events,
    changed,

    providerInfos(): ProviderInfo[] {
      return [...providers.list(), ...TEXT_PROVIDER_INFOS];
    },

    /** Models the provider's first usable API key can call (for the Settings datalist). */
    async textModels(providerId: string): Promise<string[]> {
      const llm = getTextLlm(providerId);
      const account = repos.accounts.listUsable(llm.info.id).find((a) => a.secret !== null);
      if (!account) throw new Error(`Chưa có API key cho ${llm.info.label} (thêm ở tab Tài khoản)`);
      return llm.listModels({ secret: account.secret, signal: AbortSignal.timeout(20_000), fetch: opts.fetch ?? fetch });
    },

    updateSettings(patch: Partial<Settings>): Settings {
      const next = settings.update(patch);
      engine.setOptions(engineOptions(next));
      media.invalidate();
      changed('settings');
      return next;
    },

    scanVideos,

    enqueueUpscale(files: { sourcePath: string; outputPath: string }[], options: UpscaleOptions) {
      return files.map((f) =>
        engine.enqueue({ spec: { kind: 'upscale', input: { ...options, ...f } }, maxAttempts: 1 }),
      );
    },

    async close(): Promise<void> {
      await engine.shutdown();
      db.close();
    },
  };
}

export type AppServices = ReturnType<typeof createAppServices>;
