import type { LibraryInput } from '../../shared/types';
import type { LibraryRepo, MetaRepo } from '../db/repositories';

// Starting library for a new install. Seeded once (see seedDefaults); users edit or delete freely.

const OUTLINE_PROMPT = `ROLE
You are a story architect for short AI-generated videos.

TASK
Read the story idea and plan the whole video. Do NOT write scene prompts yet: split the story into PARTS that another prompt will expand into scenes.

INPUT
Story idea:
{{IDEA}}

Visual style: {{STYLE}}
Mood: {{MOOD}}
Total length: {{DURATION}} seconds = {{SCENE_COUNT}} scenes of {{SCENE_SECONDS}} seconds.
Dialogue language: {{LANGUAGE}}
Known characters:
{{CHARACTERS}}

RULES
- 3 to 8 parts, in story order, each a clear story beat (setup, rising tension, turning point, climax, resolution).
- The sceneCount values must add up to exactly {{SCENE_COUNT}}.
- Keep the known characters and their @HANDLE tags. If the story needs more, add them with a new @HANDLE (capital letters, digits, underscore) and a visual description precise enough to draw the same person every time: age, build, face, hair, clothes and colours.
- Describe each character's voice (gender, age, tone, pace, accent) so every video keeps the same voice.

OUTPUT
JSON only:
{
  "title": "...",
  "characters": [
    { "handle": "@NAME", "name": "...", "description": "...", "voice": "..." }
  ],
  "parts": [
    { "title": "...", "summary": "what happens, who is there, where, how it feels", "sceneCount": 4 }
  ]
}`;

const SCENE_PROMPT = `ROLE
You write shot-by-shot prompts for an AI image and video generator (Google Flow).

CONTEXT
Full outline:
{{OUTLINE}}

Visual style: {{STYLE}}
Mood: {{MOOD}}
Characters (always write their @HANDLE exactly as given: the generator swaps each tag for the character's reference image):
{{CHARACTERS}}

TASK
Write part {{PART_INDEX}} of {{PART_COUNT}}:
{{PART}}

Write exactly {{PART_SCENES}} scenes, numbered from {{FIRST_SCENE}}. Each scene is one continuous shot of {{SCENE_SECONDS}} seconds.

FOR EACH SCENE
- imagePrompt: the first frame as a still picture: who (with @HANDLE tags) and their pose, setting, time of day, lighting, camera angle and lens, composition, style. No dialogue.
- videoPrompt: what happens during the {{SCENE_SECONDS}} seconds: action, camera movement, sound effects and ambience, and any spoken line in {{LANGUAGE}} written as: @HANDLE says: "...". Keep lines short enough to say in the time.
- Continuity: same clothes, props and places as earlier scenes unless the story changes them; each scene starts where the previous one ended.
- Repeat the style keywords in every prompt. Never write "same as before" or refer to other scenes.

OUTPUT
JSON only:
{
  "scenes": [
    { "scene": {{FIRST_SCENE}}, "imagePrompt": "...", "videoPrompt": "...", "duration": {{SCENE_SECONDS}}, "characters": ["@NAME"] }
  ]
}`;

const CLONE_PROMPT = `ROLE
You study a video and write a NEW story that keeps what makes it work.

INPUT
The attached video is the source.
Clone ratio: {{CLONE_RATIO}}%. Around 80-100%: keep the plot beat for beat with new characters, names and details. Around 50%: keep the structure and the kind of hook, change the events. Around 20%: keep only the theme and the pacing.
Notes from the user: {{IDEA}}
Visual style of the new video: {{STYLE}}
Mood: {{MOOD}}
New length: {{DURATION}} seconds = {{SCENE_COUNT}} scenes of {{SCENE_SECONDS}} seconds.
Dialogue language: {{LANGUAGE}}
Characters to use:
{{CHARACTERS}}

RULES
- Do not copy dialogue, names, logos or recognisable characters from the source.
- Plan the new story as 3 to 8 PARTS; the sceneCount values must add up to exactly {{SCENE_COUNT}}.
- Give each character a @HANDLE (capital letters, digits, underscore), a visual description precise enough to draw the same person every time, and a voice description.

OUTPUT
JSON only:
{
  "title": "...",
  "sourceSummary": "one paragraph: what the source video does and why it holds attention",
  "characters": [
    { "handle": "@NAME", "name": "...", "description": "...", "voice": "..." }
  ],
  "parts": [
    { "title": "...", "summary": "...", "sceneCount": 4 }
  ]
}`;

const CHARACTER_PROMPT = `From the text below, list every character who appears or should appear.

For each character give:
- handle: @NAME in capital letters, digits and underscore
- name: the display name
- description: precise enough to draw the same person every time: age, build, face, skin, hair, clothes and their colours, distinctive marks
- voice: gender, age, tone, pace, accent

TEXT:
{{TEXT}}

JSON only:
{ "characters": [ { "handle": "@NAME", "name": "...", "description": "...", "voice": "..." } ] }`;

