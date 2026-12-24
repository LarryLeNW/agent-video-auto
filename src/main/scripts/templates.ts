import { TEMPLATE_VARS } from '../../shared/types';

export type TemplateVars = Partial<Record<keyof typeof TEMPLATE_VARS, string>>;

// Headings for the input block added to templates that have no placeholders.
const LABELS: Record<keyof typeof TEMPLATE_VARS, string> = {
  IDEA: 'STORY IDEA',
  STYLE: 'VISUAL STYLE',
  MOOD: 'MOOD',
  DURATION: 'TOTAL DURATION (SECONDS)',
  SCENE_SECONDS: 'SECONDS PER SCENE',
  SCENE_COUNT: 'NUMBER OF SCENES',
  LANGUAGE: 'DIALOGUE LANGUAGE',
  CHARACTERS: 'CHARACTERS',
  CLONE_RATIO: 'CLONE RATIO (% OF THE SOURCE STORY TO KEEP)',
  OUTLINE: 'FULL OUTLINE',
  PART: 'PART TO WRITE NOW',
  PART_INDEX: 'PART NUMBER',
  PART_COUNT: 'TOTAL PARTS',
  PART_SCENES: 'SCENES IN THIS PART',
  FIRST_SCENE: 'NUMBER OF THE FIRST SCENE IN THIS PART',
  TEXT: 'TEXT',
};

/**
 * Replaces {{NAME}} placeholders. A template with none of them (e.g. one imported from another tool)
 * gets the values appended as an INPUT block instead, so the model still receives them.
 */
export function renderTemplate(template: string, vars: TemplateVars): string {
  let used = false;
  const out = template.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (match, key: string) => {
    if (!(key in TEMPLATE_VARS)) return match;
    used = true;
    return vars[key as keyof TemplateVars] ?? '';
  });
  if (used) return out;
  const block = (Object.keys(LABELS) as (keyof TemplateVars)[])
    .filter((key) => vars[key]?.trim())
    .map((key) => `${LABELS[key]}:\n${vars[key]!.trim()}`)
    .join('\n\n');
  return block ? `${template.trim()}\n\n--- INPUT ---\n\n${block}\n` : template;
}
