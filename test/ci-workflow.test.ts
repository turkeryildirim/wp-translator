import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf-8');

describe('the release workflow checks what ships', () => {
  const workflow = read('.github/workflows/release.yml');

  it('type-checks the panel through the script that includes .vue files', () => {
    expect(workflow).toContain('pnpm run typecheck:panel');
    // `tsconfig.json` includes no .vue file, so that step checked nothing of the panel.
    expect(workflow).not.toMatch(/vue-tsc --noEmit -p tsconfig\.json/);
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['typecheck:panel']).toContain('tsconfig.panel.json');
  });

  it('still runs the tests and the server type check', () => {
    expect(workflow).toContain('pnpm test');
    expect(workflow).toContain('pnpm run typecheck\n');
  });
});
