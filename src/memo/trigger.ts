import { DEFAULT_MEMO_TRIGGER } from './config';

/**
 * Characters that may stand between the trigger word and the note body.
 *
 * Speech-to-text likes to insert punctuation ("随手记，我忽然想到…"), so the
 * separator has to be stripped together with the trigger. The same set is used
 * to decide that the trigger really ended there: `随手记录` must not match.
 */
const SEPARATOR = /[\s:：,，。.、;；!！?？~～\-—…·"'“”‘’()（）[\]【】]/;
const LEADING_SEPARATORS = /^[\s:：,，。.、;；!！?？~～\-—…·"'“”‘’()（）[\]【】]+/u;
/** Filler people actually say: "随手记一下：…". */
const LEADING_FILLER = /^一下/;

export interface MemoTriggerMatch {
  /** Message text with the trigger, separator and filler removed. May be empty. */
  rest: string;
}

/**
 * Match {@link trigger} at the very start of a message.
 *
 * Returns `undefined` when this is ordinary conversation, so the caller can
 * hand the message to the agent untouched.
 */
export function matchMemoTrigger(
  text: string,
  trigger: string = DEFAULT_MEMO_TRIGGER,
): MemoTriggerMatch | undefined {
  const body = text.replace(/^\s+/, '');
  if (body === '' || trigger === '' || !body.startsWith(trigger)) return undefined;

  const afterTrigger = body.slice(trigger.length);
  // "随手记一下：…" is the natural spoken form, so the filler counts as a
  // boundary even though it is not punctuation.
  const filler = afterTrigger.startsWith('一下');
  const next = afterTrigger[0];
  if (next !== undefined && !filler && !SEPARATOR.test(next)) return undefined;

  let rest = filler ? afterTrigger.slice('一下'.length) : afterTrigger;
  rest = rest.replace(LEADING_SEPARATORS, '');
  if (LEADING_FILLER.test(rest)) rest = rest.replace(LEADING_FILLER, '');
  rest = rest.replace(LEADING_SEPARATORS, '');
  return { rest: rest.trim() };
}
