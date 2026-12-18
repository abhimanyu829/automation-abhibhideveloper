import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { aiGatewayRejected, aiGatewayShapeError, aiGatewayUnavailable } from './ai.errors';

/**
 * The client for the internal LLM gateway (LiteLLM Proxy).
 *
 * Boundaries this file enforces:
 *
 *  - **One destination.** The base URL comes from configuration, never from a request. A caller
 *    cannot choose where the platform sends its traffic, which is the difference between a gateway
 *    and an open proxy.
 *  - **One credential.** The gateway master key is read from config and sent as a bearer token. It is
 *    never logged, never returned, and never accepted from a caller: a customer key authenticates
 *    against *this API*, not against the gateway.
 *  - **No upstream leakage.** A provider's error body can name a model, an org, or an endpoint. This
 *    client maps status codes to platform codes and discards the body, keeping only a bounded reason
 *    token for logs and audit.
 *  - **Bounded time.** Every call has an abort timeout; a hung provider is reported as
 *    `AI_GATEWAY_UNAVAILABLE`, not as a request that never finishes.
 */

/** One chat completion request, already fully resolved by the policy layer. */
export interface AiGatewayCall {
  /** The upstream provider model string, e.g. `openai/gpt-4o-mini`. From the catalogue, not a caller. */
  readonly upstreamModel: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly maxOutputTokens: number;
  readonly temperature: number | null;
}

/** What the gateway actually reported. Token counts may be absent; they are never invented. */
export interface AiGatewayResult {
  readonly content: string;
  readonly finishReason: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number;
}

/** The outcome of an explicit, bounded provider check. */
export interface AiGatewayProbe {
  readonly ok: boolean;
  readonly latencyMs: number | null;
  /** A safe reason token. Never a provider body, URL, or credential. */
  readonly detail: string;
}

/** Structural read of what the gateway returns. Nothing is cast to `any`. */
interface ChatCompletionBody {
  readonly choices?: unknown;
  readonly usage?: unknown;
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

function firstChoiceContent(
  body: unknown,
): { content: string; finishReason: string | null } | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const { choices } = body as ChatCompletionBody;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const [first] = choices;
  if (typeof first !== 'object' || first === null) {
    return null;
  }
  const choice = first as { message?: unknown; finish_reason?: unknown };
  const message = choice.message;
  const content =
    typeof message === 'object' && message !== null
      ? (message as { content?: unknown }).content
      : undefined;
  // A provider may answer with tool calls and no text. That is a usable empty completion, not a
  // protocol error, so an empty string is returned rather than a failure.
  const text = typeof content === 'string' ? content : '';
  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  return { content: text, finishReason };
}

function usageOf(body: unknown): {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
} {
  if (typeof body !== 'object' || body === null) {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const usage = (body as ChatCompletionBody).usage;
  if (typeof usage !== 'object' || usage === null) {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const record = usage as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
  };
  return {
    promptTokens: numberOf(record.prompt_tokens),
    completionTokens: numberOf(record.completion_tokens),
    totalTokens: numberOf(record.total_tokens),
  };
}

@Injectable()
export class AiGatewayClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** True when a gateway is configured at all. A false value is a platform fact, not an error. */
  get configured(): boolean {
    return this.config.ai.gatewayBaseUrl !== null && this.config.ai.gatewayMasterKey !== null;
  }

  private endpoint(path: string): string {
    const base = this.config.ai.gatewayBaseUrl;
    if (base === null) {
      throw aiGatewayUnavailable('gateway_not_configured');
    }
    return `${base.replace(/\/+$/u, '')}${path}`;
  }

  /**
   * Performs one chat completion.
   *
   * Errors are converted into platform exceptions here, which is the only place that knows what a
   * gateway failure looks like. Callers see a typed refusal and a reason token.
   */
  async complete(call: AiGatewayCall): Promise<AiGatewayResult> {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.config.ai.requestTimeoutMs);

    const secret = this.config.ai.gatewayMasterKey;
    if (secret === null) {
      clearTimeout(timer);
      throw aiGatewayUnavailable('gateway_not_configured');
    }

    let response: Response;
    try {
      response = await fetch(this.endpoint('/v1/chat/completions'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          model: call.upstreamModel,
          messages: call.messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
          max_tokens: call.maxOutputTokens,
          ...(call.temperature === null ? {} : { temperature: call.temperature }),
          // Ask for usage explicitly: the ledger is only useful if the gateway reports it.
          stream: false,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted;
      throw aiGatewayUnavailable(aborted ? 'gateway_timeout' : 'gateway_unreachable');
    }
    clearTimeout(timer);

    if (!response.ok) {
      // The body is read and dropped: it may name an org, a key suffix, or an upstream host.
      await response.text().catch(() => '');
      if (response.status === 401 || response.status === 403) {
        throw aiGatewayRejected('provider_auth_rejected');
      }
      if (response.status === 429) {
        throw aiGatewayRejected('provider_rate_limited');
      }
      if (response.status === 400 || response.status === 404) {
        throw aiGatewayRejected('provider_request_rejected');
      }
      throw aiGatewayUnavailable(`gateway_http_${String(response.status)}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw aiGatewayShapeError();
    }

    const choice = firstChoiceContent(body);
    if (choice === null) {
      throw aiGatewayShapeError();
    }
    const usage = usageOf(body);
    return {
      content: choice.content,
      finishReason: choice.finishReason,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      latencyMs: Date.now() - startedAt,
    };
  }

  /**
   * A bounded provider check for the admin screen.
   *
   * It performs one real, tiny completion against the cheapest enabled model of that provider, because
   * "the config looks fine" is not evidence that the credential works. It never throws: a failed probe
   * is a result the administrator needs to see, not an exception that hides the reason.
   */
  async probe(params: {
    readonly upstreamModel: string;
    readonly providerType: string;
  }): Promise<AiGatewayProbe> {
    if (!this.configured) {
      return { ok: false, latencyMs: null, detail: 'gateway_not_configured' };
    }
    const startedAt = Date.now();
    try {
      const result = await this.complete({
        upstreamModel: params.upstreamModel,
        messages: [{ role: 'user', content: 'ping' }],
        maxOutputTokens: 1,
        temperature: 0,
      });
      return { ok: true, latencyMs: result.latencyMs, detail: 'upstream_answered' };
    } catch (error) {
      const detail = reasonOf(error);
      return { ok: false, latencyMs: Date.now() - startedAt, detail };
    }
  }
}

/** Extracts a bounded, safe reason token from a platform refusal. Never a provider body. */
function reasonOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const response = (error as { getResponse?: () => unknown }).getResponse;
    if (typeof response === 'function') {
      const payload = response.call(error);
      if (typeof payload === 'object' && payload !== null) {
        const details = (payload as { details?: unknown }).details;
        if (Array.isArray(details) && details.length > 0) {
          const [first] = details;
          if (typeof first === 'object' && first !== null) {
            const message = (first as { message?: unknown }).message;
            if (typeof message === 'string') {
              return message.slice(0, 120);
            }
          }
        }
        const code = (payload as { code?: unknown }).code;
        if (typeof code === 'string') {
          return code;
        }
      }
    }
  }
  return 'probe_failed';
}
