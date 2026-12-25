import { afterEach, describe, expect, it } from 'vitest';

import type { EvalGateDecision } from '../src/gate/decision.js';
import {
  buildSuiteEvidence,
  parseSuiteEvidence,
  serializeSuiteEvidence,
  type SuiteEvidence,
} from '../src/pre-execution/evidence.js';
import {
  canonicalJson,
  computeConfigurationFingerprint,
  type ConfigurationFingerprintInput,
} from '../src/pre-execution/fingerprint.js';
import {
  NOW,
  REPOSITORY_ID,
  WORKSPACE_ID,
  createSuiteRepository,
  gateResult,
  passingDecision,
  removeTemporaryDirectories,
  suiteState,
} from './pre-execution-fixtures.js';

afterEach(removeTemporaryDirectories);

const VALID_EVIDENCE: SuiteEvidence = {
  schemaVersion: 1,
  repository: REPOSITORY_ID,
  commit: '0123456789abcdef0123456789abcdef01234567',
  suiteFile: 'autoeval.suite.yaml',
  workspaceId: WORKSPACE_ID,
  evaluatedAt: '2026-12-20T11:00:00.000Z',
  decisionSource: 'STATISTICAL',
  suiteDecision: 'PASS',
  configurationFingerprint: `sha256:${'ab'.repeat(32)}`,
  evals: [
    {
      file: 'evals/support.autoeval.json',
      evaluationId: 'evaluation-1',
      runId: 'run-1',
      decision: 'PASS',
    },
  ],
};

function readWith(changes: Record<string, unknown>) {
  return parseSuiteEvidence(JSON.stringify({ ...VALID_EVIDENCE, ...changes }));
}

describe('evidence artifact v1', () => {
  it('reads a valid statistical PASS record', () => {
    const reading = parseSuiteEvidence(serializeSuiteEvidence(VALID_EVIDENCE));
    expect(reading).toEqual({
      status: 'valid',
      evidence: VALID_EVIDENCE,
      evaluatedAtMs: Date.parse(VALID_EVIDENCE.evaluatedAt),
    });
  });

  it('accepts a SHA-256 commit ID', () => {
    expect(readWith({ commit: 'c'.repeat(64) }).status).toBe('valid');
  });

  it.each([
    ['an unknown field', { extra: true }],
    ['an abbreviated commit', { commit: '0123456' }],
    ['an uppercase commit', { commit: '0123456789ABCDEF0123456789ABCDEF01234567' }],
    ['a rule-based decision source', { decisionSource: 'RULE_BASED' }],
    ['a non-PASS suite decision', { suiteDecision: 'FAIL' }],
    ['a fingerprint without its algorithm', { configurationFingerprint: 'ab'.repeat(32) }],
    ['a timestamp with an offset', { evaluatedAt: '2026-12-20T11:00:00+08:00' }],
    ['an impossible date', { evaluatedAt: '2026-02-30T11:00:00Z' }],
    ['a timestamp without seconds', { evaluatedAt: '2026-12-20T11:00Z' }],
    ['an empty repository', { repository: '' }],
    ['no evals', { evals: [] }],
    ['a non-PASS eval', { evals: [{ ...VALID_EVIDENCE.evals[0], decision: 'INCONCLUSIVE' }] }],
    [
      'an eval without an evaluation ID',
      { evals: [{ file: 'evals/a.json', runId: 'run-1', decision: 'PASS' }] },
    ],
  ])('rejects %s', (_label, changes) => {
    expect(readWith(changes).status).toBe('invalid');
  });

  it('reports an unknown schema version separately from malformed content', () => {
    expect(readWith({ schemaVersion: 2 }).status).toBe('unsupported_version');
    expect(readWith({ schemaVersion: undefined }).status).toBe('invalid');
    expect(parseSuiteEvidence('[]').status).toBe('invalid');
    expect(parseSuiteEvidence('not json').status).toBe('invalid');
  });
});