export const DEFAULT_PROMPTS: LibraryInput[] = [
  { kind: 'prompt', category: 'outline', name: 'Chia phần (mặc định)', content: OUTLINE_PROMPT },
  { kind: 'prompt', category: 'scene', name: 'Viết cảnh (mặc định)', content: SCENE_PROMPT },
  { kind: 'prompt', category: 'clone', name: 'Clone video YouTube (mặc định)', content: CLONE_PROMPT },
  { kind: 'prompt', category: 'character', name: 'Tạo nhân vật (mặc định)', content: CHARACTER_PROMPT },
];

const style = (category: string, name: string, content: string): LibraryInput => ({ kind: 'style', category, name, content });
const mood = (category: string, name: string, content: string): LibraryInput => ({ kind: 'mood', category, name, content });

export const DEFAULT_STYLES: LibraryInput[] = [
  style('Điện ảnh', 'Điện ảnh chân thực', 'cinematic photorealism, natural film grain, shallow depth of field, motivated lighting, rich colour grading, 35mm lens'),
  style('Điện ảnh', 'Phim tài liệu', 'documentary look, handheld camera, available light, realistic textures, observational framing'),
  style('Điện ảnh', 'Phim thập niên 70', '1970s film look, warm faded colours, soft halation, 16mm grain, slow zoom lens'),
  style('Điện ảnh', 'Noir đen trắng', 'black and white film noir, hard side light, deep shadows, high contrast, smoky atmosphere'),
  style('Hoạt hình', 'Hoạt hình 3D', 'stylized 3D animation, soft global illumination, expressive faces, rounded shapes, vibrant colours, family film look'),
  style('Hoạt hình', 'Anime', 'anime style, clean line art, cel shading, vivid skies, detailed painted backgrounds'),
  style('Hoạt hình', 'Đất sét stop-motion', 'claymation stop-motion, handmade clay figures, visible fingerprints, miniature sets, soft studio light'),
  style('Hoạt hình', '2D vẽ tay', 'hand-drawn 2D animation, watercolour backgrounds, soft outlines, storybook feel'),
  style('Nghệ thuật', 'Tranh sơn dầu', 'oil painting, visible brush strokes, rich impasto, classical chiaroscuro lighting'),
  style('Nghệ thuật', 'Màu nước', 'watercolour illustration, soft bleeding edges, paper texture, pastel palette'),
  style('Nghệ thuật', 'Cyberpunk neon', 'cyberpunk city, neon signs, rain-soaked streets, magenta and cyan light, volumetric haze'),
  style('Nghệ thuật', 'Tối giản', 'minimalist, clean composition, generous negative space, muted palette, soft even light'),
  style('Mạng xã hội', 'Vlog điện thoại', 'smartphone vlog footage, natural light, slight handheld shake, casual authentic feel'),
  style('Mạng xã hội', 'Quảng cáo sản phẩm', 'premium product commercial, studio lighting, glossy reflections, macro details, smooth slider moves'),
];

export const DEFAULT_MOODS: LibraryInput[] = [
  mood('Nhẹ nhàng', 'Bình yên', 'calm and peaceful, slow pacing, gentle motion, soft natural light'),
  mood('Nhẹ nhàng', 'Ấm áp', 'warm and cozy, golden light, close intimate framing, comforting atmosphere'),
  mood('Nhẹ nhàng', 'Mơ màng', 'dreamy, soft glow, floating particles, slow drifting camera'),
  mood('Cảm xúc', 'Xúc động', 'emotional, expressive close-ups, soft light, lingering pauses'),
  mood('Cảm xúc', 'Buồn', 'melancholic, muted cool colours, slow pace, quiet ambience'),
  mood('Cảm xúc', 'Hoài niệm', 'nostalgic, warm faded tones, gentle film grain, memory-like softness'),
  mood('Cảm xúc', 'Lãng mạn', 'romantic, soft backlight, warm pastel tones, slow gentle movement'),
  mood('Kịch tính', 'Căng thẳng hồi hộp', 'tense suspense, low-key light, slow push-in, long silences, sudden sounds'),
  mood('Kịch tính', 'Kinh dị', 'eerie horror, deep darkness, flickering light, unsettling angles, creeping camera'),
  mood('Kịch tính', 'Bí ẩn', 'mysterious, fog, partial silhouettes, cool blue tones, slow reveal'),
  mood('Kịch tính', 'Hành động', 'high-energy action, dynamic camera, motion blur, strong impacts, fast rhythm'),
  mood('Kịch tính', 'Hùng tráng', 'epic and grand, wide vistas, sweeping camera, heroic low angles'),
  mood('Vui vẻ', 'Vui nhộn', 'playful comedy, bright colours, bouncy timing, exaggerated expressions'),
];

const SEED_KEY = 'seed.library.v1';

/** Adds the default prompts, styles and moods once per database. */
export function seedDefaults(library: LibraryRepo, meta: MetaRepo): void {
  if (meta.get(SEED_KEY)) return;
  library.saveMany([...DEFAULT_PROMPTS, ...DEFAULT_STYLES, ...DEFAULT_MOODS]);
  meta.set(SEED_KEY, String(Date.now()));
}
