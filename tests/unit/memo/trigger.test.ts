import { describe, expect, it } from 'vitest';
import { matchMemoTrigger } from '../../../src/memo/trigger';

describe('memo trigger', () => {
  it('strips the trigger and the separator speech-to-text leaves behind', () => {
    expect(matchMemoTrigger('随手记：今天想到一件事')).toEqual({ rest: '今天想到一件事' });
    expect(matchMemoTrigger('随手记，我忽然想到')).toEqual({ rest: '我忽然想到' });
    expect(matchMemoTrigger('随手记 今天的账没记')).toEqual({ rest: '今天的账没记' });
    expect(matchMemoTrigger('随手记\n第二行也算')).toEqual({ rest: '第二行也算' });
    expect(matchMemoTrigger('  随手记：前面有空格')).toEqual({ rest: '前面有空格' });
  });

  it('eats the spoken filler "一下"', () => {
    expect(matchMemoTrigger('随手记一下：周的计划')).toEqual({ rest: '周的计划' });
    expect(matchMemoTrigger('随手记一下这个')).toEqual({ rest: '这个' });
  });

  it('returns an empty body when only the trigger was said', () => {
    expect(matchMemoTrigger('随手记')).toEqual({ rest: '' });
    expect(matchMemoTrigger('随手记：')).toEqual({ rest: '' });
  });

  it('does not match when the trigger is not the first word', () => {
    expect(matchMemoTrigger('我想随手记一下')).toBeUndefined();
    expect(matchMemoTrigger('')).toBeUndefined();
  });

  it('requires a boundary so ordinary words are not swallowed', () => {
    expect(matchMemoTrigger('随手记录一下这段代码')).toBeUndefined();
    expect(matchMemoTrigger('随手记住这个')).toBeUndefined();
  });

  it('honours a custom trigger word', () => {
    expect(matchMemoTrigger('备忘：交房租', '备忘')).toEqual({ rest: '交房租' });
    expect(matchMemoTrigger('随手记：交房租', '备忘')).toBeUndefined();
  });
});
