// Domain types shared by main, preload and renderer. Keep this file free of Node and DOM imports.

export type MediaKind = 'image' | 'video';
export type AspectRatio = '16:9' | '9:16' | '1:1';

// ---------- Jobs ----------

export type JobKind = 'generate' | 'upscale' | 'text';
export type JobStatus = 'queued' | 'running' | 'polling' | 'downloading' | 'done' | 'failed' | 'cancelled';
export const ACTIVE_STATUSES = ['running', 'polling', 'downloading'] as const satisfies readonly JobStatus[];
export const FINISHED_STATUSES = ['done', 'failed', 'cancelled'] as const satisfies readonly JobStatus[];

export interface GenerateInput {
  providerId: string;
  media: MediaKind;
  prompt: string;
  aspectRatio: AspectRatio;
  durationSec?: number;
  quality?: string;
  model?: string;
  /** Local image paths used as visual ingredients/references. */
  referenceImages?: string[];
  /** Optional names aligned with referenceImages, used by Flow to find existing assets before uploading. */
  referenceImageLabels?: string[];
  /** Local image used as the first frame for image-to-video or a sequential continuation. */
  startFrameImage?: string;
  /** Continue from an earlier clip: its last frame becomes the start frame (sequential video). */
  startFrameFromVideo?: string;
  outputDir: string;
  fileStem: string;
}

/**
 * What the text job's reply must look like. Anything else is treated as a failed attempt and retried.
 * json: parses as JSON; scenes: a script the Flow parser accepts; characters: a list of characters.
 */
export type TextFormat = 'text' | 'json' | 'scenes' | 'characters';
export interface TextInput {
  /** Which text provider runs it: claude-text, openai-text or openrouter-text. */
  providerId: string;
  /** Text model, e.g. claude-sonnet-5-5. */
  model: string;
  prompt: string;
  format: TextFormat;
  /** YouTube video the model watches before answering (clone). */
  video?: VideoSource;
  outputPath: string;
}
export interface VideoSource {
  url: string;
  startSec?: number;
  endSec?: number;
}

export type UpscaleMode = 'ai' | 'ffmpeg';
export interface UpscaleOptions {
  mode: UpscaleMode;
  /** Real-ESRGAN model name, e.g. realesr-animevideov3. Ignored in ffmpeg mode. */
  model: string;
  targetHeight: number;
  /** 'auto' or an ffmpeg encoder name (libx264, h264_nvenc, ...). */
  encoder: string;
  casStrength: number;
  crf: number;
}
export interface UpscaleInput extends UpscaleOptions {
  sourcePath: string;
  outputPath: string;
}

/** What the result of a job is attached to once it is done. */
export type JobTarget =
  | { type: 'character'; id: number }
  | { type: 'flow-image'; id: number; chain?: FlowChain<ImageOptions> }
  | { type: 'flow-video'; id: number; upscale?: UpscaleOptions; chain?: FlowChain<VideoOptions> }
  | { type: 'flow-upscale'; id: number }
  | { type: 'characters-ai' };

/** Rows of a sequential run that have not started yet, and the options to start them with. */
export interface FlowChain<O> {
  remaining: number[];
  opts: O;
}

export type JobSpec =
  | { kind: 'generate'; input: GenerateInput }
  | { kind: 'upscale'; input: UpscaleInput }
  | { kind: 'text'; input: TextInput };

export interface JobState {
  id: number;
  status: JobStatus;
  target: JobTarget | null;
  /** Task-defined resume data (e.g. remote job id), kept across restarts. */
  checkpoint: Record<string, unknown> | null;
  outputs: string[];
  progress: number;
  message: string | null;
  error: string | null;
  /** Failed attempts so far. */
  attempts: number;
  maxAttempts: number;
  /** Epoch ms before which a queued job must not start (retry backoff, waiting for an account). */
  notBefore: number;
  createdAt: number;
  updatedAt: number;
}
export type Job = JobSpec & JobState;
export type JobOf<K extends JobKind> = Extract<JobSpec, { kind: K }> & JobState;

// ---------- Library ----------

