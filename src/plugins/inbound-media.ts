import { createDecipheriv, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WeixinInboundMessage } from '../channel/weixin/transport';
import type { CDNMedia } from '../channel/weixin/protocol/types';
import type { WecomKfInboundMessage, WecomKfClient } from '../channel/wecom-kf/protocol/types';
import type { ScriptAttachment } from './protocol';

interface Limits { maxCount: number; maxBytes: number; maxFileBytes: number; imageMaxBytes: number }

// Only predefined error messages reach user-visible receipts. Fetch errors
// can include a signed CDN URL or other private request data.
class MediaError extends Error {}

function sizeExceeded(max: number, actual?: number): MediaError {
  const limit = Math.round(max / 1024 / 1024 * 100) / 100;
  const size = actual === undefined ? '' : `（附件约 ${Math.ceil(actual / 1024 / 1024)} MiB）`;
  return new MediaError(`附件超过 ${limit} MiB 下载限制${size}`);
}

async function boundedDownload(url: URL, max: number): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
  } catch (err) {
    throw new MediaError(err instanceof Error && err.name === 'TimeoutError' ? '媒体下载超时' : '媒体下载网络错误');
  }
  if (!response.ok || !response.body) throw new MediaError(`媒体下载 HTTP ${response.status}`);
  const declaredLength = Number(response.headers.get('content-length'));
  if (declaredLength > max) {
    await response.body.cancel().catch(() => undefined);
    throw sizeExceeded(max, declaredLength);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw sizeExceeded(max, size);
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      ? '媒体下载超时' : '媒体下载中断');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

const FALLBACK_EXTENSION: Record<string, string> = {
  image: 'jpg',
  voice: 'silk',
  video: 'mp4',
  file: 'bin',
  unknown: 'bin',
};

/**
 * Build a unique, readable temp filename.
 *
 * The original client-supplied name is untrusted: strip path separators,
 * control characters and Windows-reserved characters, then prefix a UUID so
 * two attachments with the same name can never collide. Keeping the original
 * stem and extension lets an agent infer the type (`report.pdf`, `clip.mp4`)
 * without guessing from an opaque cache name.
 */
function temporaryFileName(name: string, kind: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let safe = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (safe === '') safe = kind || 'attachment';
  if (!/\.[A-Za-z0-9]{1,12}$/.test(safe)) safe += `.${FALLBACK_EXTENSION[kind] ?? 'bin'}`;
  return `${randomUUID()}-${safe.slice(0, 140)}`;
}

async function saveMedia(
  directory: string,
  bytes: Buffer,
  name: string,
  kind: string,
): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, temporaryFileName(name, kind));
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
  return path;
}

interface WeixinMediaItem { media?: CDNMedia; aeskey?: string; file_name?: string; len?: string }

export async function weixinAttachments(msg: WeixinInboundMessage, directory: string, limits: Limits): Promise<ScriptAttachment[]> {
  const results: ScriptAttachment[] = [];
  let remaining = limits.maxBytes;
  for (const item of msg.message.item_list ?? []) {
    if (item.type === 1 || item.text_item) continue;
    const kind = ({ 2: 'image', 3: 'voice', 4: 'file', 5: 'video' } as Record<number, string>)[item.type ?? 0] ?? 'unknown';
    const media = (item.image_item ?? item.file_item ?? item.voice_item ?? item.video_item) as WeixinMediaItem | undefined;
    const name = media?.file_name ?? ({ image: 'image.jpg', voice: 'voice.silk', video: 'video.mp4' } as Record<string, string>)[kind] ?? 'attachment';
    try {
      if (results.length >= limits.maxCount) throw new MediaError('超过单条消息附件数量限制');
      const max = Math.min(remaining, limits.maxFileBytes, kind === 'image' ? limits.imageMaxBytes : Infinity);
      if (max <= 0) throw sizeExceeded(max);
      if (!media?.media) throw new MediaError('微信未提供媒体下载信息');
      const declaredSize = Number(media.len);
      if (Number.isFinite(declaredSize) && declaredSize > max) throw sizeExceeded(max, declaredSize);
      const reference = media.media;
      if (!reference.full_url && !reference.encrypt_query_param) throw new MediaError('微信未提供媒体下载链接');
      const url = reference.full_url ? new URL(reference.full_url) : new URL('https://novac2c.cdn.weixin.qq.com/c2c/download');
      if (!reference.full_url && reference.encrypt_query_param) url.searchParams.set('encrypted_query_param', reference.encrypt_query_param);
      if (url.protocol !== 'https:' || !['novac2c.cdn.weixin.qq.com'].includes(url.hostname) || url.username || url.password || url.port) throw new MediaError('微信媒体下载地址不受支持');
      const encoded = media.aeskey ? Buffer.from(media.aeskey, 'hex') : Buffer.from(reference.aes_key ?? '', 'base64');
      const key = encoded.length === 32 ? Buffer.from(encoded.toString('ascii'), 'hex') : encoded;
      let bytes: Buffer;
      if (kind === 'image' && !media.aeskey && !reference.aes_key) {
        bytes = await boundedDownload(url, max);
      } else {
        if (key.length !== 16) throw new MediaError('微信未提供有效的媒体解密信息');
        const encrypted = await boundedDownload(url, max + 16);
        try {
          const decipher = createDecipheriv('aes-128-ecb', key, null);
          bytes = Buffer.concat([decipher.update(encrypted), decipher.final()]);
        } catch {
          throw new MediaError('媒体解密失败');
        }
      }
      if (bytes.length > max) throw sizeExceeded(max, bytes.length);
      remaining -= bytes.length;
      results.push({ kind, name, path: await saveMedia(directory, bytes, name, kind), size: bytes.length });
    } catch (err) {
      results.push({ kind, name, error: err instanceof MediaError ? err.message : '媒体保存失败' });
    }
  }
  return results;
}

export async function wecomAttachments(msg: WecomKfInboundMessage, client: WecomKfClient, directory: string, limits: Limits): Promise<ScriptAttachment[]> {
  if (msg.msgType === 'text' || msg.msgType === 'link') return [];
  const kind = msg.msgType;
  const media = msg.raw.image ?? msg.raw.voice ?? msg.raw.video ?? msg.raw.file;
  try {
    if (!media?.media_id) throw new Error('Media reference unavailable');
    const url = new URL('https://qyapi.weixin.qq.com/cgi-bin/media/get');
    url.searchParams.set('access_token', await client.getAccessToken());
    url.searchParams.set('media_id', media.media_id);
    const bytes = await boundedDownload(url, Math.min(limits.maxFileBytes, limits.maxBytes, kind === 'image' ? limits.imageMaxBytes : Infinity));
    // The API returns a JSON error body even on HTTP 200.
    if (bytes.subarray(0, 1).toString() === '{') {
      try {
        const parsed = JSON.parse(bytes.toString());
        if (parsed.errcode) return [{ kind, name: kind, error: 'WeCom media API rejected download' }];
      } catch { /* binary file */ }
    }
    const name = ({ image: 'image.jpg', voice: 'voice.amr', video: 'video.mp4' } as Record<string, string>)[kind] ?? 'attachment';
    return [{ kind, name, path: await saveMedia(directory, bytes, name, kind), size: bytes.length }];
  } catch (err) {
    return [{ kind, name: kind, error: err instanceof MediaError ? err.message : 'Media download failed' }];
  }
}
