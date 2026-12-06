import { posix, win32 } from 'node:path';

/** Display an abbreviated local directory while keeping its actual path internal. */
export function displayLocalPath(path: string): string {
  if (!posix.isAbsolute(path) && !win32.isAbsolute(path)) return path;
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return name ? `…/${name}` : '[本机路径]';
}

const LOCAL_ROOTS = '(?:home|Users|root|tmp|var|private|Volumes|opt|workspace|workspaces|mnt|app|srv|data|media|etc|usr|run|dev|proc|sys|bin|lib)';
const LOCAL_PATH = `(?:/${LOCAL_ROOTS}(?=/|$)|~/|[A-Za-z]:[\\\\/]|file://)`;
const QUOTED_PATH = new RegExp('([`"\'])' + LOCAL_PATH + '[^\\n]*?\\1', 'g');
// Require a text boundary so paths inside ordinary HTTP URLs remain intact.
const UNQUOTED_PATH = new RegExp('(^|[\\s"\'`(=:\\[，。；：（【])' + LOCAL_PATH + '[^\\s"\'`),，。；）】<>]*', 'g');

/** Suppress recognizable host filesystem paths in external text. */
export function redactLocalPaths(text: string, placeholder = '[本机路径]'): string {
  return text
    .replace(QUOTED_PATH, (_, delimiter: string) => `${delimiter}${placeholder}${delimiter}`)
    .replace(UNQUOTED_PATH, (_, prefix: string) => prefix + placeholder);
}

/** Cards are JSON-shaped and can contain paths in several nested fields. */
export function redactCardPaths<T>(card: T): T {
  if (typeof card === 'string') return redactLocalPaths(card) as T;
  if (Array.isArray(card)) return card.map(redactCardPaths) as T;
  if (card && typeof card === 'object') {
    return Object.fromEntries(Object.entries(card).map(([key, value]) => [key, redactCardPaths(value)])) as T;
  }
  return card;
}