export interface Character {
  id: number;
  /** Reference tag used in prompts, e.g. @JULIAN1. */
  handle: string;
  description: string;
  /** Custom image prompt; empty = built from description. */
  prompt: string;
  imagePath: string | null;
  approved: boolean;
  voice: string | null;
  jobId: number | null;
  createdAt: number;
}
export interface CharacterInput {
  handle: string;
  description?: string;
  prompt?: string;
  voice?: string | null;
}

export type LibraryKind = 'script' | 'prompt' | 'style' | 'mood';
/** Which step of script writing a prompt template is for. */
export type PromptType = 'outline' | 'scene' | 'clone' | 'character';
export const PROMPT_TYPES: Record<PromptType, string> = {
  outline: 'Chia phần (từ ý tưởng)',
  scene: 'Viết cảnh (từng phần)',
  clone: 'Clone video YouTube',
  character: 'Tạo nhân vật',
};
export interface LibraryItem {
  id: number;
  kind: LibraryKind;
  /** Prompts: a PromptType (or '' if unset). Styles and moods: their group. Scripts: unused. */
  category: string;
  name: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}
export interface LibraryInput {
  id?: number;
  kind: LibraryKind;
  category?: string;
  name: string;
  content: string;
}

// ---------- Flow ----------

export interface FlowItem {
  id: number;
  project: string;
  idx: number;
  imagePrompt: string;
  videoPrompt: string;
  durationSec: number;
  /** Target generator tag from script (e.g. "Veo", "Seedance", or ""). */
  action: string;
  /** Character handles used in this scene, e.g. ["@JULIAN1"]. */
  characters: string[];
  imagePath: string | null;
  videoPath: string | null;
  upscaledPath: string | null;
  imageJobId: number | null;
  videoJobId: number | null;
  upscaleJobId: number | null;
  createdAt: number;
}
export type FlowItemPatch = Partial<Pick<FlowItem, 'imagePrompt' | 'videoPrompt' | 'durationSec' | 'action' | 'characters'>>;

export interface FlowMediaLoadResult {
  matchedImages: number;
  matchedVideos: number;
}

export interface GenerateOptions {
  providerId: string;
  aspectRatio: AspectRatio;
  model?: string;
  quality?: string;
}
export interface ImageOptions extends GenerateOptions {
  /** One row at a time, each using the previous row's image as an extra reference. */
  sequential: boolean;
}
export interface VideoOptions extends GenerateOptions {
  /** Per-Action generator settings. Keys are trimmed, lower-case Action labels. */
  actionRoutes?: Record<string, ActionVideoRoute>;
  imageToVideo: boolean;
  upscale: UpscaleOptions | null;
  /** One row at a time, each starting from the last frame of the previous row's video. */
  sequential: boolean;
  /** Add the characters' voice descriptions to the video prompt. */
  withVoices: boolean;
}

export interface ActionVideoRoute {
  providerId: string;
  model?: string;
  quality?: string;
}

// ---------- Prompt templates ----------

/** Placeholders a prompt template may use, with what they are replaced by. */
export const TEMPLATE_VARS: Record<string, string> = {
  IDEA: 'Ý tưởng câu chuyện (hoặc ghi chú thêm khi clone)',
  STYLE: 'Prompt của phong cách đã chọn',
  MOOD: 'Prompt của mood đã chọn',
  DURATION: 'Tổng thời lượng (giây)',
  SCENE_SECONDS: 'Số giây mỗi cảnh',
  SCENE_COUNT: 'Tổng số cảnh',
  LANGUAGE: 'Ngôn ngữ thoại',
  CHARACTERS: 'Danh sách nhân vật: @HANDLE, mô tả, giọng',
  CLONE_RATIO: 'Mức giữ lại so với video gốc (%)',
  OUTLINE: 'Bước viết cảnh: toàn bộ dàn ý',
  PART: 'Bước viết cảnh: nội dung phần đang viết',
  PART_INDEX: 'Bước viết cảnh: số thứ tự phần',
  PART_COUNT: 'Bước viết cảnh: tổng số phần',
  PART_SCENES: 'Bước viết cảnh: số cảnh của phần này',
  FIRST_SCENE: 'Bước viết cảnh: số thứ tự cảnh đầu tiên của phần',
  TEXT: 'Tạo nhân vật: đoạn văn mô tả',
};


// ---------- Accounts ----------

