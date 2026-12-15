/**
 * Line diff for config backups (ทก. 2.3.8): compares lines *in order* (LCS), like `git diff`.
 *
 * The earlier version compared sets of lines, which misses the most common change on a
 * switch: moving a port to another VLAN. `switchport access vlan 10` and `... vlan 20`
 * both still exist elsewhere in the file, so a set-based diff reports "identical".
 *
 * `added`   = line only in the backup (shown green, "+")
 * `removed` = line only in the current config (shown red, "−")
 */
export type DiffLine = { type: 'added' | 'removed' | 'same'; text: string };

/** Above this many DP cells (~16 MB of Uint32) we skip LCS and mark the changed middle wholesale. */
const MAX_CELLS = 4_000_000;

const norm = (l: string) => l.replace(/\s+$/, '');

export function diffConfigLines(backup: string, current: string): DiffLine[] {
  const a = backup.replace(/\r\n?/g, '\n').split('\n');
  const b = current.replace(/\r\n?/g, '\n').split('\n');

  // Common head and tail are cheap to strip and keep the DP small
  let start = 0;
  while (start < a.length && start < b.length && norm(a[start]) === norm(b[start])) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && norm(a[endA - 1]) === norm(b[endB - 1])) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = a.slice(0, start).map(text => ({ type: 'same' as const, text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n * m > MAX_CELLS) {
    midA.forEach(text => out.push({ type: 'added', text }));
    midB.forEach(text => out.push({ type: 'removed', text }));
  } else {
    // lcs[i][j] = LCS length of midA[i..] and midB[j..]
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] =
          norm(midA[i]) === norm(midB[j])
            ? lcs[(i + 1) * w + j + 1] + 1
            : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && norm(midA[i]) === norm(midB[j])) {
        out.push({ type: 'same', text: midA[i] });
        i++;
        j++;
      } else if (j >= m || (i < n && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
        out.push({ type: 'added', text: midA[i] });
        i++;
      } else {
        out.push({ type: 'removed', text: midB[j] });
        j++;
      }
    }
  }

  a.slice(endA).forEach(text => out.push({ type: 'same', text }));
  return out;
}

export type DiffRow = DiffLine | { type: 'skip'; count: number };

/** Keeps `context` unchanged lines around each change and folds the rest into one "skip" row. */
export function foldUnchanged(lines: DiffLine[], context = 3): DiffRow[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, idx) => {
    if (l.type === 'same') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) keep[k] = true;
  });
  const rows: DiffRow[] = [];
  let skipped = 0;
  lines.forEach((l, idx) => {
    if (keep[idx]) {
      if (skipped) rows.push({ type: 'skip', count: skipped });
      skipped = 0;
      rows.push(l);
    } else {
      skipped++;
    }
  });
  if (skipped) rows.push({ type: 'skip', count: skipped });
  return rows;
}
