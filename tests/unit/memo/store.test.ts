import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendMemo,
  isoWithOffset,
  memoFilePath,
  memoId,
} from '../../../src/memo/store';

const roots: string[] = [];

async function makeDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-memo-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const AT = new Date('2026-12-18T01:47:12.000Z'); // 09:47:12 in Asia/Shanghai

describe('memo store', () => {
  it('writes one day file per local date and prepends new entries', async () => {
    const dir = await makeDir();

    const first = await appendMemo({
      dir, text: '第一条', key: 'wx:msg-1', now: AT, timezone: 'Asia/Shanghai',
    });
    const second = await appendMemo({
      dir, text: '第二条', key: 'wx:msg-2',
      now: new Date('2026-12-18T02:15:00.000Z'), timezone: 'Asia/Shanghai',
    });

    expect(first.path).toBe(join(dir, '2026', '1218.md'));
    expect(first.time).toBe('09:47:12');
    expect(second.time).toBe('10:15:00');

    const body = await readFile(first.path, 'utf8');
    expect(body.indexOf('第二条')).toBeLessThan(body.indexOf('第一条'));
    expect(body).toContain('## 09:47:12');
    expect(body).toContain(`<!-- memo:${memoId('wx:msg-1')} at:2026-12-18T09:47:12+08:00 -->`);
    expect(body).toContain(`<!-- /memo:${memoId('wx:msg-2')} -->`);
  });

  it('writes the note body verbatim', async () => {
    const dir = await makeDir();
    const text = '第一行\n\n第三行，标点不动。';
    const { path } = await appendMemo({ dir, text, key: 'k', now: AT, timezone: 'Asia/Shanghai' });

    expect(await readFile(path, 'utf8')).toContain(text);
  });

  it('is idempotent per message id', async () => {
    const dir = await makeDir();
    const input = { dir, text: '只该出现一次', key: 'wx:dup', now: AT, timezone: 'Asia/Shanghai' };

    expect((await appendMemo(input)).created).toBe(true);
    expect((await appendMemo(input)).created).toBe(false);

    const body = await readFile(join(dir, '2026', '1218.md'), 'utf8');
    expect(body.match(/只该出现一次/g)).toHaveLength(1);
  });

  it('keeps concurrent appends in one file', async () => {
    const dir = await makeDir();
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => appendMemo({
        dir, text: `并发 ${index}`, key: `k-${index}`, now: AT, timezone: 'Asia/Shanghai',
      })),
    );

    const body = await readFile(join(dir, '2026', '1218.md'), 'utf8');
    for (let index = 0; index < 6; index++) expect(body).toContain(`并发 ${index}`);
  });

  it('rolls the day file over at local midnight, not UTC midnight', async () => {
    const dir = await makeDir();
    // 16:30Z is 00:30 next day in Asia/Shanghai.
    const { path, time } = await appendMemo({
      dir, text: '跨零点', key: 'k', now: new Date('2026-12-18T16:30:00.000Z'),
      timezone: 'Asia/Shanghai',
    });

    expect(path).toBe(join(dir, '2026', '1219.md'));
    expect(time).toBe('00:30:00');
    expect(await readFile(path, 'utf8')).toContain('at:2026-12-19T00:30:00+08:00');
  });

  it('formats an ISO timestamp with the local offset', () => {
    expect(isoWithOffset(AT, 'Asia/Shanghai')).toBe('2026-12-18T09:47:12+08:00');
    expect(isoWithOffset(AT, 'UTC')).toBe('2026-12-18T01:47:12+00:00');
    expect(memoFilePath('/notes', AT, 'Asia/Shanghai')).toBe(join('/notes', '2026', '1218.md'));
  });

  it('rejects an empty note', async () => {
    const dir = await makeDir();
    await expect(appendMemo({ dir, text: '   ', key: 'k', now: AT })).rejects.toThrow(/empty/);
  });
});
