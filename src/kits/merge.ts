/**
 * Minimal line-based three-way merge for kit documents.
 *
 * Kit sources ship with `AGENTS.md` / `README.md` that users are expected to
 * edit (accounts, categories, local conventions). `kit update` therefore may not
 * simply overwrite them, and copying every new file as `.new` would leave the
 * user with two half-documents. This computes a real merge against the shipped
 * baseline, and reports a conflict only when both sides changed the same lines.
 *
 * Deliberately small: LCS over lines, no diff heuristics, no other deps. Docs
 * are a few hundred lines, so the O(n*m) table is fine; callers must check
 * `mergeSupported` before handing over huge files.
 */

export interface MergeOutcome {
  text: string;
  conflicts: number;
}

export const CONFLICT_OURS = '<<<<<<< 本地修改';
export const CONFLICT_SEPARATOR = '=======';
export const CONFLICT_THEIRS = '>>>>>>> 新版本';

interface Hunk {
  /** First replaced line in the base document. */
  start: number;
  /** One past the last replaced base line. */
  end: number;
  /** Lines this side has instead. */
  lines: string[];
}

interface Group {
  end: number;
  lines: string[];
  next: number;
}

/** Guard against pathological inputs; docs never come close. */
export const MERGE_LINE_LIMIT = 4000;

export function mergeSupported(base: string, ours: string, theirs: string): boolean {
  const limit = MERGE_LINE_LIMIT;
  return countLines(base) <= limit && countLines(ours) <= limit && countLines(theirs) <= limit;
}

function countLines(text: string): number {
  let count = 1;
  for (const char of text) if (char === '\n') count++;
  return count;
}

function diff(base: readonly string[], side: readonly string[]): Hunk[] {
  const n = base.length;
  const m = side.length;
  // lcs[i][j] = LCS length of base[i..] and side[j..], flattened.
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = base[i] === side[j]
        ? lcs[(i + 1) * width + j + 1]! + 1
        : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: { start: number; lines: string[] } | undefined;
  const flush = (end: number): void => {
    if (open) {
      hunks.push({ start: open.start, end, lines: open.lines });
      open = undefined;
    }
  };
  while (i < n && j < m) {
    if (base[i] === side[j]) {
      flush(i);
      i++;
      j++;
      continue;
    }
    const region = (open ??= { start: i, lines: [] });
    if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      i++;
    } else {
      region.lines.push(side[j]!);
      j++;
    }
  }
  while (i < n) {
    if (!open) open = { start: i, lines: [] };
    i++;
  }
  while (j < m) {
    // i has reached the end of the base document; a trailing insertion starts there.
    const region = (open ??= { start: i, lines: [] });
    region.lines.push(side[j]!);
    j++;
  }
  flush(n);
  return hunks;
}

function nextGroup(hunks: readonly Hunk[], index: number, position: number): Group | undefined {
  const first = hunks[index];
  if (!first || first.start > position) return undefined;
  let end = first.end;
  const lines = [...first.lines];
  let cursor = index + 1;
  // Chain hunks that touch this one (adjacent edits are still one region).
  while (cursor < hunks.length && hunks[cursor]!.start <= end) {
    const hunk = hunks[cursor]!;
    lines.push(...hunk.lines);
    end = Math.max(end, hunk.end);
    cursor++;
  }
  return { end, lines, next: cursor };
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

export function mergeThreeWay(base: string, ours: string, theirs: string): MergeOutcome {
  if (ours === theirs) return { text: ours, conflicts: 0 };
  if (ours === base) return { text: theirs, conflicts: 0 };
  if (theirs === base) return { text: ours, conflicts: 0 };

  const baseLines = base.split('\n');
  const ourHunks = diff(baseLines, ours.split('\n'));
  const theirHunks = diff(baseLines, theirs.split('\n'));
  const out: string[] = [];
  let conflicts = 0;
  let p = 0;
  let oi = 0;
  let ti = 0;
  for (;;) {
    const o = nextGroup(ourHunks, oi, p);
    const t = nextGroup(theirHunks, ti, p);
    if (!o && !t) {
      if (p >= baseLines.length) break;
      out.push(baseLines[p]!);
      p++;
      continue;
    }
    if (o && !t) {
      out.push(...o.lines);
      p = Math.max(p, o.end);
      oi = o.next;
      continue;
    }
    if (!o && t) {
      out.push(...t.lines);
      p = Math.max(p, t.end);
      ti = t.next;
      continue;
    }
    if (o && t) {
      if (o.end === t.end && sameLines(o.lines, t.lines)) {
        out.push(...o.lines);
      } else {
        conflicts++;
        out.push(CONFLICT_OURS, ...o.lines, CONFLICT_SEPARATOR, ...t.lines, CONFLICT_THEIRS);
      }
      p = Math.max(p, o.end, t.end);
      oi = o.next;
      ti = t.next;
    }
  }
  return { text: out.join('\n'), conflicts };
}
