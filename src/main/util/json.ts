/** JSON from a model reply: strips ```json fences and any text around the outermost object or array. */
export function parseJsonReply(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    const start = trimmed.search(/[[{]/);
    const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // fall through to the original error
      }
    }
    throw new Error(`không phải JSON hợp lệ: ${(err as Error).message}`);
  }
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keys compared lowercased with non-alphanumerics removed: "Image Prompt", "image_prompt", "ImagePrompt" match. */
export const normKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Value of the first key in `keys` (normalized names, in order of preference) that `obj` has. */
export function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const want of keys) {
    for (const [key, value] of Object.entries(obj)) if (normKey(key) === want) return value;
  }
  return undefined;
}

/** Structured values (objects) are kept as JSON text: models accept them as-is. */
export function asText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value.trim() : JSON.stringify(value);
}

/** A positive number from a number or a string such as "8", "8s", "8 giây". */
export function asPositiveNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}
