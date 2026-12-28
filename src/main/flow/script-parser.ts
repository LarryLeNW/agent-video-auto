import type { NewFlowItem } from '../db/repositories';
import { asPositiveNumber, asText, isObject, parseJsonReply, pick } from '../util/json';
import { extractHandles, normalizeHandle } from './handles';

export interface ParsedScript {
  title: string | null;
  scenes: NewFlowItem[];
}

// Keys are compared lowercased with non-alphanumerics removed (see normKey), so "Image Prompt",
// "image_prompt" and "ImagePrompt" all match. Add your own script format's key names here.
// "steps" / "scenedurationseconds": scripts exported from the Veo3 PVL tool.
const SCENE_LIST_KEYS = ['scenes', 'shots', 'steps', 'scene', 'shot', 'segments', 'items'];
const TITLE_KEYS = ['title', 'name'];
const IMAGE_KEYS = ['imageprompt', 'promptimage', 'promptanh', 'image'];
const VIDEO_KEYS = ['videoprompt', 'promptvideo', 'prompt', 'video'];
const DURATION_KEYS = ['duration', 'durationsec', 'durationseconds', 'scenedurationseconds', 'sceneduration', 'seconds'];
const ACTION_KEYS = ['action', 'engine', 'tool', 'provider'];
const CHARACTER_KEYS = ['characters', 'character', 'nhanvat'];

function asHandles(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;]/) : [];
  const handles: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try {
      handles.push(normalizeHandle(item));
    } catch {
      // Not a handle (e.g. a full name): ignored, handles in the prompt text still count.
    }
  }
  return handles;
}

/**
 * Turns a script (JSON, possibly wrapped in a ```json fence by an LLM) into flow rows.
 * Accepts { Title, Scenes: [...] }, a bare array of scenes, or an array of prompt strings.
 */
export function parseScript(content: string, defaultDurationSec = 8): ParsedScript {
  let data: unknown;
  try {
    data = parseJsonReply(content);
  } catch (err) {
    throw new Error(`Kịch bản ${(err as Error).message}`);
  }

  const list = Array.isArray(data) ? data : isObject(data) ? pick(data, SCENE_LIST_KEYS) : undefined;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('Không tìm thấy danh sách cảnh trong kịch bản (cần mảng "Scenes" hoặc "Shots")');
  }
  const title = isObject(data) ? asText(pick(data, TITLE_KEYS)) || null : null;
  return { title, scenes: list.map((raw, i) => toScene(raw, i, defaultDurationSec)) };
}

function toScene(raw: unknown, index: number, defaultDurationSec: number): NewFlowItem {
  if (typeof raw === 'string') {
    return { imagePrompt: raw, videoPrompt: raw, durationSec: defaultDurationSec, action: '', characters: extractHandles(raw) };
  }
  if (!isObject(raw)) throw new Error(`Cảnh ${index + 1}: định dạng không hợp lệ`);

  const imagePrompt = asText(pick(raw, IMAGE_KEYS));
  const videoPrompt = asText(pick(raw, VIDEO_KEYS));
  if (!imagePrompt && !videoPrompt) throw new Error(`Cảnh ${index + 1}: thiếu prompt ảnh và prompt video`);

  const duration = asPositiveNumber(pick(raw, DURATION_KEYS));
  const action = asText(pick(raw, ACTION_KEYS)).trim();
  const characters = [
    ...new Set([...asHandles(pick(raw, CHARACTER_KEYS)), ...extractHandles(`${imagePrompt} ${videoPrompt}`)]),
  ];
  return {
    imagePrompt: imagePrompt || videoPrompt,
    videoPrompt: videoPrompt || imagePrompt,
    durationSec: duration ? Math.round(duration) : defaultDurationSec,
    action,
    characters,
  };
}
