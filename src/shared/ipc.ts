// IPC contract between renderer and main. Adding a channel: add it to ApiHandlers and to the
// CHANNELS object below; main's handler map then fails to compile until it is implemented.
import type {
  Account,
  AccountInput,
  ChatGPTLoginStatus,
  ChatGPTImportResult,
  GeminiImportResult,
  GeminiLoginStatus,
  Character,
  CharacterInput,
  FlowImportResult,
  FlowItem,
  FlowItemPatch,
  FlowMediaLoadResult,
  GenerateOptions,
  ImageOptions,
  Job,
  LibraryInput,
  LibraryItem,
  LibraryKind,
  ProviderInfo,
  FlowLoginStatus,
  ScanOptions,
  Settings,
  ToolReport,
  UpscaleOptions,
  VideoFile,
  VideoOptions,
} from './types';

export interface ApiHandlers {
  'settings:get'(): Settings;
  'settings:update'(patch: Partial<Settings>): Settings;
  'providers:list'(): ProviderInfo[];

  'characters:list'(): Character[];
  'characters:create'(input: CharacterInput): Character;
  'characters:update'(id: number, patch: Partial<CharacterInput>): Character;
  'characters:setApproved'(id: number, approved: boolean): Character;
  'characters:importImage'(id: number): Character | null;
  'characters:remove'(ids: number[]): void;
  'characters:generate'(ids: number[], opts: GenerateOptions): Job[];
  /** Asks the text AI (Claude/OpenAI) to write characters from free text; added when the job finishes. */
  'characters:fromText'(text: string, promptId: number): Job;

  'library:list'(kind: LibraryKind): LibraryItem[];
  'library:save'(item: LibraryInput): LibraryItem;
  'library:remove'(ids: number[]): void;
  /** Opens a file picker and imports .json/.txt files. Null if the picker was cancelled. */
  'library:import'(kind: LibraryKind): { count: number } | null;

  'llm:models'(providerId: string): string[];

  'flow:projects'(): string[];
  'flow:list'(project: string): FlowItem[];
  'flow:importScript'(scriptId: number, project?: string): { project: string; count: number };
  'flow:renameProject'(oldName: string, newName: string): { project: string; count: number };
  /** Picks a folder and attaches numbered images/videos to matching rows by STT. Null if cancelled. */
  'flow:loadMediaFromDir'(project: string, dir?: string): FlowMediaLoadResult | null;
  'flow:update'(id: number, patch: FlowItemPatch): FlowItem;
  'flow:remove'(ids: number[]): void;
  'flow:generateImages'(ids: number[], opts: ImageOptions): Job[];
  'flow:generateVideos'(ids: number[], opts: VideoOptions): Job[];

  'accounts:list'(): Account[];
  'accounts:create'(input: AccountInput): Account;
  'accounts:setStatus'(id: number, status: 'active' | 'disabled'): Account;
  'accounts:remove'(ids: number[]): void;

  /** Google Flow accounts: a browser profile the user signs in to by hand in the app's Flow window. */
  'flowAuth:add'(label: string): Account;
  'flowAuth:open'(id: number): void;
  'flowAuth:status'(id: number): FlowLoginStatus;
  /** Loads a sign-in the user exported elsewhere (a cookie.json) into the profile. null = no file chosen. */
  'flowAuth:importCookies'(id: number): FlowImportResult | null;
  /** Closes the window and deletes the profile's cookies. */
  'flowAuth:signOut'(id: number): void;

  /** ChatGPT image-generation profiles: the user signs in inside the app's ChatGPT window. */
  'chatgptAuth:add'(label: string): Account;
  'chatgptAuth:open'(id: number): void;
  'chatgptAuth:status'(id: number): ChatGPTLoginStatus;
  'chatgptAuth:importCookies'(id: number): ChatGPTImportResult | null;
  'chatgptAuth:signOut'(id: number): void;

  /** Gemini image-generation profiles: signed-in Google browser profiles. */
  'geminiAuth:add'(label: string): Account;
  'geminiAuth:open'(id: number): void;
  'geminiAuth:status'(id: number): GeminiLoginStatus;
  'geminiAuth:importCookies'(id: number): GeminiImportResult | null;
  'geminiAuth:signOut'(id: number): void;

  'jobs:list'(): Job[];
  'jobs:cancel'(ids: number[]): void;
  'jobs:retry'(ids: number[]): void;
  'jobs:clearFinished'(): number;

  'upscale:scan'(opts: ScanOptions): VideoFile[];
  'upscale:enqueue'(files: { sourcePath: string; outputPath: string }[], opts: UpscaleOptions): Job[];
  'upscale:checkTools'(): ToolReport;

  'dialog:pickFolder'(): string | null;
}

export type Channel = keyof ApiHandlers;

const channelMap = {
  'settings:get': true,
  'settings:update': true,
  'providers:list': true,
  'characters:list': true,
  'characters:create': true,
  'characters:update': true,
  'characters:setApproved': true,
  'characters:importImage': true,
  'characters:remove': true,
  'characters:generate': true,
  'characters:fromText': true,
  'library:list': true,
  'library:save': true,
  'library:remove': true,
  'library:import': true,
  'llm:models': true,
  'flow:projects': true,
  'flow:list': true,
  'flow:importScript': true,
  'flow:renameProject': true,
  'flow:loadMediaFromDir': true,
  'flow:update': true,
  'flow:remove': true,
  'flow:generateImages': true,
  'flow:generateVideos': true,
  'accounts:list': true,
  'accounts:create': true,
  'accounts:setStatus': true,
  'accounts:remove': true,
  'flowAuth:add': true,
  'flowAuth:open': true,
  'flowAuth:status': true,
  'flowAuth:importCookies': true,
  'flowAuth:signOut': true,
  'chatgptAuth:add': true,
  'chatgptAuth:open': true,
  'chatgptAuth:status': true,
  'chatgptAuth:importCookies': true,
  'chatgptAuth:signOut': true,
  'geminiAuth:add': true,
  'geminiAuth:open': true,
  'geminiAuth:status': true,
  'geminiAuth:importCookies': true,
  'geminiAuth:signOut': true,
  'jobs:list': true,
  'jobs:cancel': true,
  'jobs:retry': true,
  'jobs:clearFinished': true,
  'upscale:scan': true,
  'upscale:enqueue': true,
  'upscale:checkTools': true,
  'dialog:pickFolder': true,
} satisfies Record<Channel, true>;

export const CHANNELS: ReadonlySet<string> = new Set(Object.keys(channelMap));

export type Entity = 'characters' | 'library' | 'flow' | 'accounts' | 'settings' | 'jobs';
export type AppEvent = { type: 'jobs'; jobs: Job[] } | { type: 'changed'; entity: Entity };
export const EVENT_CHANNEL = 'app:event';

export type Invoke = <C extends Channel>(
  channel: C,
  ...args: Parameters<ApiHandlers[C]>
) => Promise<ReturnType<ApiHandlers[C]>>;

/** What the preload script exposes as window.bridge. */
export interface Bridge {
  invoke: Invoke;
  onEvent(cb: (event: AppEvent) => void): () => void;
}
