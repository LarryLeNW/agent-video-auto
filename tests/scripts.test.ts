import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, openDatabase } from '../src/main/db/database';
import { AppError } from '../src/main/errors';
import { handleFromName } from '../src/main/flow/handles';
import { parseScript } from '../src/main/flow/script-parser';
import { guessPromptType, parseImport } from '../src/main/library/import';
import { checkTextFormat } from '../src/main/scripts/format';
import { extractCharacters, extractOutline } from '../src/main/scripts/outline';
import { renderTemplate } from '../src/main/scripts/templates';

describe('renderTemplate', () => {
  it('replaces known placeholders and leaves unknown ones', () => {
    expect(renderTemplate('Idea: {{IDEA}} / {{ STYLE }} / {{OTHER}}', { IDEA: 'a ghost', STYLE: 'anime' })).toBe(
      'Idea: a ghost / anime / {{OTHER}}',
    );
  });

  it('appends an INPUT block to templates without placeholders', () => {
    const out = renderTemplate('You are a writer.', { IDEA: 'a ghost', STYLE: '', SCENE_COUNT: '15' });
    expect(out).toContain('--- INPUT ---');
    expect(out).toContain('STORY IDEA:\na ghost');
    expect(out).toContain('NUMBER OF SCENES:\n15');
    expect(out).not.toContain('VISUAL STYLE');
  });
});

describe('extractOutline', () => {
  it('reads parts with scene counts and the characters', () => {
    const reply = JSON.stringify({
      title: 'Lớp học bị ám',
      characters: [{ name: 'Oren', description: 'tall boy', voice: 'cheeky' }, { handle: '@PINKI' }],
      parts: [
        { title: 'Rumor', sceneCount: 3 },
        { title: 'Night', scenes: ['a', 'b'] },
        { title: 'Reveal', durationSeconds: 20 },
      ],
    });
    const outline = extractOutline(reply, 10, 8);
    expect(outline.title).toBe('Lớp học bị ám');
    expect(outline.parts.map((p) => [p.sceneCount, p.firstScene])).toEqual([
      [3, 1],
      [2, 4],
      [3, 6],
    ]);
    expect(outline.characters).toEqual([
      { handle: '@OREN', description: 'tall boy', voice: 'cheeky' },
      { handle: '@PINKI', description: '', voice: null },
    ]);
  });

  it('shares the remaining scenes between parts that give no count', () => {
    const outline = extractOutline('```json\n[{"title":"a"},{"title":"b","sceneCount":2},{"title":"c"}]\n```', 10, 8);
    expect(outline.parts.map((p) => p.sceneCount)).toEqual([4, 2, 4]);
  });

  it('turns an outline without a part list into one part', () => {
    const outline = extractOutline('{"story":"everything"}', 5, 8);
    expect(outline.parts).toHaveLength(1);
    expect(outline.parts[0].sceneCount).toBe(5);
  });

  it('makes handles from Vietnamese names', () => {
    expect(handleFromName('Bà Tư Đẹp')).toBe('@BA_TU_DEP');
    expect(handleFromName('@oren')).toBe('@OREN');
    expect(handleFromName('  ')).toBeNull();
    expect(extractCharacters(['@JEVIN: calm boy', 42])).toEqual([{ handle: '@JEVIN', description: 'calm boy', voice: null }]);
  });
});

describe('checkTextFormat', () => {
  it('accepts fenced JSON with text around it', () => {
    expect(JSON.parse(checkTextFormat('json', 'Here you go:\n```json\n{"a":1}\n```'))).toEqual({ a: 1 });
  });

  it('rejects replies that do not fit, as a retryable error', () => {
    const attempt = (format: 'json' | 'scenes' | 'characters', reply: string) => {
      try {
        checkTextFormat(format, reply);
        return null;
      } catch (err) {
        return err as AppError;
      }
    };
    expect(attempt('json', 'no json here')?.retryable).toBe(true);
    expect(attempt('scenes', '{"title":"x"}')?.code).toBe('server');
    expect(attempt('characters', '{"characters":[]}')?.code).toBe('server');
    expect(attempt('scenes', '{"scenes":[{"videoPrompt":"a"}]}')).toBeNull();
  });
});

describe('parseScript', () => {
  it('reads Veo3 PVL scripts (Steps, SceneDurationSeconds)', () => {
    const script = parseScript(
      JSON.stringify({ Title: 'La campana', Steps: [{ Step: 1, SceneDurationSeconds: 6, VideoPrompt: { action: '@DIEGO walks' } }] }),
    );
    expect(script.title).toBe('La campana');
    expect(script.scenes[0]).toMatchObject({ durationSec: 6, characters: ['@DIEGO'] });
  });
});

describe('parseImport', () => {
  it('reads style lists with groups', () => {
    const items = parseImport('style', 'style.json', '\uFEFF[{"Group":"Film","Name":"Noir","Prompt":"black and white"}]');
    expect(items).toEqual([{ kind: 'style', name: 'Noir', content: 'black and white', category: 'Film' }]);
  });

  it('guesses the prompt type from the name', () => {
    const items = parseImport('prompt', 'prompts.json', JSON.stringify([
      { Id: 'x', Name: 'prompt phân chia v2.1', Content: 'split it' },
      { Name: 'prompt tạo kịch bản v2.6', Content: 'write scenes' },
      { Name: 'clone v1', Content: 'clone' },
      { Name: 'misc', Content: '' },
    ]));
    expect(items.map((i) => i.category)).toEqual(['outline', 'scene', 'clone']);
    expect(guessPromptType('character', 'anything')).toBe('character');
  });

  it('imports a single script and plain text files whole', () => {
    expect(parseImport('script', 'a.json', '{"Title":"T","Scenes":[]}')[0].name).toBe('T');
    expect(parseImport('prompt', 'C:/x/My prompt.txt', 'Write {{IDEA}}')).toEqual([
      { kind: 'prompt', name: 'My prompt', content: 'Write {{IDEA}}', category: '' },
    ]);
  });
});

describe('migration v2', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'video-ai-migrate-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps library rows written by v1', () => {
    const file = join(dir, 'v1.db');
    const v1 = new DatabaseSync(file);
    v1.exec(MIGRATIONS[0]);
    v1.exec('PRAGMA user_version = 1');
    v1.prepare(`INSERT INTO library (kind, name, content, created_at, updated_at) VALUES ('prompt', 'old', 'text', 1, 2)`).run();
    v1.close();

    const db = openDatabase(file);
    expect(db.prepare('SELECT kind, category, name FROM library').all()).toEqual([{ kind: 'prompt', category: '', name: 'old' }]);
    db.prepare(`INSERT INTO library (kind, name, content, created_at, updated_at) VALUES ('mood', 'calm', 'x', 1, 1)`).run();
    db.close();
  });
});
