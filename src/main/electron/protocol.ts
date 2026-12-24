import { net, protocol } from 'electron';
import { extname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.mp4', '.webm', '.mov']);

/** Must run before app "ready". */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);
}

/**
 * media://local/?path=<absolute path> serves local images and videos to the renderer,
 * which cannot read file:// itself. Only media file types are served.
 */
export function handleMediaProtocol(): void {
  protocol.handle('media', (request) => {
    const path = new URL(request.url).searchParams.get('path');
    if (!path || !isAbsolute(path) || !MEDIA_EXT.has(extname(path).toLowerCase())) {
      return new Response('Forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(path).toString());
  });
}
