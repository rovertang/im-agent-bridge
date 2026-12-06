import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weixinAttachments } from '../../../src/plugins/inbound-media';

afterEach(() => vi.unstubAllGlobals());

describe('Weixin inbound media', () => {
  it('decrypts original bytes in all four supported wire types', async () => {
    const root = await mkdtemp(join(tmpdir(), 'media-test-'));
    try {
      const key = randomBytes(16);
      const raw = Buffer.from('example media bytes');
      const cipher = createCipheriv('aes-128-ecb', key, null);
      const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(encrypted))));
      const media = { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download', aes_key: key.toString('base64') };
      const result = await weixinAttachments({
        peer: 'sender', receivedAt: 1, message: { item_list: [
          { type: 2, image_item: { media } },
          { type: 3, voice_item: { media } },
          { type: 4, file_item: { media, file_name: 'example.bin' } },
          { type: 5, video_item: { media } },
        ] },
      }, root, { maxCount: 4, maxBytes: 1024, maxFileBytes: 512, imageMaxBytes: 512 });
      expect(result.map(a => a.kind)).toEqual(['image', 'voice', 'file', 'video']);
      for (const attachment of result) expect(await readFile(attachment.path!)).toEqual(raw);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('reports a missing media reference without claiming a saved file', async () => {
    const result = await weixinAttachments({
      peer: 'sender', receivedAt: 1, message: { item_list: [{ type: 2 }] },
    }, tmpdir(), { maxCount: 1, maxBytes: 1024, maxFileBytes: 512, imageMaxBytes: 512 });
    expect(result[0]?.error).toBeTruthy();
    expect(result[0]?.path).toBeUndefined();
  });
});

describe('media failure diagnostics', () => {
  it('rejects an oversized declared file before downloading, with the limit', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await weixinAttachments({
      peer: 'sender', receivedAt: 1, message: { item_list: [
        { type: 4, file_item: { file_name: 'example.raw', len: String(32 * 1024 * 1024), media: {} } },
      ] },
    }, tmpdir(), { maxCount: 10, maxBytes: 100 * 1024 * 1024, maxFileBytes: 25 * 1024 * 1024, imageMaxBytes: 25 * 1024 * 1024 });
    expect(result[0]?.error).toContain('25 MiB');
    expect(result[0]?.error).toContain('32 MiB');
    expect(result[0]?.path).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports HTTP errors without revealing the signed request URL', async () => {
    const key = randomBytes(16);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
    const result = await weixinAttachments({
      peer: 'sender', receivedAt: 1, message: { item_list: [
        { type: 4, file_item: { file_name: 'example.raw', media: {
          full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download',
          aes_key: key.toString('base64'),
        } } },
      ] },
    }, tmpdir(), { maxCount: 10, maxBytes: 1024, maxFileBytes: 1024, imageMaxBytes: 1024 });
    expect(result[0]?.error).toBe('媒体下载 HTTP 403');
  });
});
