import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeCheck } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', 'src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...collectTsFiles(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('core purity', () => {
  it('smoke check passes', () => {
    expect(smokeCheck().ok).toBe(true);
  });

  it('core source imports no DOM or VS Code modules', () => {
    const files = collectTsFiles(srcDir);
    expect(files.length).toBeGreaterThan(0);
    const forbidden = [/from\s+['"]vscode['"]/, /from\s+['"]@vscode/, /\bdocument\b/, /\bwindow\b/, /\bnavigator\b/, /\blocalStorage\b/, /\bHTMLElement\b/, /\bNodeJS\.DOM/];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const re of forbidden) {
        expect(src, `${f} matches forbidden pattern ${re}`).not.toMatch(re);
      }
    }
  });
});
