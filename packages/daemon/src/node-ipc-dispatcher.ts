/**
 * Coordinator-scoped IPC dispatcher (E3.4).
 *
 * One dispatcher is created per coordinator and shared by every role listener
 * and every listener set, including the replacement set bound after
 * reacquisition. The protected resource is the single SQLite writer, not an
 * individual socket, so unresolved-mutation accounting must outlive a
 * listener; a per-listener queue would let a rebind hand out a second 128.
 *
 * Dispatch itself is deliberately thin:
 *
 * - a validated frame is routed to exactly one facade method, and the
 *   coordinator's existing FIFO remains the only execution and linearization
 *   queue; the dispatcher never adds a second queue that could reorder work
 *   against a host `close()` or a direct facade call;
 * - mutation slots are acquired before invocation and released only when the
 *   facade operation actually settles. A client timeout, a server operation
 *   timeout, a disconnect, or a listener close does not release one;
 * - a server wait that reaches `DAEMON_IPC_LIMITS.maxOperationDurationMs`
 *   answers `UNKNOWN` without cancelling the operation, releasing its slot,
 *   or authorizing a retry, and a late settlement never emits a second
 *   response.
 *
 * Parser-produced `E_DAEMON_PROTOCOL` failures are session failures: the
 * transport writes one bounded frame and latches the connection closed.
 * Operation refusals (overload, admission, ledger conflicts) stay ordinary
 * per-request responses and never close a session.
 */

import { daemonOk, type CoordinatorError, type CoordinatorResult } from './errors.js';
import type { AgentCoordinator, OperatorCoordinator } from './node-store.js';
import type { DaemonIpcHandlerContext, DaemonIpcRequestHandler } from './node-ipc-server.js';
import { unrefTimerScheduler, type DaemonIpcTimerScheduler } from './node-ipc-timers.js';
import {
  DAEMON_IPC_LIMITS,
  daemonIpcFailureResponse,
  daemonIpcOperationClass,
  daemonIpcSuccessResponse,
  daemonIpcUnknownOutcomeResponse,
  isDaemonIpcRequestId,
  parseDaemonIpcRequest,
  type DaemonIpcParsedRequest,
  type DaemonIpcResponse,
  type DaemonIpcRole,
} from './protocol.js';

/** The two facades a dispatcher invokes. Shared reads go through the agent facade. */
export interface DaemonIpcDispatcherOptions {
  readonly agent: AgentCoordinator;
  readonly operator: OperatorCoordinator;
  /** Operation-deadline timer seam; defaults to the unref'd server scheduler. */
  readonly scheduler?: DaemonIpcTimerScheduler;
}

const OVERLOADED_MESSAGE = 'the daemon could not accept this work right now';
const INVARIANT_MESSAGE =
  'an internal invariant was violated; the coordinator did not complete the operation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The response id for a frame that could not be parsed; mirrors the transport. */
function requestIdOf(message: unknown): string {
  return isRecord(message) && isDaemonIpcRequestId(message['id']) ? message['id'] : 'unknown';
}

/**
 * A mutation refused before invocation. It never authorizes a retry: the
 * operation may be a dispatch the caller must not repeat speculatively.
 */
function overloadedResponse(id: string): DaemonIpcResponse {
  const error: CoordinatorError = {
    code: 'E_DAEMON_OVERLOADED',
    message: OVERLOADED_MESSAGE,
    details: { retryable: 'false' },
    agentActions: [],
  };
  return daemonIpcFailureResponse(id, error);
}

function invariantResponse(id: string): DaemonIpcResponse {
  const error: CoordinatorError = {
    code: 'E_DAEMON_INVARIANT',
    message: INVARIANT_MESSAGE,
    details: {},
    agentActions: ['operator-action'],
  };
  return daemonIpcFailureResponse(id, error);
}

type Invocation = Promise<CoordinatorResult<unknown>> | CoordinatorResult<unknown>;

/**
 * Routes one validated request to its facade. The switch is exhaustive over
 * `DaemonIpcOperation`: adding an operation without adding a route leaves a
 * missing return path, which `noImplicitReturns` rejects at typecheck.
 */
