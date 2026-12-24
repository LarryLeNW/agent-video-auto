import { AppError } from '../errors';
import type { GenerateRequest } from '../providers/types';
import type { FlowTab } from './driver';

/**
 * Flow-page steps before the prompt is typed: generation mode (image / text-to-video / frames-to-video),
 * aspect ratio and reference images. Until they are written against the signed-in page, jobs stop here: typing a
 * prompt in whatever mode the page happens to be in could spend credits on the wrong kind of generation.
 */
export async function prepareFlowPage(_tab: FlowTab, req: GenerateRequest): Promise<void> {
  throw new AppError('not_implemented', `Chưa chọn được chế độ ${req.media === 'video' ? 'video' : 'ảnh'} trên Flow (đang hoàn thiện)`);
}
