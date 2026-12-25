import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseRunEvent, type RunEvent } from './schema.js';

export interface StoreOptions {
  /** Rotate the active log once it exceeds this many bytes. Default 5 MiB. */
  maxBytes?: number;
  /** Override the quarantine file path. Defaults to `<log>.quarantine`. */
  quarantinePath?: string;
}

export interface CorruptLine {
  line: number;
  raw: string;
  reason: string;
}

export interface ReadResult {
  events: RunEvent[];
  corrupt: CorruptLine[];
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export class JsonlStore {
  readonly path: string;
  readonly maxBytes: number;
  readonly quarantinePath: string;

  constructor(path: string, opts: StoreOptions = {}) {
    this.path = path;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.quarantinePath = opts.quarantinePath ?? `${path}.quarantine`;
  }

  private ensureDir(): void {
    mkdirSync(dirname(this.path), { recursive: true });
  }

  /** Rotate the active log into a timestamped archive if it exceeds maxBytes. */
  rotateIfNeeded(): string | null {
    if (!existsSync(this.path)) return null;
    const size = statSync(this.path).size;
    if (size < this.maxBytes) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archive = join(dirname(this.path), `${basename(this.path)}.${stamp}.archive`);
    renameSync(this.path, archive);
    return archive;
  }

  /** Append one validated event. Single write syscall; rotates first if oversized. */
  append(input: unknown): RunEvent {
    const event = parseRunEvent(input);
    this.ensureDir();
    this.rotateIfNeeded();
    const line = JSON.stringify(event) + '\n';
    appendFileSync(this.path, line, { encoding: 'utf8', flag: 'a' });
    return event;
  }

  /** Read all events; corrupt lines are reported and quarantined, never thrown. */
  readAll(): ReadResult {
    if (!existsSync(this.path)) return { events: [], corrupt: [] };
    const raw = readFileSync(this.path, 'utf8');
    const lines = raw.split('\n');
    const events: RunEvent[] = [];
    const corrupt: CorruptLine[] = [];
    lines.forEach((rawLine, idx) => {
      const lineNo = idx + 1;
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;
      try {
        const parsed = JSON.parse(trimmed);
        events.push(parseRunEvent(parsed));
      } catch (err) {
        corrupt.push({ line: lineNo, raw: trimmed, reason: err instanceof Error ? err.message : String(err) });
      }
    });
    if (corrupt.length > 0) this.quarantine(corrupt);
    return { events, corrupt };
  }

  /** Return the last n valid events (in file order). */
  tail(n: number): RunEvent[] {
    const { events } = this.readAll();
    return events.slice(-Math.max(0, n));
  }

  /** Append corrupt lines to the quarantine file (append-only, never deletes). */
  private quarantine(corrupt: CorruptLine[]): void {
    this.ensureDir();
    const existing = existsSync(this.quarantinePath) ? readFileSync(this.quarantinePath, 'utf8') : '';
    const stamp = new Date().toISOString();
    const fresh = corrupt.filter((c) => !existing.includes(c.raw));
    if (fresh.length === 0) return;
    const block = fresh
      .map((c) => `# quarantined ${stamp} line ${c.line}: ${c.reason}\n${c.raw}\n`)
      .join('');
    appendFileSync(this.quarantinePath, block, { encoding: 'utf8', flag: 'a' });
  }

  /** Write a fresh log file (used by tests/tools). */
  writeRaw(content: string): void {
    this.ensureDir();
    writeFileSync(this.path, content, 'utf8');
  }
}
