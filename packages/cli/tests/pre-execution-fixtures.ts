import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SuiteGateResult } from '../src/actions/suite-gate.js';
import { rollUpSuiteDecision, type EvalGateDecision } from '../src/gate/decision.js';
import { buildSuiteEvidence, serializeSuiteEvidence } from '../src/pre-execution/evidence.js';
import { collectSuiteState, type SuiteState } from '../src/pre-execution/suite-state.js';
import { readSuiteManifest, type SuiteManifest } from '../src/suite/manifest.js';

export const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';
export const OTHER_WORKSPACE_ID = '44444444-4444-4444-8444-444444444444';
export const JUDGE_MODEL_ID = '55555555-5555-4555-8555-555555555555';
export const OTHER_JUDGE_MODEL_ID = '66666666-6666-4666-8666-666666666666';
export const REPOSITORY_ID = '987654321';
export const BACKEND_ORIGIN = 'https://api.example.test';
export const CLI_VERSION = '0.0.0-test';
export const NOW = new Date('2026-12-20T12:00:00.000Z');
export const HOUR_MS = 3_600_000;

const temporaryDirectories: string[] = [];

export async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.push(directory);
  return directory;
}

export async function removeTemporaryDirectories(): Promise<void> {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 })),
  );
}

/** A throwaway Git repository driven by the real `git` executable. */
export class TestRepository {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  static async create(): Promise<TestRepository> {
    const repository = new TestRepository(await temporaryDirectory('autoeval-pre-execution-'));
    repository.git(['-c', 'init.defaultBranch=main', 'init', '--quiet']);
    repository.git(['config', 'core.autocrlf', 'false']);
    return repository;
  }

