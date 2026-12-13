import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, readdir, rm, copyFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { resolveScript } from './store';
import type { ScriptHandler, ScriptMessage, ScriptResult } from './protocol';
import { log } from '../core/logger';

interface Job {
  message: ScriptMessage;
  route: string;
  result?: ScriptResult;
  failed?: boolean;
}

/** Completed or failed jobs are useful for retry/debugging for a short time. */
const JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ScriptContext {
  workspace?: string;
  profileDir?: string;
}

export class ScriptDispatcher {
  private tail = Promise.resolve();
  private stopped = false;
  private child?: ChildProcess;
  private readonly queued = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly directory: string,
    private readonly handler: ScriptHandler,
    private readonly reply: (message: ScriptMessage, route: string, text: string) => Promise<void>,
    private readonly context?: ScriptContext,
  ) {}

  async start(): Promise<void> {
    await resolveScript(this.root, this.handler);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const file of await readdir(this.directory)) {
      if (!file.endsWith('.json')) continue;
      const path = join(this.directory, file);
      const job = JSON.parse(await readFile(path, 'utf8')) as Job;
      if (job.result || job.failed) {
        // Retain a short audit/retry window, then remove message content.
        const info = await stat(path).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > JOB_RETENTION_MS) {
          const attachments = job.message?.attachments ?? [];
          await Promise.all(attachments
            .filter(attachment => attachment.path)
            .map(attachment => rm(attachment.path!, { force: true }).catch(() => undefined)));
          await rm(path, { force: true });
        }
        continue;
      }
      this.schedule(file, job);
    }
  }

  /** Return whether this call queued a job and took ownership of its cleanup. */
  async accept(message: ScriptMessage, route = '', onFinished?: () => Promise<void>): Promise<boolean> {
    if (this.stopped) throw new Error('Script dispatcher stopped');
    const key = createHash('sha256').update(JSON.stringify([message.channel, message.profile, message.scope, message.id])).digest('hex');
    const file = key + '.json';
    if (this.queued.has(file)) return false;
    const path = join(this.directory, file);
    try {
      await stat(path);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (this.queued.has(file)) return false;
    this.queued.add(file);
    try {
      const attachments = await Promise.all(message.attachments.map(async (attachment, index) => {
        if (!attachment.path) return attachment;
        const path = join(this.directory, key + '-' + index + '.media');
        await copyFile(attachment.path, path);
        return { ...attachment, path };
      }));
      const job = { message: { ...message, attachments }, route };
      await writeFileAtomic(path, JSON.stringify(job));
      this.schedule(file, job, onFinished);
      return true;
    } catch (err) {
      this.queued.delete(file);
      throw err;
    }
  }

  private schedule(file: string, job: Job, onFinished?: () => Promise<void>): void {
    this.queued.add(file);
    this.tail = this.tail.then(async () => {
      try {
        if (this.stopped) return;
        const command = job.message.text.trim();
        let result: ScriptResult;
        if (command === '/help' || command === '/status') {
          result = { status: 'ok', reply: '脚本模式。发送文字、链接或附件进行处理。' };
        } else {
          result = await this.execute(job.message);
        }
        if (this.stopped) return;
        const path = join(this.directory, file);
        if (result.status === 'ok') {
          await Promise.all(job.message.attachments.filter(a => a.path).map(a => rm(a.path!, { force: true })));
          // Keep only the completion marker for dedupe. Do not leave the message
          // text, attachment paths or reply route on disk after a successful save.
          await writeFileAtomic(path, JSON.stringify({ result, completedAt: Date.now() }));
        } else {
          await writeFileAtomic(path, JSON.stringify({ ...job, result }));
        }
        await this.reply(job.message, job.route, result.reply).catch(() => log.warn('script', 'reply-failed', { file }));
      } catch (err) {
        if (this.stopped) return;
        log.warn('script', 'job-failed', { file });
        await writeFileAtomic(join(this.directory, file), JSON.stringify({ ...job, failed: true }));
        await this.reply(job.message, job.route, '处理失败，任务已保留，可由管理员重试。').catch(() => undefined);
      } finally {
        this.queued.delete(file);
        await onFinished?.();
      }
    }).catch(() => undefined);
  }

  private async execute(message: ScriptMessage): Promise<ScriptResult> {
    const entry = await resolveScript(this.root, this.handler, message.profile);
    if (this.stopped) throw new Error('Script dispatcher stopped');
    return new Promise((resolve, reject) => {
      const child = spawn(entry.executable, entry.args, {
        cwd: entry.cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
      this.child = child;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const timer = setTimeout(() => child.kill('SIGKILL'), this.handler.timeoutMs ?? 180000);
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65536) child.kill('SIGKILL');
        else chunks.push(chunk);
      });
      child.stdin.on('error', () => undefined);
      child.once('error', reject);
      child.once('close', code => {
        clearTimeout(timer);
        this.child = undefined;
        try {
          if (code !== 0 || bytes > 65536) throw new Error('Script failed');
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ScriptResult;
          if (!['ok', 'partial', 'error'].includes(result.status) || typeof result.reply !== 'string') throw new Error('Invalid script result');
          resolve({ ...result, reply: result.reply.slice(0, 4000) });
        } catch (err) { reject(err); }
      });
      child.stdin.end(JSON.stringify({
        ...message,
        ...(this.context?.workspace ? { workspace: this.context.workspace } : {}),
        ...(this.context?.profileDir ? { profileDir: this.context.profileDir } : {}),
        config: entry.config,
      }));
    });
  }

  async whenIdle(): Promise<void> { await this.tail; }
  async stop(): Promise<void> {
    this.stopped = true;
    this.child?.kill('SIGKILL');
    await this.tail;
  }
}
