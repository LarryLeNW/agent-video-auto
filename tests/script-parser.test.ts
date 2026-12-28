import { describe, expect, it } from 'vitest';
import { parseScript } from '../src/main/flow/script-parser';

describe('parseScript', () => {
  it('reads title and scenes with mixed key styles', () => {
    const script = {
      Title: 'La campana de Don Rafael',
      VideoDescription: 'A millionaire in disguise',
      Scenes: [
        { 'Image Prompt': '@julian1 at the church door', video_prompt: 'He rings the bell', Duration: '6s' },
        { ImagePrompt: 'Market square', VideoPrompt: { action: 'walks', camera: 'dolly in' }, Characters: ['@PILAR1', 'Don Julian'] },
      ],
    };
    const parsed = parseScript(`\`\`\`json\n${JSON.stringify(script)}\n\`\`\``);
    expect(parsed.title).toBe('La campana de Don Rafael');
    expect(parsed.scenes).toHaveLength(2);
    expect(parsed.scenes[0]).toEqual({
      imagePrompt: '@julian1 at the church door',
      videoPrompt: 'He rings the bell',
      durationSec: 6,
      action: '',
      characters: ['@JULIAN1'],
    });
    expect(parsed.scenes[1].videoPrompt).toBe('{"action":"walks","camera":"dolly in"}');
    expect(parsed.scenes[1].durationSec).toBe(8);
    expect(parsed.scenes[1].characters).toEqual(['@PILAR1']);
  });

  it('accepts a bare array of prompt strings', () => {
    const parsed = parseScript('["@BRUNO1 runs", "Sunset"]');
    expect(parsed.title).toBeNull();
    expect(parsed.scenes.map((s) => s.characters)).toEqual([['@BRUNO1'], []]);
  });

  it('reads Veo3/Seedance Steps format with Action and SceneDurationSeconds', () => {
    const script = {
      title: 'Millonario caravana 1-450',
      PartID: 'TBN21',
      Steps: [
        { Step: 1, SceneDurationSeconds: 10, Action: 'Seedance', VideoPrompt: 'Scene 1 @CAROLINA1 and @BEBEISABELA1' },
        { Step: 2, SceneDurationSeconds: 6, Action: 'Veo', VideoPrompt: 'Scene 2 @LEO1 walks in' },
      ],
    };
    const parsed = parseScript(JSON.stringify(script));
    expect(parsed.title).toBe('Millonario caravana 1-450');
    expect(parsed.scenes).toEqual([
      {
        imagePrompt: 'Scene 1 @CAROLINA1 and @BEBEISABELA1',
        videoPrompt: 'Scene 1 @CAROLINA1 and @BEBEISABELA1',
        durationSec: 10,
        action: 'Seedance',
        characters: ['@CAROLINA1', '@BEBEISABELA1'],
      },
      {
        imagePrompt: 'Scene 2 @LEO1 walks in',
        videoPrompt: 'Scene 2 @LEO1 walks in',
        durationSec: 6,
        action: 'Veo',
        characters: ['@LEO1'],
      },
    ]);
  });

  it('explains what is wrong', () => {
    expect(() => parseScript('{ nope')).toThrow('không phải JSON');
    expect(() => parseScript('{"Title": "x"}')).toThrow('Không tìm thấy danh sách cảnh');
    expect(() => parseScript('{"Scenes": [{"Duration": 5}]}')).toThrow('Cảnh 1');
  });
});
