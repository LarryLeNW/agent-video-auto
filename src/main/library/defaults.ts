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

export const DEFAULT_SCRIPTS: LibraryInput[] = [
  {
    kind: 'script',
    category: '',
    name: 'Demo · Hai chị em & chú sóc (Steps)',
    content: JSON.stringify(
      {
        Title: 'Demo · Hai chị em & chú sóc',
        VideoDescription: 'Kịch bản mẫu định dạng Steps có Action (Veo / Seedance) để test lọc và tạo video.',
        PartID: 'DEMO1',
        Steps: [
          {
            Step: 1,
            SceneDurationSeconds: 6,
            Action: 'Veo',
            ImagePrompt:
              'Cinematic photorealism, warm morning sunlight in a bright courtyard garden. @ISA5 kneels gently on the stone path offering an acorn to @TURRON1, soft depth of field, 35mm lens.',
            VideoPrompt:
              'Scene 1 - 6s. @ISA5 kneels gently in a sunlit garden offering an acorn to @TURRON1. The little cream-white squirrel sniffs curiously and hops closer onto her palm. Gentle breeze in the trees, soft birdsong, slow push-in camera.',
          },
          {
            Step: 2,
            SceneDurationSeconds: 6,
            Action: 'Veo',
            ImagePrompt:
              'Cinematic photorealism, sunlit courtyard garden. @GRA5 stands behind @ISA5 with hands on her hips looking playfully jealous as @TURRON1 perches near @ISA5.',
            VideoPrompt:
              'Scene 2 - 6s. @GRA5 steps into frame behind @ISA5 with a big grin, waving cheerfully to get @TURRON1 attention. The squirrel flicks its fluffy tail and looks between the two sisters. Natural daylight, subtle handheld motion.',
          },
          {
            Step: 3,
            SceneDurationSeconds: 8,
            Action: 'Seedance',
            ImagePrompt:
              'Cinematic photorealism, wide shot of @ISA5 and @GRA5 sitting side by side on a marble bench while @TURRON1 climbs onto @GRA5 shoulder.',
            VideoPrompt:
              'Scene 3 - 8s. @TURRON1 scurries across the bench and playfully hops onto @GRA5 shoulder. Both @ISA5 and @GRA5 burst into warm laughter. Golden morning rim light, smooth dolly shot.',
          },
          {
            Step: 4,
            SceneDurationSeconds: 6,
            Action: 'Veo',
            ImagePrompt:
              'Cinematic photorealism, close-up portrait of @ISA5 and @GRA5 smiling warmly together with @TURRON1 perched between them holding a tiny acorn, golden bokeh background.',
            VideoPrompt:
              'Scene 4 - 6s. Close-up of @ISA5 and @GRA5 smiling softly toward each other while @TURRON1 nibbles an acorn happily. Camera slowly pulls back into a serene sunlit ending. Soft acoustic ambience.',
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    kind: 'script',
    category: '',
    name: 'Demo · Khu rừng phép thuật (Scenes)',
    content: JSON.stringify(
      {
        Title: 'Demo · Khu rừng phép thuật',
        VideoDescription: 'Kịch bản mẫu định dạng Scenes tách riêng ImagePrompt và VideoPrompt để test Image-to-Video và chạy nối tiếp.',
        Scenes: [
          {
            ImagePrompt:
              'Stylized 3D animation, magical misty forest at dawn with glowing floating particles. @CONGCHUA stands on a mossy bridge looking ahead in wonder, soft global illumination.',
            VideoPrompt:
              '@CONGCHUA slowly walks across the mossy bridge while glowing fireflies drift around her. Soft wind, gentle chime ambience, smooth tracking shot from behind.',
            Duration: 6,
            Action: 'Veo',
          },
          {
            ImagePrompt:
              'Stylized 3D animation, close-up of @SOC sitting on a mossy branch pointing excitedly toward a distant golden archway hidden among glowing trees.',
            VideoPrompt:
              '@SOC hops eagerly on the mossy branch and points ahead with sparkling eyes, waving @CONGCHUA to follow. Playful rustling leaves, lively camera tilt.',
            Duration: 5,
            Action: 'Veo',
          },
          {
            ImagePrompt:
              'Stylized 3D animation, golden sunlit clearing with an ancient stone archway. @HANDSOME stands calmly beside the archway turning to greet @CONGCHUA and @SOC.',
            VideoPrompt:
              '@HANDSOME smiles warmly and steps forward to greet @CONGCHUA as @SOC scurries down to the grass between them. Warm volumetric sunbeams, cinematic slow push-in.',
            Duration: 8,
            Action: 'Veo',
          },
          {
            ImagePrompt:
              'Stylized 3D animation, wide epic shot of @CONGCHUA, @HANDSOME, and @SOC walking together through the glowing stone archway toward a sunlit valley.',
            VideoPrompt:
              '@CONGCHUA, @HANDSOME, and @SOC walk happily through the golden archway into the sunlit valley ahead. Camera gently rises to reveal the wide magical landscape.',
            Duration: 6,
            Action: 'Veo',
          },
        ],
      },
      null,
      2,
    ),
  },
];

const SEED_KEY = 'seed.library.v1';
const SEED_SCRIPTS_KEY = 'seed.scripts.v1';

/** Adds the default prompts, styles, moods, and sample scripts once per database. */
export function seedDefaults(library: LibraryRepo, meta: MetaRepo): void {
  if (!meta.get(SEED_KEY)) {
    library.saveMany([...DEFAULT_PROMPTS, ...DEFAULT_STYLES, ...DEFAULT_MOODS]);
    meta.set(SEED_KEY, String(Date.now()));
  }
  if (!meta.get(SEED_SCRIPTS_KEY)) {
    if (library.list('script').length === 0) library.saveMany(DEFAULT_SCRIPTS);
    meta.set(SEED_SCRIPTS_KEY, String(Date.now()));
  }
}
