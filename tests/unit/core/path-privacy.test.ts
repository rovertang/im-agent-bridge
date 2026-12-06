import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { displayLocalPath, redactCardPaths, redactLocalPaths } from '../../../src/core/path-privacy';

describe('outbound path privacy', () => {
  it('keeps logical collection paths and public links intact', () => {
    const text = '已记录 /memos/2026/1206.md\n/clips/2026/title/index.md\nhttps://example.org/home/<user>';
    expect(redactLocalPaths(text)).toBe(text);
  });
  it('hides private paths including code spans, URI links and Windows paths', () => {
    const localFile = posix.join('/home', 'example', 'private.txt');
    expect(redactLocalPaths(`文件：${localFile}`)).toBe('文件：[本机路径]');
    expect(redactLocalPaths('saved (file:///var/data/private.txt)')).toBe('saved ([本机路径])');
    expect(redactLocalPaths('saved `/Users/<user>/private folder/file.txt`')).toBe('saved `[本机路径]`');
    expect(redactLocalPaths('saved "C:\\Users\\<user>\\Private Folder\\file.txt"')).toBe('saved "[本机路径]"');
  });
  it('redacts nested card content and preserves workspace aliases', () => {
    expect(redactCardPaths({ elements: [{ content: 'cwd: /mnt/private/work' }], value: { name: 'demo' } })).toEqual({
      elements: [{ content: 'cwd: [本机路径]' }], value: { name: 'demo' },
    });
    expect(displayLocalPath('/custom/private/work')).toBe('…/work');
    expect(displayLocalPath('C:\\Users\\<user>\\work')).toBe('…/work');
  });
});
