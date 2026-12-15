import { rm } from 'node:fs/promises';
import { promptSection, safeJsonStringify } from '../agent/prompt';
import {
  MessageItemType,
  type WeixinInboundMessage,
} from '../channel/weixin';
import type { AttachmentConfig } from '../config/profile-schema';
import type { AgentAttachment } from '../policy/run-policy';
import type { ScriptAttachment } from '../plugins/protocol';

/**
 * One inbound attachment as the agent sees it.
 *
 * `index` is the 1-based position in the message's `item_list`, so the prompt
 * preserves the order the user sent the files in even when a later download
 * fails. `path` is always a local file the agent can read; failed downloads
 * carry `result: 'failed'` plus the reason instead.
 */
export interface WeixinPromptAttachment {
  index: number;
  kind: string;
  name: string;
  path?: string;
  size?: number;
  result: 'ok' | 'failed';
  error?: string;
}

/** Download one inbound message's attachments (the shared WeChat downloader). */
export type WeixinAttachmentLoader = (
  msg: WeixinInboundMessage,
  directory: string,
  limits: AttachmentConfig,
) => Promise<ScriptAttachment[]>;

const ATTACHMENT_ITEM_TYPES = new Set<number>([
  MessageItemType.IMAGE,
  MessageItemType.VOICE,
  MessageItemType.FILE,
  MessageItemType.VIDEO,
]);

/** True when the message carries something other than plain text items. */
export function hasWeixinAttachments(msg: WeixinInboundMessage): boolean {
  return (msg.message.item_list ?? []).some((item) => {
    if (item.type === MessageItemType.TEXT || item.text_item) return false;
    if (item.type !== undefined && ATTACHMENT_ITEM_TYPES.has(item.type)) return true;
    // Some clients omit `type`; trust the media payload when it is present.
    return Boolean(item.image_item || item.file_item || item.voice_item || item.video_item);
  });
}

/** Map downloader output to the ordered, prompt-facing attachment list. */
export function toPromptAttachments(
  attachments: readonly ScriptAttachment[],
): WeixinPromptAttachment[] {
  return attachments.map((attachment, position) => {
    const base = {
      index: position + 1,
      kind: attachment.kind || 'unknown',
      name: attachment.name || 'attachment',
    };
    if (attachment.path) {
      return {
        ...base,
        path: attachment.path,
        ...(typeof attachment.size === 'number' ? { size: attachment.size } : {}),
        result: 'ok' as const,
      };
    }
    return {
      ...base,
      result: 'failed' as const,
      error: attachment.error || '未取得文件',
    };
  });
}

/** Policy view: accepted only when a readable local file exists. */
export function toPolicyAttachments(
  attachments: readonly WeixinPromptAttachment[],
): AgentAttachment[] {
  return attachments.map((attachment) => ({
    kind: attachment.kind === 'voice' ? 'audio' : attachment.kind,
    requiredness: 'optional',
    decision: attachment.path ? 'accepted' : 'rejected',
    ...(attachment.path ? { path: attachment.path } : {}),
    originalName: attachment.name,
    ...(typeof attachment.size === 'number' ? { size: attachment.size } : {}),
    ...(attachment.error ? { rejectionReason: attachment.error } : {}),
  }));
}

/**
 * Build the user-visible part of an agent run.
 *
 * Text-only runs keep their historical raw-prompt shape; attachment runs get
 * an explicit `<attachments>` JSON block (ordered) followed by `<user_input>`.
 * A message that only contains attachments still reaches the agent with
 * {@link EMPTY_ATTACHMENT_PROMPT} instead of being rejected as "not text".
 */
export const EMPTY_ATTACHMENT_PROMPT = '请看下面的附件。';

export function buildWeixinAgentPrompt(
  userText: string,
  attachments: readonly WeixinPromptAttachment[],
): string {
  const parts: string[] = [];
  if (attachments.length > 0) {
    parts.push(
      '<attachments note="按消息中收到的顺序排列；path 指向本机可读取的临时文件">\n' +
        safeJsonStringify(attachments) +
        '\n</attachments>',
    );
  }
  const text = userText.trim() || (attachments.length > 0 ? EMPTY_ATTACHMENT_PROMPT : '');
  if (text) parts.push(promptSection('user_input', { text }));
  return parts.join('\n\n');
}

/**
 * Remove the temporary files once the agent run has finished.
 *
 * Called from the runner's `finally`, after the agent event stream has ended
 * (including interrupted runs), so no file disappears while the agent is
 * still reading it.
 */
export async function removeWeixinAttachmentFiles(
  attachments: readonly WeixinPromptAttachment[],
): Promise<void> {
  await Promise.all(
    attachments
      .filter((attachment): attachment is WeixinPromptAttachment & { path: string } =>
        typeof attachment.path === 'string' && attachment.path !== '',
      )
      .map((attachment) => rm(attachment.path, { force: true }).catch(() => undefined)),
  );
}