function invoke(
  agent: AgentCoordinator,
  operator: OperatorCoordinator,
  request: DaemonIpcParsedRequest,
): Invocation {
  switch (request.operation) {
    case 'prepareIntent':
      return agent.prepareIntent(request.args);
    case 'recordDispatchStart': {
      const { requestId, ...ledgerRequest } = request.args;
      return agent.recordDispatchStart(ledgerRequest, { requestId });
    }
    case 'commitDispatchedIntent':
      return agent.commitDispatchedIntent(request.args);
    case 'markFailedSafe':
      return agent.markFailedSafe(request.args);
    case 'markUnknownOutcome':
      return agent.markUnknownOutcome(request.args);
    case 'recordInconclusiveProbe':
      return agent.recordInconclusiveProbe(request.args);
    case 'reconcileCommit':
      return agent.reconcileCommit(request.args);
    case 'reconcileAbsent':
      return agent.reconcileAbsent(request.args);
    case 'applyTargetEvidence':
      return agent.applyTargetEvidence(request.args);
    case 'evaluateIntentCollision':
      return agent.evaluateIntentCollision(request.args);
    case 'getIntent':
      return agent.getIntent(request.args);
    case 'listClaims':
      return agent.listClaims(request.args.intentId);
    case 'status':
      return daemonOk(agent.status());
    case 'heartbeat':
      return agent.heartbeat();
    case 'requestHumanResolution':
      return operator.requestHumanResolution(request.args);
    case 'resolveHuman':
      return operator.resolveHuman(request.args);
    case 'registerRetryAuthorization':
      return operator.registerRetryAuthorization(request.args);
    case 'createSupersedingIntent':
      return operator.createSupersedingIntent(request.args);
    case 'runRecovery':
      return operator.runRecovery(request.args);
    case 'runRetention':
      return operator.runRetention(request.args);
    case 'inspectIntegrity':
      return operator.inspectIntegrity();
    case 'describe':
      return operator.describe();
    case 'quiesce':
      return operator.quiesce(request.args.timeoutMs);
    case 'resume':
      return operator.resume();
    case 'reacquire':
      return operator.reacquire();
    case 'shutdown':
      return operator.shutdown(request.args.timeoutMs);
  }
}

/**
 * Creates the coordinator-scoped request handler. The returned function is
 * safe to share across every role listener and every listener set: mutation
 * accounting lives in this closure, not in a session or a listener set.
 */
export function createDaemonIpcDispatcher(
  options: DaemonIpcDispatcherOptions,
): DaemonIpcRequestHandler {
  const scheduler = options.scheduler ?? unrefTimerScheduler;
  /** Unresolved mutations, queued or executing. Released only on facade settlement. */
  let unresolvedMutations = 0;

  return async (
    message: unknown,
    role: DaemonIpcRole,
    context?: DaemonIpcHandlerContext,
  ): Promise<DaemonIpcResponse> => {
    const parsed = parseDaemonIpcRequest(message, role);
    if (!parsed.ok) {
      const response = daemonIpcFailureResponse(requestIdOf(message), parsed.error);
      if (parsed.error.code === 'E_DAEMON_PROTOCOL' && context !== undefined) {
        // A malformed request is a session failure: one bounded frame, then
        // close. The transport discards the returned response in that case.
        await context.failSession(response);
      }
      return response;
    }

    const request = parsed.value;
    const isMutation = daemonIpcOperationClass(request.operation) === 'mutation';
    if (isMutation) {
      if (unresolvedMutations >= DAEMON_IPC_LIMITS.queuedMutations) {
        return overloadedResponse(request.id);
      }
      unresolvedMutations += 1;
    }

    let operation: Promise<CoordinatorResult<unknown>>;
    try {
      operation = Promise.resolve(invoke(options.agent, options.operator, request));
    } catch {
      if (isMutation) {
        unresolvedMutations -= 1;
      }
      return invariantResponse(request.id);
    }

    // Settlement is observed whether or not the handler has already answered:
    // the slot is released exactly once, and a late rejection is handled
    // here rather than surfacing as an unhandled rejection.
    const settled = operation.then(
      (result): { readonly kind: 'settled'; readonly result: CoordinatorResult<unknown> } => {
        if (isMutation) {
          unresolvedMutations -= 1;
        }
        return { kind: 'settled', result };
      },
      (): { readonly kind: 'failed' } => {
        if (isMutation) {
          unresolvedMutations -= 1;
        }
        return { kind: 'failed' };
      },
    );

    let timer: unknown = null;
    const deadline = new Promise<'timeout'>((resolveTimeout) => {
      timer = scheduler.setTimeout(() => {
        resolveTimeout('timeout');
      }, DAEMON_IPC_LIMITS.maxOperationDurationMs);
    });

    const first = await Promise.race([settled, deadline]);
    if (first === 'timeout') {
      // Unknown is not permission: no cancellation, no slot release, no retry.
      return daemonIpcUnknownOutcomeResponse(request.id);
    }
    if (timer !== null) {
      scheduler.clearTimeout(timer);
    }
    if (first.kind === 'failed') {
      return invariantResponse(request.id);
    }
    return first.result.ok
      ? daemonIpcSuccessResponse(request.id, first.result.value)
      : daemonIpcFailureResponse(request.id, first.result.error);
  };
}
