import { handleFromName } from '../flow/handles';
import { asPositiveNumber, asText, isObject, parseJsonReply, pick } from '../util/json';

/** One part of the outline, as sent to the scene-writing prompt. */
export interface ScriptPart {
  /** The part as the outline gave it (JSON or plain text). */
  text: string;
  sceneCount: number;
  /** Number of this part's first scene in the whole script, from 1. */
  firstScene: number;
}

// Normalized key names (see normKey). Templates from other tools use their own names: add them here.
const PART_LIST_KEYS = ['parts', 'sections', 'acts', 'chapters', 'segments', 'outline', 'phan'];
const PART_SCENE_COUNT_KEYS = ['scenecount', 'numberofscenes', 'numscenes', 'socanh'];
const PART_DURATION_KEYS = ['durationseconds', 'durationsec', 'duration', 'seconds', 'thoiluong'];
const CHARACTER_LIST_KEYS = ['characters', 'character', 'cast', 'nhanvat'];
const NAME_KEYS = ['handle', 'tag', 'name', 'ten', 'id'];
const DESCRIPTION_KEYS = ['description', 'appearance', 'desc', 'look', 'mota', 'prompt'];
const VOICE_KEYS = ['voice', 'giong', 'giongnoi'];

export interface CharacterDraft {
  handle: string;
  description: string;
  voice: string | null;
}

export interface Outline {
  title: string | null;
  parts: ScriptPart[];
  characters: CharacterDraft[];
}

/**
 * Splits an outline reply into parts for the scene-writing step. Accepts { parts: [...] } under several key
 * names, or a bare array; anything else becomes a single part. Scene counts come from each part
 * (a count, a duration, or a list of scenes); parts without one share what is left of `totalScenes`.
 */
export function extractOutline(reply: string, totalScenes: number, sceneSec: number): Outline {
  const data = parseJsonReply(reply);
  const list = Array.isArray(data) ? data : isObject(data) ? pick(data, PART_LIST_KEYS) : undefined;
  const raw = Array.isArray(list) && list.length > 0 ? list : [data];

  const counts = raw.map((part) => partSceneCount(part, sceneSec));
  const known = counts.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  const unknown = counts.filter((n) => n === null).length;
  const share = unknown > 0 ? Math.max(1, Math.round(Math.max(totalScenes - known, unknown) / unknown)) : 0;

  let next = 1;
  const parts = raw.map((part, i): ScriptPart => {
    const sceneCount = counts[i] ?? share;
    const result = { text: typeof part === 'string' ? part : JSON.stringify(part, null, 2), sceneCount, firstScene: next };
    next += sceneCount;
    return result;
  });

  const title = isObject(data) ? asText(pick(data, ['title', 'name', 'tieude'])) || null : null;
  return { title, parts, characters: extractCharacters(data) };
}

function partSceneCount(part: unknown, sceneSec: number): number | null {
  if (!isObject(part)) return null;
  const count = asPositiveNumber(pick(part, PART_SCENE_COUNT_KEYS));
  if (count) return Math.round(count);
  const scenes = pick(part, ['scenes']);
  if (Array.isArray(scenes) && scenes.length > 0) return scenes.length;
  const duration = asPositiveNumber(pick(part, PART_DURATION_KEYS));
  return duration ? Math.max(1, Math.ceil(duration / sceneSec)) : null;
}

/** Characters from { characters: [...] } (several key names) or a bare array of { name, description, voice }. */
export function extractCharacters(data: unknown): CharacterDraft[] {
  const list = Array.isArray(data) ? data : isObject(data) ? pick(data, CHARACTER_LIST_KEYS) : undefined;
  if (!Array.isArray(list)) return [];
  const found = new Map<string, CharacterDraft>();
  for (const item of list) {
    const draft = toDraft(item);
    if (draft && !found.has(draft.handle)) found.set(draft.handle, draft);
  }
  return [...found.values()];
}

function toDraft(item: unknown): CharacterDraft | null {
  if (typeof item === 'string') {
    // "@OREN: a tall boy..." or "Oren - a tall boy..."
    const [name = '', ...rest] = item.split(/\s*[:\-–]\s+/);
    const handle = handleFromName(name);
    return handle ? { handle, description: rest.join(' ').trim(), voice: null } : null;
  }
  if (!isObject(item)) return null;
  const handle = handleFromName(asText(pick(item, NAME_KEYS)));
  if (!handle) return null;
  return {
    handle,
    description: asText(pick(item, DESCRIPTION_KEYS)),
    voice: asText(pick(item, VOICE_KEYS)) || null,
  };
}
