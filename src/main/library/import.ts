import { basename, extname } from 'node:path';
import { PROMPT_TYPES, type LibraryInput, type LibraryKind, type PromptType } from '../../shared/types';
import { asText, isObject, pick } from '../util/json';

const NAME_KEYS = ['name', 'title', 'ten'];
const CATEGORY_KEYS = ['category', 'group', 'type', 'nhom', 'loai'];
const CONTENT_KEYS: Record<LibraryKind, string[]> = {
  script: ['content', 'script', 'text'],
  prompt: ['content', 'prompt', 'text', 'value'],
  style: ['prompt', 'content', 'value', 'text'],
  mood: ['prompt', 'content', 'value', 'text'],
};
const LIST_KEYS = ['items', 'prompts', 'styles', 'moods', 'scripts', 'data'];
const SCRIPT_LIST_KEYS = ['scenes', 'shots', 'steps', 'scene', 'shot', 'segments', 'items'];

const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** Prompt type from a stored type, or guessed from the name ("prompt phân chia v2" → outline). */
export function guessPromptType(category: string, name: string): PromptType | '' {
  const c = category.trim().toLowerCase();
  if (c in PROMPT_TYPES) return c as PromptType;
  const n = plain(`${category} ${name}`);
  if (/clone/.test(n)) return 'clone';
  if (/nhan vat|character/.test(n)) return 'character';
  if (/phan chia|chia phan|dan y|outline|split/.test(n)) return 'outline';
  if (/kich ban|canh|scene|script/.test(n)) return 'scene';
  return '';
}

/**
 * Library items from an imported file:
 *  - JSON array of { Name, Content | Prompt, Group | Type } (also the Veo3 PVL style.json / mood.json / prompts.json)
 *  - a single script JSON (kind "script"), named by its Title
 *  - any other text file: one item named after the file
 */
export function parseImport(kind: LibraryKind, fileName: string, raw: string): LibraryInput[] {
  const text = raw.replace(/^\uFEFF/, '');
  const fallbackName = basename(fileName, extname(fileName));
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Also accept comma-separated complete script objects without outer [] in .txt files.
    if (kind === 'script') {
      try {
        data = JSON.parse(`[${text}]`);
      } catch {
        return text.trim() ? [finish(kind, { kind, name: fallbackName, content: text.trim() })] : [];
      }
    } else {
      return text.trim() ? [finish(kind, { kind, name: fallbackName, content: text.trim() })] : [];
    }
  }

  let list: unknown = Array.isArray(data) ? data : isObject(data) ? pick(data, LIST_KEYS) : undefined;
  if (
    kind === 'script' &&
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((entry) => isObject(entry) && Array.isArray(pick(entry, SCRIPT_LIST_KEYS)))
  ) {
    return list.map((entry, index) => {
      const title = asText(pick(entry as Record<string, unknown>, NAME_KEYS));
      return {
        kind,
        name: title || `${fallbackName}-${index + 1}`,
        category: '',
        content: JSON.stringify(entry, null, 2),
      };
    });
  }

  if (!Array.isArray(list)) {
    // One object: a whole script, or a single item.
    if (kind === 'script' || !isObject(data)) {
      const title = isObject(data) ? asText(pick(data, NAME_KEYS)) : '';
      return [{ kind, name: title || fallbackName, content: text.trim() }];
    }
    list = [data];
  }

  const items: LibraryInput[] = [];
  for (const entry of list as unknown[]) {
    if (!isObject(entry)) continue;
    const name = asText(pick(entry, NAME_KEYS));
    const content = asText(pick(entry, CONTENT_KEYS[kind]));
    if (!name || !content) continue;
    items.push(finish(kind, { kind, name, content, category: asText(pick(entry, CATEGORY_KEYS)) }));
  }
  return items;
}

/*
 * Keep the generic list importer below for library wrappers such as
 * [{ "Name": "...", "Content": "..." }].
 */
function finish(kind: LibraryKind, item: LibraryInput): LibraryInput {
  if (kind === 'prompt') return { ...item, category: guessPromptType(item.category ?? '', item.name) };
  if (kind === 'script') return { ...item, category: '' };
  return item;
}
