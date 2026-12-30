import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { scanPublicData } from '../scripts/check-public-data.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function scan(root: string) {
  return scanPublicData(root);
}

describe('public data sanitization', () => {
  it('runs from another directory against the repository root', () => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/check-public-data.mjs', import.meta.url))],
      {
        cwd: tmpdir(),
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Public data surface is clean');
    expect(result.stderr).toBe('');
  });

  it('reports violations when invoked with an explicit root', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-cli-'));
    writeFileSync(join(root, 'README.md'), 'Contact developer@company.com');
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/check-public-data.mjs', import.meta.url)), root],
      {
        cwd: tmpdir(),
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('README.md:1');
  });

  it('scans relocated policy documents and the example environment file', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-moved-'));
    mkdirSync(join(root, '.github'), { recursive: true });
    mkdirSync(join(root, 'examples/ci-gate-demo'), { recursive: true });
    for (const file of [
      '.github/CONTRIBUTING.md',
      '.github/SECURITY.md',
      'examples/ci-gate-demo/.env.example',
    ]) {
      writeFileSync(join(root, file), 'Contact developer@company.com');
    }

    expect(
      scan(root)
        .map((violation) => violation.file)
        .sort(),
    ).toEqual([
      '.github/CONTRIBUTING.md',
      '.github/SECURITY.md',
      'examples/ci-gate-demo/.env.example',
    ]);
  });

  it('finds no real-looking identifiers in the public data surface', () => {
    expect(scan(REPO_ROOT)).toEqual([]);
  });

  it('flags real-looking UUIDs, emails, and credentials in public files', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-'));
    mkdirSync(join(root, 'examples'), { recursive: true });
    writeFileSync(
      join(root, 'examples', 'bad.json'),
      JSON.stringify({
        judgeModelId: '02b45174-dad8-4f1a-8174-281430b552e4',
        contact: 'developer@company.com',
        apiKey: 'pl_sk_liveCredential12345',
        userSystemId: 'system-9182',
      }),
    );

    const violations = scan(root);
    const rules = violations.map((violation) => violation.rule);

    expect(rules).toContain('non-synthetic UUID');
    expect(rules).toContain('non-reserved email domain');
    expect(rules).toContain('Plumloom CLI key');
    expect(rules).toContain('userSystemId value');
    expect(violations.every((violation) => !('value' in violation))).toBe(true);
  });

  it('scans the root README but ignores local-only configured-run fixtures', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-root-'));
    mkdirSync(join(root, 'packages/cli/src/json/local'), { recursive: true });
    writeFileSync(join(root, 'README.md'), 'Contact developer@company.com');
    writeFileSync(
      join(root, 'packages/cli/src/json/local/local.json'),
      JSON.stringify({ userSystemId: 'local-account' }),
    );

    expect(scan(root)).toEqual([
      expect.objectContaining({ file: 'README.md', rule: 'non-reserved email domain' }),
    ]);
  });

  it('scans public test source and test fixtures', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-tests-'));
    mkdirSync(join(root, 'packages/cli/tests/fixtures'), { recursive: true });
    writeFileSync(
      join(root, 'packages/cli/tests/leak.test.ts'),
      "const judgeModelId = '02b45174-dad8-4f1a-8174-281430b552e4';",
    );
    writeFileSync(
      join(root, 'packages/cli/tests/fixtures/session.jsonl'),
      JSON.stringify({ apiKey: 'pl_sk_fixtureCredential12345' }),
    );

    const violations = scan(root);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'packages/cli/tests/leak.test.ts',
          rule: 'non-synthetic UUID',
        }),
        expect.objectContaining({
          file: 'packages/cli/tests/fixtures/session.jsonl',
          rule: 'Plumloom CLI key',
        }),
      ]),
    );
  });

  it('limits approved findings to an exact file, rule, value, and occurrence count', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-deferred-'));
    mkdirSync(join(root, 'packages/cli/tests'), { recursive: true });
    writeFileSync(
      join(root, 'packages/cli/tests/auth.test.ts'),
      "const existing = 'pl_sk_should_not_be_used'; const duplicate = 'pl_sk_should_not_be_used'; const changed = 'pl_sk_should_not_be_used2';",
    );
    writeFileSync(
      join(root, 'packages/cli/tests/other.test.ts'),
      "const moved = 'pl_sk_should_not_be_used';",
    );

    const violations = scan(root);
    expect(violations).toHaveLength(3);
    expect(
      violations.filter((violation) => violation.file === 'packages/cli/tests/auth.test.ts'),
    ).toHaveLength(2);
    expect(violations).toContainEqual(
      expect.objectContaining({
        file: 'packages/cli/tests/other.test.ts',
        rule: 'Plumloom CLI key',
      }),
    );
  });

  it('allows only the expected occurrences of approved public publisher metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-metadata-'));
    writeFileSync(
      join(root, 'README.md'),
      'Image 4dfac43a-3934-463d-a8d8-4516fd625004. Contact support@plumloom.ai or support@plumloom.ai. Duplicate support@plumloom.ai.',
    );
    writeFileSync(join(root, 'plugin.json'), '{"email":"support@plumloom.ai"}');

    expect(scan(root)).toEqual([
      expect.objectContaining({
        file: 'README.md',
        rule: 'non-reserved email domain',
      }),
    ]);
  });

  it('scans the agent skill package files', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-skill-'));
    mkdirSync(join(root, 'skills/autoeval'), { recursive: true });
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    writeFileSync(join(root, 'skills/autoeval/SKILL.md'), 'Contact developer@company.com');
    writeFileSync(
      join(root, 'mcp.json'),
      JSON.stringify({ env: { AUTOEVAL_API_KEY: 'pl_sk_liveCredential12345' } }),
    );
    writeFileSync(
      join(root, '.claude-plugin/plugin.json'),
      JSON.stringify({ workspace: '02b45174-dad8-4f1a-8174-281430b552e4' }),
    );

    expect(scan(root)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'skills/autoeval/SKILL.md',
          rule: 'non-reserved email domain',
        }),
        expect.objectContaining({ file: 'mcp.json', rule: 'Plumloom CLI key' }),
        expect.objectContaining({
          file: '.claude-plugin/plugin.json',
          rule: 'non-synthetic UUID',
        }),
      ]),
    );
  });

  it('accepts synthetic placeholders', () => {
    const root = mkdtempSync(join(tmpdir(), 'public-data-ok-'));
    mkdirSync(join(root, 'examples'), { recursive: true });
    writeFileSync(
      join(root, 'examples', 'good.json'),
      JSON.stringify({
        judgeModelId: '11111111-1111-4111-8111-111111111111',
        primaryModelId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        contact: 'jane@example.com',
      }),
    );

    expect(scan(root)).toEqual([]);
  });
});