describe('evidence production', { timeout: 60_000 }, () => {
  it('records a fresh statistical PASS of a clean checkout', async () => {
    const repository = await createSuiteRepository();
    const state = await suiteState(repository);

    const production = buildSuiteEvidence({
      state,
      repositoryId: REPOSITORY_ID,
      gate: gateResult([passingDecision(0, repository.path('evals/support.autoeval.json'))]),
      completedAt: NOW,
    });

    expect(production).toEqual({
      ok: true,
      evidence: {
        schemaVersion: 1,
        repository: REPOSITORY_ID,
        commit: repository.head(),
        suiteFile: 'autoeval.suite.yaml',
        workspaceId: WORKSPACE_ID,
        evaluatedAt: NOW.toISOString(),
        decisionSource: 'STATISTICAL',
        suiteDecision: 'PASS',
        configurationFingerprint: state.configurationFingerprint,
        evals: [
          {
            file: 'evals/support.autoeval.json',
            evaluationId: 'evaluation-1',
            runId: 'run-1',
            decision: 'PASS',
          },
        ],
      },
    });
  });

  it.each<[string, (decision: EvalGateDecision) => EvalGateDecision]>([
    ['a failed suite', (decision) => ({ ...decision, decision: 'FAIL' })],
    ['an inconclusive suite', (decision) => ({ ...decision, decision: 'INCONCLUSIVE' })],
    [
      'a PASS without a run ID',
      (decision) => {
        const withoutRunId = { ...decision };
        delete withoutRunId.runId;
        return withoutRunId;
      },
    ],
  ])('writes no evidence for %s', async (_label, edit) => {
    const repository = await createSuiteRepository();
    const state = await suiteState(repository);
    const production = buildSuiteEvidence({
      state,
      repositoryId: REPOSITORY_ID,
      gate: gateResult([edit(passingDecision(0, 'evals/support.autoeval.json'))]),
      completedAt: NOW,
    });
    expect(production.ok).toBe(false);
  });

  it('writes no evidence without a repository identity or from a dirty checkout', async () => {
    const repository = await createSuiteRepository();
    const state = await suiteState(repository);
    const gate = gateResult([passingDecision(0, 'evals/support.autoeval.json')]);

    expect(buildSuiteEvidence({ state, repositoryId: undefined, gate, completedAt: NOW }).ok).toBe(
      false,
    );
    expect(
      buildSuiteEvidence({
        state: { ...state, isClean: false },
        repositoryId: REPOSITORY_ID,
        gate,
        completedAt: NOW,
      }).ok,
    ).toBe(false);
  });
});

describe('configuration fingerprint', () => {
  const base: ConfigurationFingerprintInput = {
    cliVersion: '0.1.7',
    backendOrigin: 'https://api.example.test',
    effectiveWorkspaceId: WORKSPACE_ID,
    overrides: {},
    preExecution: { allowPaths: ['README.md', 'docs/**'], evidenceMaxAgeHours: 24 },
    evals: [
      {
        file: 'evals/support.autoeval.json',
        contentSha256: 'a'.repeat(64),
        gate: { minOverall: 4 },
        artifactFile: { file: 'evals/data/conversation.json', contentSha256: 'b'.repeat(64) },
        referenceDocumentFiles: [{ file: 'docs/policy/refund.md', contentSha256: 'c'.repeat(64) }],
      },
    ],
  };
  const fingerprint = computeConfigurationFingerprint(base);
  const [firstEval] = base.evals;
  if (firstEval === undefined) throw new Error('fixture needs one eval');

  it('is a SHA-256 over canonical JSON and does not depend on key order', () => {
    expect(fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(canonicalJson({ b: 1, a: [2, { d: null, c: 'x' }] })).toBe(
      '{"a":[2,{"c":"x","d":null}],"b":1}',
    );
    expect(computeConfigurationFingerprint({ ...base })).toBe(fingerprint);
  });

  it('ignores the order of allowPaths', () => {
    expect(
      computeConfigurationFingerprint({
        ...base,
        preExecution: { allowPaths: ['docs/**', 'README.md'], evidenceMaxAgeHours: 24 },
      }),
    ).toBe(fingerprint);
  });

  it.each<[string, Partial<ConfigurationFingerprintInput>]>([
    ['the CLI version', { cliVersion: '0.1.8' }],
    ['the backend', { backendOrigin: 'https://api.other.test' }],
    ['the effective workspace', { effectiveWorkspaceId: 'other-workspace' }],
    ['a workspace override equal to the manifest', { overrides: { workspaceId: WORKSPACE_ID } }],
    ['a judge model override', { overrides: { judgeModelId: 'judge-2' } }],
    ['a primary model override', { overrides: { primaryModelId: 'primary-2' } }],
    [
      'the evidence age limit',
      { preExecution: { allowPaths: ['README.md', 'docs/**'], evidenceMaxAgeHours: 48 } },
    ],
    ['removing the policy', { preExecution: undefined }],
    ['an eval file', { evals: [{ ...firstEval, contentSha256: 'd'.repeat(64) }] }],
    ['a gate threshold', { evals: [{ ...firstEval, gate: { minOverall: 3.5 } }] }],
    [
      'an artifact file',
      {
        evals: [
          {
            ...firstEval,
            artifactFile: { file: 'evals/data/conversation.json', contentSha256: 'e'.repeat(64) },
          },
        ],
      },
    ],
    [
      'a reference document',
      {
        evals: [
          {
            ...firstEval,
            referenceDocumentFiles: [
              { file: 'docs/policy/refund.md', contentSha256: 'f'.repeat(64) },
            ],
          },
        ],
      },
    ],
  ])('changes when %s changes', (_label, change) => {
    expect(computeConfigurationFingerprint({ ...base, ...change })).not.toBe(fingerprint);
  });
});
