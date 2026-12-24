import { upscaleVideo } from '../../media/upscale';
import type { MediaTools } from '../../media/tools';
import type { TaskHandler } from '../engine';

export function createUpscaleTask(media: MediaTools): TaskHandler<'upscale'> {
  return async (job, ctx) => {
    const encoder = await media.resolveEncoder(job.input.encoder);
    ctx.setStatus('running', `Upscale (${job.input.mode === 'ai' ? job.input.model : 'ffmpeg'}, ${encoder})`);
    await upscaleVideo({
      input: job.input,
      tools: media.paths(),
      encoder,
      signal: ctx.signal,
      onProgress: (value, message) => ctx.progress(value, message),
    });
    return { outputs: [job.input.outputPath] };
  };
}