export type AccountStatus = 'active' | 'cooldown' | 'dead' | 'disabled';
export interface Account {
  id: number;
  providerId: string;
  label: string;
  status: AccountStatus;
  cooldownUntil: number | null;
  maxConcurrent: number;
  lastError: string | null;
  lastUsedAt: number | null;
  hasSecret: boolean;
  createdAt: number;
}
export interface AccountInput {
  providerId: string;
  label: string;
  /** API key, or JSON such as {"apiKey":"...","baseUrl":"..."}. Never sent back to the renderer. */
  secret?: string;
  maxConcurrent?: number;
}

/** Accounts of this provider are Google Flow browser profiles: no key, the user signs in inside the app. */
export const FLOW_ACCOUNT_PROVIDER = 'flow';
/** Browser profiles used to sign in to ChatGPT for image generation. */
export const CHATGPT_ACCOUNT_PROVIDER = 'chatgpt';
/** Browser profiles used to sign in to Gemini for image generation. */
export const GEMINI_ACCOUNT_PROVIDER = 'gemini';

export interface FlowLoginStatus {
  loggedIn: boolean;
  /** Google account shown by Flow; null when signed out. */
  name: string | null;
  email: string | null;
  /** Why the check failed (offline, Flow changed...); null if it worked. */
  error: string | null;
  windowOpen: boolean;
}

/** ChatGPT browser profile status, using the same shape as Flow's sign-in view. */
export interface ChatGPTLoginStatus {
  loggedIn: boolean;
  name: string | null;
  email: string | null;
  error: string | null;
  windowOpen: boolean;
}

export interface ChatGPTImportResult {
  status: ChatGPTLoginStatus;
  imported: number;
  signedIn: boolean;
}

export interface GeminiLoginStatus {
  loggedIn: boolean;
  name: string | null;
  email: string | null;
  error: string | null;
  windowOpen: boolean;
}

export interface GeminiImportResult {
  status: GeminiLoginStatus;
  imported: number;
  signedIn: boolean;
}

export interface FlowImportResult {
  status: FlowLoginStatus;
  /** How many cookies were loaded into the profile. */
  imported: number;
  /** The file held the Google sign-in cookies (so Flow should consider the account logged in). */
  signedIn: boolean;
}

// ---------- Providers ----------

export interface ProviderInfo {
  id: string;
  label: string;
  media: MediaKind | 'text';
  requiresAccount: boolean;
  /** Accounts it draws from when not its own id: both Flow providers use the signed-in Flow accounts. */
  accountProvider?: string;
  implemented: boolean;
  aspectRatios: AspectRatio[];
  durations?: number[];
  qualities?: string[];
  models?: string[];
  /** Model used when none is set in Settings (text providers). */
  defaultModel?: string;
  imageToVideo?: boolean;
  /** Text provider that can watch a YouTube video (legacy clone flag; no current provider sets it). */
  textVideo?: boolean;
}

// ---------- Settings ----------

export type BrowserPageMode = 'debug' | 'production';

export interface Settings {
  outputDir: string;
  /** Jobs running at the same time, all kinds. */
  concurrency: number;
  /** Minimum gap between two job starts. */
  startDelayMs: number;
  /** Upscale jobs running at the same time (GPU bound). */
  upscaleConcurrency: number;
  ffmpegPath: string;
  /** Empty = ffprobe next to ffmpeg. */
  ffprobePath: string;
  realesrganPath: string;
  /** Text provider for character creation: claude-text, openai-text or openrouter-text. */
  textProvider: string;
  /** Model for the chosen text provider, e.g. claude-sonnet-5-5. Empty = the provider's default. */
  textModel: string;
  /** Whether browser pages used by Flow, ChatGPT and Gemini are shown or kept in the background. */
  browserPageMode: BrowserPageMode;
}

// ---------- Upscale ----------

export interface ScanOptions {
  dirs: string[];
  recursive: boolean;
  skipDone: boolean;
  targetHeight: number;
}
export interface VideoFile {
  path: string;
  dir: string;
  name: string;
  sizeMb: number;
  outputPath: string;
  hasOutput: boolean;
}
export interface ToolStatus {
  ok: boolean;
  detail: string;
}
export interface ToolReport {
  ffmpeg: ToolStatus;
  ffprobe: ToolStatus;
  realesrgan: ToolStatus;
  encoders: { name: string; ok: boolean }[];
  autoEncoder: string;
}
