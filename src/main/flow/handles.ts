/** Character reference tags: "@julian1", "JULIAN1 " -> "@JULIAN1". */
export function normalizeHandle(raw: string): string {
  const name = raw.trim().replace(/^@+/, '').toUpperCase();
  if (!/^[A-Z0-9_]+$/.test(name)) throw new Error(`Tên nhân vật không hợp lệ: "${raw}" (chỉ chữ, số, _)`);
  return `@${name}`;
}

/** All @HANDLE tags mentioned in a text, normalized and de-duplicated. */
export function extractHandles(text: string): string[] {
  const found = text.match(/@[A-Za-z0-9_]+/g) ?? [];
  return [...new Set(found.map((h) => h.toUpperCase()))];
}

/** A handle from a character's display name: "Oren", "Bà Tư", "@oren" -> "@OREN", "@BA_TU". Null if nothing is left. */
export function handleFromName(raw: string): string | null {
  const ascii = raw
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const name = ascii
    .replace(/^@+/, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return name ? `@${name}` : null;
}
