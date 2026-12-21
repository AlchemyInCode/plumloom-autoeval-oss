import { vi } from 'vitest';

import type { CredentialStore } from '../src/auth/credential-store.js';
import { IDS } from './helpers.js';
import { JUDGE_MODEL_ID, OTHER_JUDGE_MODEL_ID } from './pre-execution-fixtures.js';

/**
 * Test doubles for running `suite gate` through the real command executor:
 * an API that completes every evaluation with one conversation score, and
 * stand-ins that fail loudly when a rule-based decision touches the network or
 * the stored credential.
 */

export type BackendRequest = { method: string; host: string; path: string; body: unknown };

export type EvaluationBackend = {
  fetchImplementation: typeof fetch;
  requests: BackendRequest[];
  submittedRuns: () => number;
  createdGithubComments: () => number;
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL {
  if (input instanceof URL) return input;
  return new URL(typeof input === 'string' ? input : input.url);
}

const ENABLED_MODELS = [JUDGE_MODEL_ID, OTHER_JUDGE_MODEL_ID].map((id, index) => ({
  supported_model_id: id,
  provider_model_id: `judge-${index + 1}`,
  model_key: `test/judge-${index + 1}`,
  provider: 'test',
  display_name: `Judge ${index + 1}`,
}));

/** Completes every submitted evaluation with the given factuality score. */
export function createEvaluationBackend(options: {
  score: number;
  /** Runs while the evaluation is polled, for example to change the checkout. */
  onStatusPolled?: () => Promise<void>;
}): EvaluationBackend {
  const requests: BackendRequest[] = [];

  const respond = async (method: string, path: string): Promise<Response> => {
    if (method === 'GET' && path.endsWith('/byok/models/enabled')) {
      return jsonResponse({ models: ENABLED_MODELS });
    }
    if (method === 'GET' && path.endsWith('/auth/me')) {
      return jsonResponse({ id: 'user-1', user_sys_id: 'system-1', email: 'user@example.test' });
    }
    if (method === 'POST' && path.endsWith('/evaluations/draft')) {
      return jsonResponse({ evaluation_id: IDS.evaluation });
    }
    if (method === 'POST' && path.endsWith('/evaltools/create')) {
      return jsonResponse({ eval_id: IDS.evaluation, eval_name: 'Support conversation' });
    }
    if (method === 'POST' && path.endsWith('/methodology-versions')) {
      return jsonResponse({ methodology_version_id: IDS.methodology });
    }
    if (method === 'POST' && path.endsWith('/config-versions')) {
      return jsonResponse({ config_version_id: IDS.config });
    }
    if (method === 'POST' && path.endsWith('/runs')) {
      return jsonResponse({
        runId: IDS.run,
        status: 'PENDING',
        using: { methodologyVersionId: IDS.methodology, configVersionId: IDS.config },
      });
    }
    if (method === 'GET' && path.endsWith('/status/stream')) {
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (method === 'GET' && path.endsWith('/status')) {
      await options.onStatusPolled?.();
      return jsonResponse({
        run_id: IDS.run,
        evaluation_id: IDS.evaluation,
        evaluationState: 'COMPLETED',
        progress: { percentage: 100, runsCompleted: 1, totalRuns: 1 },
      });
    }
    if (method === 'GET' && path.endsWith('/versions_v2')) {
      return jsonResponse({
        evaluationId: IDS.evaluation,
        context_type: 'conversation',
        evaluationVersions: {
          currentVersion: 1,
          items: [
            { version: 1, methodologyId: IDS.methodology, configId: IDS.config, isCurrent: true },
          ],
        },
      });
    }
    if (method === 'GET' && path.endsWith('/conversation_results')) {
      return jsonResponse({
        per_metric: { factuality: { score: options.score, has_data: true } },
      });
    }
    if (path.endsWith('/issues/7/comments')) {
      return jsonResponse(method === 'POST' ? { id: 1 } : []);
    }
    throw new Error(`Unexpected mocked API request: ${method} ${path}`);
  };

  return {
    requests,
    submittedRuns: () =>
      requests.filter((request) => request.method === 'POST' && request.path.endsWith('/runs'))
        .length,
    createdGithubComments: () =>
      requests.filter((request) => request.method === 'POST' && request.host === 'api.github.com')
        .length,
    fetchImplementation: async (input, init) => {
      const method = init?.method ?? 'GET';
      const { host, pathname: path } = requestUrl(input);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      requests.push({ method, host, path, body });
      return respond(method, path);
    },
  };
}

/** Fails the test on any network access, including GitHub's API. */
export function createForbiddenNetwork() {
  return vi.fn<typeof fetch>((input) =>
    Promise.reject(new Error(`Unexpected network request to ${requestUrl(input).href}`)),
  );
}

/** Fails the test when the stored credential is read, written, or deleted. */
export function createForbiddenCredentialStore() {
  const reject = () => Promise.reject(new Error('The credential store must not be used.'));
  return {
    read: vi.fn<CredentialStore['read']>(reject),
    write: vi.fn<CredentialStore['write']>(reject),
    delete: vi.fn<CredentialStore['delete']>(reject),
  };
}
