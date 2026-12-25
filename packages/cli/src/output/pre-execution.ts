import type { EvidenceOutputReport } from '../actions/suite-pre-execution.js';
import type {
  PreExecutionDecision,
  PreExecutionEvidenceReference,
} from '../pre-execution/decision.js';
import { renderCallout, renderMetadata, type CalloutTone } from './layout.js';
import { safeTerminalText } from './safe-text.js';

/**
 * Output for the pre-execution step of `suite gate`.
 *
 * ALLOW and BLOCK are complete results on their own and are labeled as
 * rule-based, so neither can be mistaken for a statistical verdict. For
 * EVALUATE the same fields are added next to the existing gate result, whose
 * own keys stay unchanged.
 */

export type PreExecutionFields = {
  preExecutionDecision: PreExecutionDecision['decision'];
  preExecution: Omit<PreExecutionDecision, 'decision' | 'evidence'> & {
    priorEvidence?: PreExecutionEvidenceReference;
  };
};

export type RuleBasedResult = PreExecutionFields & { decisionSource: 'RULE_BASED' };

export function preExecutionFields(decision: PreExecutionDecision): PreExecutionFields {
  const { decision: kind, evidence, ...details } = decision;
  return {
    preExecutionDecision: kind,
    preExecution: { ...details, ...(evidence === undefined ? {} : { priorEvidence: evidence }) },
  };
}

export function ruleBasedResult(decision: PreExecutionDecision): RuleBasedResult {
  return { ...preExecutionFields(decision), decisionSource: 'RULE_BASED' };
}

const TONES: Readonly<Record<PreExecutionDecision['decision'], CalloutTone>> = {
  ALLOW: 'pass',
  EVALUATE: 'warn',
  BLOCK: 'fail',
};

function describeEvidence(evidence: PreExecutionEvidenceReference): string {
  return `${safeTerminalText(evidence.file)} (commit ${evidence.commit}, evaluated ${evidence.evaluatedAt})`;
}

/** Full report for a decision that ends `suite gate` without evaluating: ALLOW or BLOCK. */
export function renderRuleBasedDecision(decision: PreExecutionDecision): string {
  const entries: [string, string][] = [
    ['Reason code', decision.reasonCode],
    ['Reason', safeTerminalText(decision.reason)],
  ];
  if (decision.changedProtectedFields !== undefined) {
    entries.push(['Changed fields', decision.changedProtectedFields.join(', ')]);
  }
  if (decision.evidence !== undefined) {
    entries.push(['Prior evidence', describeEvidence(decision.evidence)]);
  }
  return [
    renderCallout(
      TONES[decision.decision],
      `Pre-execution decision: ${decision.decision}`,
    ).trimEnd(),
    renderMetadata(entries).trimEnd(),
    '',
    'No evaluation was submitted. This is a rule-based decision, not a statistical verdict.',
    ...(decision.decision === 'EVALUATE'
      ? ['The suite needs fresh evaluations: run suite gate without --decision-only.']
      : []),
    '',
  ].join('\n');
}

/** One line on stderr before a long evaluation run, so the log says why it is evaluating. */
export function renderEvaluationNotice(
  decision: PreExecutionDecision,
  evidenceProblem: string | undefined,
): string {
  const lines = [
    `Pre-execution decision: ${decision.decision} (${decision.reasonCode}). ${decision.reason}`,
  ];
  if (evidenceProblem !== undefined) {
    lines.push(`Evidence will not be written: ${evidenceProblem}.`);
  }
  return lines.map((line) => `${safeTerminalText(line)}\n`).join('');
}

/** Lines added below the statistical gate report of an opted-in suite. */
export function renderPreExecutionSummary(
  decision: PreExecutionDecision,
  evidenceOutput: EvidenceOutputReport | undefined,
): string {
  const entries: [string, string][] = [
    ['Pre-execution', `${decision.decision} (${decision.reasonCode})`],
  ];
  if (evidenceOutput !== undefined) {
    entries.push([
      'Evidence',
      evidenceOutput.written
        ? `written to ${safeTerminalText(evidenceOutput.file)} for commit ${evidenceOutput.commit}`
        : `not written: ${safeTerminalText(evidenceOutput.reason)}`,
    ]);
  }
  return renderMetadata(entries);
}