  git(args: readonly string[]): string {
    return execFileSync(
      'git',
      [
        '-c',
        'user.name=Autoeval Test',
        '-c',
        'user.email=autoeval-test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }

  path(relativePath: string): string {
    return join(this.root, ...relativePath.split('/'));
  }

  async write(relativePath: string, content: string): Promise<void> {
    await mkdir(dirname(this.path(relativePath)), { recursive: true });
    await writeFile(this.path(relativePath), content, 'utf8');
  }

  async makeExecutable(relativePath: string): Promise<void> {
    await chmod(this.path(relativePath), 0o755);
    this.git(['update-index', '--chmod=+x', '--', relativePath]);
  }

  /** Records a symbolic link in Git without needing permission to create one on disk. */
  addSymbolicLink(relativePath: string, target: string): void {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: this.root,
      input: target,
      encoding: 'utf8',
    }).trim();
    this.git(['update-index', '--add', '--cacheinfo', `120000,${blob},${relativePath}`]);
  }

  addSubmoduleLink(relativePath: string, commit: string): void {
    this.git(['update-index', '--add', '--cacheinfo', `160000,${commit},${relativePath}`]);
  }

  commit(message: string): string {
    this.git(['add', '-A']);
    this.git(['commit', '--quiet', '--allow-empty', '-m', message]);
    return this.head();
  }

  /** Commits only what is already staged, leaving the working tree as it is. */
  commitStaged(message: string): string {
    this.git(['commit', '--quiet', '-m', message]);
    return this.head();
  }

  head(): string {
    return this.git(['rev-parse', 'HEAD']).trim();
  }
}

export const SUITE_MANIFEST = `workspace: ${WORKSPACE_ID}
gate:
  minOverall: 4
evals:
  - ./evals/support.autoeval.json
preExecution:
  allowPaths:
    - README.md
    - docs/**
  evidenceMaxAgeHours: 24
`;

/** The reference document every eval of the default suite reads. */
export const REFUND_POLICY = '# Refund policy\nRefunds take 30 days.\n';

export function evalFileContent(expected = 'The agent explains the refund window.'): string {
  return `${JSON.stringify(
    {
      methodology: {
        judgeModel: 'Judge',
        judgeModelId: JUDGE_MODEL_ID,
        evaluatorInstructions: 'Grade the answer against the refund policy.',
      },
      configuration: {
        contextName: 'Support conversation',
        contextType: 'conversation',
        artifactFile: './data/conversation.json',
        referenceDocumentFiles: ['../docs/policy/refund.md'],
        expected,
        selectedMetrics: ['factuality'],
      },
    },
    null,
    2,
  )}\n`;
}

/**
 * A repository holding one suite. The reference document lives under
 * `docs/`, which the policy allows, so tests can show that eval inputs still
 * force an evaluation inside allowed directories.
 */
export async function createSuiteRepository(): Promise<TestRepository> {
  const repository = await TestRepository.create();
  await repository.write('autoeval.suite.yaml', SUITE_MANIFEST);
  await repository.write('evals/support.autoeval.json', evalFileContent());
  await repository.write(
    'evals/data/conversation.json',
    `${JSON.stringify({ messages: [{ role: 'user', content: 'Where is my refund?' }] })}\n`,
  );
  await repository.write('docs/policy/refund.md', REFUND_POLICY);
  await repository.write('docs/guide.md', '# Guide\n');
  await repository.write('README.md', '# Example service\n');
  await repository.write('src/prompt.ts', "export const prompt = 'Be helpful.';\n");
  await repository.write('package.json', '{ "name": "example-service", "version": "1.0.0" }\n');
  repository.commit('Initial suite');
  return repository;
}

export function manifestPath(repository: TestRepository): string {
  return repository.path('autoeval.suite.yaml');
}

export async function readManifest(repository: TestRepository): Promise<SuiteManifest> {
  return readSuiteManifest(manifestPath(repository));
}

export async function suiteState(
  repository: TestRepository,
  overrides: { workspaceId?: string; judgeModelId?: string; primaryModelId?: string } = {},
): Promise<SuiteState> {
  const manifest = await readManifest(repository);
  const outcome = await collectSuiteState({
    manifestFile: manifestPath(repository),
    manifest,
    preExecution: manifest.preExecution,
    overrides,
    backendOrigin: BACKEND_ORIGIN,
    cliVersion: CLI_VERSION,
  });
  if (!outcome.ok) throw new Error(`Suite state unavailable: ${outcome.detail}`);
  return outcome.state;
}

export function passingDecision(index: number, inputFile: string): EvalGateDecision {
  return {
    index,
    inputFile,
    evaluationId: `evaluation-${index + 1}`,
    runId: `run-${index + 1}`,
    decision: 'PASS',
    checks: [],
    reason: 'All configured thresholds are met.',
    evidence: { runMode: 'single_run' },
  };
}

export function gateResult(decisions: readonly EvalGateDecision[]): SuiteGateResult {
  return { workspaceId: WORKSPACE_ID, ...rollUpSuiteDecision([...decisions]) };
}

/**
 * Records evidence for the repository's current commit, as a statistical PASS
 * of the current suite would, and stores it outside the checkout.
 */
export async function writeEvidence(
  repository: TestRepository,
  options: {
    completedAt?: Date;
    edit?: (evidence: Record<string, unknown>) => Record<string, unknown>;
  } = {},
): Promise<string> {
  const state = await suiteState(repository);
  const manifest = await readManifest(repository);
  const production = buildSuiteEvidence({
    state,
    repositoryId: REPOSITORY_ID,
    gate: gateResult(manifest.evalFiles.map((file, index) => passingDecision(index, file))),
    completedAt: options.completedAt ?? new Date(NOW.getTime() - HOUR_MS),
  });
  if (!production.ok) throw new Error(`Evidence not produced: ${production.reason}`);
  const evidence = JSON.parse(serializeSuiteEvidence(production.evidence)) as Record<
    string,
    unknown
  >;
  const directory = await temporaryDirectory('autoeval-evidence-');
  const file = join(directory, 'evidence.json');
  const edited = options.edit === undefined ? evidence : options.edit(evidence);
  await writeFile(file, `${JSON.stringify(edited, null, 2)}\n`, 'utf8');
  return file;
}

/**
 * Copies a manifest and the eval files it lists outside the checkout, the way
 * CI stores the approved base version. `evals` maps each eval path, relative
 * to the manifest, to its approved content.
 */
/**
 * Writes a trusted manifest outside any checkout, with the approved eval
 * files at the paths it lists and the files they reference beside them. The
 * defaults are the suite of `createSuiteRepository` as first committed.
 */
export async function writeTrustedManifest(
  content: string = SUITE_MANIFEST,
  evals: Readonly<Record<string, string>> = { 'evals/support.autoeval.json': evalFileContent() },
  referenced: Readonly<Record<string, string>> = { 'docs/policy/refund.md': REFUND_POLICY },
): Promise<string> {
  const directory = await temporaryDirectory('autoeval-trusted-');
  const file = join(directory, 'autoeval.suite.yaml');
  await writeFile(file, content, 'utf8');
  for (const [path, fileContent] of Object.entries({ ...referenced, ...evals })) {
    const target = join(directory, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, fileContent, 'utf8');
  }
  return file;
}

/**
 * Exports every file of `commit` outside the checkout and returns the copy of
 * the manifest, as the sample workflow does for the approved commit.
 */
export async function writeApprovedCopy(
  repository: TestRepository,
  commit = 'HEAD',
  manifest = 'autoeval.suite.yaml',
): Promise<string> {
  const directory = await temporaryDirectory('autoeval-approved-');
  const paths = repository
    .git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit])
    .split('\0')
    .filter((path) => path !== '');
  for (const path of paths) {
    const target = join(directory, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      execFileSync('git', ['show', `${commit}:${path}`], { cwd: repository.root }),
    );
  }
  return join(directory, ...manifest.split('/'));
}
