import { describe, expect, it } from 'vitest';
import {
  CONFLICT_OURS,
  CONFLICT_SEPARATOR,
  CONFLICT_THEIRS,
  mergeSupported,
  mergeThreeWay,
} from '../../../src/kits/merge';

const BASE = ['# 标题', '', '第一段。', '第二段。', '第三段。', ''].join('\n');

describe('three-way merge', () => {
  it('keeps both sides when they edit different lines', () => {
    const ours = BASE.replace('第一段。', '第一段（本地改）。');
    const theirs = BASE.replace('第三段。', '第三段（新版本）。');
    const result = mergeThreeWay(BASE, ours, theirs);
    expect(result.conflicts).toBe(0);
    expect(result.text).toContain('第一段（本地改）。');
    expect(result.text).toContain('第三段（新版本）。');
  });

  it('accepts the same edit made on both sides once', () => {
    const ours = BASE.replace('第二段。', '第二段（一致改）。');
    const theirs = BASE.replace('第二段。', '第二段（一致改）。');
    const result = mergeThreeWay(BASE, ours, theirs);
    expect(result.conflicts).toBe(0);
    expect(result.text.match(/第二段（一致改）。/g)).toHaveLength(1);
  });

  it('reports a conflict when both sides change the same lines differently', () => {
    const ours = BASE.replace('第二段。', '本地版本。');
    const theirs = BASE.replace('第二段。', '上游版本。');
    const result = mergeThreeWay(BASE, ours, theirs);
    expect(result.conflicts).toBe(1);
    expect(result.text).toContain(CONFLICT_OURS);
    expect(result.text).toContain('本地版本。');
    expect(result.text).toContain(CONFLICT_SEPARATOR);
    expect(result.text).toContain('上游版本。');
    expect(result.text).toContain(CONFLICT_THEIRS);
  });

  it('merges an insertion on one side with a deletion on the other', () => {
    const ours = BASE.replace('第三段。\n', '第三段。\n新增一行。\n');
    const theirs = BASE.replace('第三段。\n', '');
    const result = mergeThreeWay(BASE, ours, theirs);
    expect(result.conflicts).toBe(0);
    expect(result.text).toContain('新增一行。');
    expect(result.text).not.toContain('第三段。');
  });

  it('handles documents without trailing newlines and identical sides', () => {
    expect(mergeThreeWay('a\nb', 'a\nb', 'a\nb')).toEqual({ text: 'a\nb', conflicts: 0 });
    expect(mergeThreeWay('a\nb', 'a\nb', 'a\nc')).toEqual({ text: 'a\nc', conflicts: 0 });
  });

  it('refuses documents that are too large to merge', () => {
    const big = `${'x\n'.repeat(5000)}`;
    expect(mergeSupported(big, big, big)).toBe(false);
    expect(mergeSupported(BASE, BASE, BASE)).toBe(true);
  });
});
