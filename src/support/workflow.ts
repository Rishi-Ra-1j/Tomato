import type { Content, FunctionCall, Part } from '@google/genai' with { 'resolution-mode': 'import' };
import { z } from 'zod';
import type { Config } from '../config';
import { HttpError } from '../http/errors';
import { renderAnswer, type AnswerFocus } from './answer';
import type { OrderEvidence, SupportEvidence } from './evidence';
import { toolDescriptions, type SupportProvider } from './gemini';

type ToolName = keyof typeof toolDescriptions;
type Settings = Pick<Config, 'AI_REQUEST_TIMEOUT_MS' | 'AI_MAX_TOOL_ROUNDS'>;
type ScopedOrder = { orderId: string; customerId: string };

const toolByFocus: Record<AnswerFocus, ToolName> = {
  status: 'get_order_status', tracking: 'get_order_tracking', delay: 'get_delay_reason',
};
const focusSchema = z.object({ focus: z.enum(['status', 'tracking', 'delay']) }).strict();
const emptyArgs = z.object({}).strict().optional();

function validateCall(call: FunctionCall) {
  if (typeof call.name !== 'string' || !Object.hasOwn(toolDescriptions, call.name)
    || !emptyArgs.safeParse(call.args).success) {
    throw new Error('Unsupported tool call');
  }
  return { name: call.name as ToolName, id: call.id };
}

function toolOutput(name: ToolName, evidence: OrderEvidence) {
  switch (name) {
    case 'get_order_status': return evidence.status;
    case 'get_order_tracking': return evidence.tracking;
    case 'get_delay_reason': return evidence.delay;
  }
}

async function exchange(
  provider: SupportProvider, question: string, maxRounds: number, signal: AbortSignal,
  execute: (name: ToolName) => Promise<OrderEvidence>,
) {
  const contents: Content[] = [{ role: 'user', parts: [{ text: question }] }];
  const seen = new Set<ToolName>();
  let rounds = 0;
  while (true) {
    signal.throwIfAborted();
    const turn = await provider.generate(contents, signal);
    signal.throwIfAborted();
    if (turn?.role !== 'model' || !turn.parts?.length) return null;
    const calls = turn.parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
    if (calls.length === 0) {
      if (!seen.size) return null;
      const text = turn.parts.filter(part => !part.thought).map(part => part.text ?? '').join('');
      if (text.length > 256) return null;
      const { focus } = focusSchema.parse(JSON.parse(text));
      return seen.has(toolByFocus[focus]) ? focus : null;
    }
    if (rounds >= maxRounds || calls.length > 3) return null;
    const requested = calls.map(validateCall);
    const parts: Part[] = [];
    for (const { name, id } of requested) {
      signal.throwIfAborted();
      const facts = await execute(name);
      signal.throwIfAborted();
      seen.add(name);
      parts.push({ functionResponse: { ...(id === undefined ? {} : { id }), name, response: { output: toolOutput(name, facts) } } });
    }
    contents.push(turn, { role: 'user', parts });
    rounds++;
  }
}

export function createSupportWorkflow(evidence: SupportEvidence, settings: Settings, provider?: SupportProvider) {
  return async function ask(scope: ScopedOrder, question: string) {
    // Ownership is validated before the timed provider workflow is created or called.
    let latest = await evidence.read(scope.orderId, scope.customerId);
    const used = new Set<ToolName>();
    const fallback = () => ({
      order_id: scope.orderId,
      answer: renderAnswer(latest),
      delay_reason: latest.delay.reason,
      source: 'fallback' as const,
      tools_used: [...used],
    });
    if (!provider) return fallback();

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let authorizationError: HttpError | undefined;
    try {
      const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, settings.AI_REQUEST_TIMEOUT_MS);
      });
      const flow = exchange(provider, question, settings.AI_MAX_TOOL_ROUNDS, controller.signal, async name => {
        // Revalidate ownership in every execution. The model cannot supply an order identifier.
        const current = await evidence.read(scope.orderId, scope.customerId).catch((error: unknown) => {
          if (error instanceof HttpError && (error.status === 403 || error.status === 404)) authorizationError = error;
          throw error;
        });
        controller.signal.throwIfAborted();
        latest = current;
        used.add(name);
        return current;
      });
      const focus = await Promise.race([flow, timeout]);
      if (!focus) return fallback();
      // Present the latest authorized evidence irrespective of the focus selected by the model.
      return {
        order_id: scope.orderId,
        answer: renderAnswer(latest, focus),
        delay_reason: latest.delay.reason,
        source: 'ai' as const,
        tools_used: [...used],
      };
    } catch {
      if (authorizationError) throw authorizationError;
      return fallback();
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
