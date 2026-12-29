import { describe, expect, it } from 'vitest';

import { AutoevalError } from '../src/errors/autoeval-error.js';
import { describeAllowPathProblem, matchesAllowPath } from '../src/pre-execution/path-pattern.js';
import { changedProtectedFields } from '../src/pre-execution/protected-fields.js';
import { parseSuiteManifest } from '../src/suite/manifest.js';

const BASE = `workspace: ws-1
gate:
  minOverall: 4
evals:
  - ./evals/one.json
`;

function manifestWith(preExecution: string): string {
  return `${BASE}preExecution:\n${preExecution}`;
}

function parse(source: string) {
  return parseSuiteManifest(source, '/repo/autoeval.suite.yaml');
}

describe('allowPaths matching', () => {
  it.each([
    ['README.md', 'README.md', true],
    ['README.md', 'docs/README.md', false],
    ['README.md', 'readme.md', false],
    ['docs/**', 'docs/guide.md', true],
    ['docs/**', 'docs/api/v1/index.md', true],
    ['docs/**', 'docs', false],
    ['docs/**', 'documentation/guide.md', false],
    ['docs/**/*.md', 'docs/guide.md', true],
    ['docs/**/*.md', 'docs/api/v1/guide.md', true],
    ['docs/*.md', 'docs/guide.md', true],
    ['docs/*.md', 'docs/api/guide.md', false],
    ['docs/guide.m?', 'docs/guide.md', true],
    ['docs/guide.m?', 'docs/guide.mdx', false],
    ['**/*.md', 'README.md', true],
    ['**/*.md', 'packages/cli/README.md', true],
    ['**/*.md', 'src/prompt.ts', false],
    ['**', 'anything/at/all.txt', true],
  ])('%s matches %s: %s', (pattern, path, expected) => {
    expect(matchesAllowPath(pattern, path)).toBe(expected);
  });

  it.each([
    ['docs/**', 'docs/.secrets/token.txt'],
    ['**/*.md', '.github/pull_request_template.md'],
    ['docs/*', 'docs/.env'],
    ['**', '.github/workflows/gate.yml'],
  ])('wildcard %s does not reach dot path %s', (pattern, path) => {
    expect(matchesAllowPath(pattern, path)).toBe(false);
  });

  it('matches a dot path that is named literally', () => {
    expect(matchesAllowPath('.github/ISSUE_TEMPLATE/*.md', '.github/ISSUE_TEMPLATE/bug.md')).toBe(
      true,
    );
  });

  it('stays fast on patterns that cause exponential backtracking elsewhere', () => {
    const started = performance.now();
    expect(matchesAllowPath(`${'*a'.repeat(30)}b`, 'a'.repeat(5_000))).toBe(false);
    expect(matchesAllowPath(`${'**/'.repeat(40)}x`, `${'d/'.repeat(200)}y`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('allowPaths validation', () => {
  it.each([
    ['/etc/passwd', 'relative'],
    ['C:/repo/README.md', 'relative'],
    ['../outside.md', '. or ..'],
    ['docs/../src/prompt.ts', '. or ..'],
    ['./README.md', '. or ..'],
    ['!docs/**', 'negated'],
    ['docs\\guide.md', 'separator'],
    ['docs/{a,b}.md', 'braces'],
    ['docs/[ab].md', 'braces'],
    ['docs//guide.md', 'empty'],
    ['docs/', 'empty'],
    ['docs/a**', 'whole path segment'],
    [' README.md', 'whitespace'],
    ['READ\u0007ME.md', 'control'],
  ])('rejects %s', (pattern, expected) => {
    expect(describeAllowPathProblem(pattern)).toContain(expected);
  });

  it.each(['README.md', 'docs/**', '**/*.md', 'docs/guide.m?', '.github/CODEOWNERS'])(
    'accepts %s',
    (pattern) => {
      expect(describeAllowPathProblem(pattern)).toBeUndefined();
    },
  );
});

describe('preExecution in the suite manifest', () => {
  it('parses a suite-level policy and keeps declared eval paths', () => {
    const manifest = parse(
      manifestWith('  allowPaths:\n    - README.md\n    - docs/**\n  evidenceMaxAgeHours: 24\n'),
    );
    expect(manifest.preExecution).toEqual({
      allowPaths: ['README.md', 'docs/**'],
      evidenceMaxAgeHours: 24,
    });
    expect(manifest.entries[0]?.declaredFile).toBe('./evals/one.json');
  });

  it('leaves preExecution absent when the manifest does not declare it', () => {
    expect(parse(BASE).preExecution).toBeUndefined();
  });

  it.each([
    ['an empty allow list', '  allowPaths: []\n  evidenceMaxAgeHours: 24\n'],
    ['a missing allow list', '  evidenceMaxAgeHours: 24\n'],
    ['a zero age', '  allowPaths: [README.md]\n  evidenceMaxAgeHours: 0\n'],
    ['a fractional age', '  allowPaths: [README.md]\n  evidenceMaxAgeHours: 1.5\n'],
    ['a missing age', '  allowPaths: [README.md]\n'],
    ['an unknown key', '  allowPaths: [README.md]\n  evidenceMaxAgeHours: 24\n  skip: true\n'],
    ['an absolute path', '  allowPaths: [/etc/hosts]\n  evidenceMaxAgeHours: 24\n'],
    ['a traversal', '  allowPaths: [docs/../src/x.ts]\n  evidenceMaxAgeHours: 24\n'],
    ['a negated pattern', "  allowPaths: ['!src/**']\n  evidenceMaxAgeHours: 24\n"],
  ])('rejects %s as invalid configuration with exit code 2', (_label, preExecution) => {
    let error: unknown;
    try {
      parse(manifestWith(preExecution));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AutoevalError);
    expect(error).toMatchObject({
      kind: 'validation',
      code: 'INVALID_SUITE_MANIFEST_SCHEMA',
      exitCode: 2,
    });
  });

  it('does not accept per-eval pre-execution rules', () => {
    const source = `workspace: ws-1
evals:
  - file: ./evals/one.json
    preExecution:
      allowPaths: [README.md]
      evidenceMaxAgeHours: 24
`;
    expect(() => parse(source)).toThrow(AutoevalError);
  });
});

describe('protected manifest fields', () => {
  const policy = '  allowPaths: [README.md, docs/**]\n  evidenceMaxAgeHours: 24\n';
  const trusted = parse(manifestWith(policy));

  it('finds no difference for an identical manifest with equivalent spellings', () => {
    const candidate = parse(
      `workspace: ws-1
gate:
  minOverall: 4.0
evals:
  - evals/one.json
preExecution:
  allowPaths: [docs/**, README.md, README.md]
  evidenceMaxAgeHours: 24
`,
    );
    expect(changedProtectedFields(candidate, trusted)).toEqual([]);
  });

  // The fingerprint only protects ALLOW: an evaluation in another workspace
  // could be judged by other settings and still pass.
  it('protects the workspace', () => {
    const candidate = parse(manifestWith(policy).replace('ws-1', 'ws-2'));
    expect(changedProtectedFields(candidate, trusted)).toEqual(['workspace']);
  });

  it('ignores a workspace change that --workspace overrides in both runs', () => {
    const candidate = parse(manifestWith(policy).replace('ws-1', 'ws-2'));
    expect(changedProtectedFields(candidate, trusted, 'ws-3')).toEqual([]);
  });

  it('reports a moved threshold with the same effect as unchanged', () => {
    const candidate = parse(
      `workspace: ws-1
evals:
  - file: ./evals/one.json
    gate:
      minOverall: 4
preExecution:
${policy}`,
    );
    expect(changedProtectedFields(candidate, trusted)).toEqual([]);
  });

  it('reports membership, gate, and policy changes separately', () => {
    expect(
      changedProtectedFields(parse(manifestWith(policy).replace('one.json', 'two.json')), trusted),
    ).toEqual(['suite membership', 'gate policies']);
    expect(
      changedProtectedFields(
        parse(manifestWith(policy).replace('minOverall: 4', 'minOverall: 3.9')),
        trusted,
      ),
    ).toEqual(['gate policies']);
    expect(
      changedProtectedFields(parse(manifestWith(policy.replace('24', '48'))), trusted),
    ).toEqual(['pre-execution policy']);
    expect(changedProtectedFields(parse(BASE), trusted)).toEqual(['pre-execution policy']);
  });
});
