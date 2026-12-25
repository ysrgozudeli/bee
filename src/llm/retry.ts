import { LlmError } from "./errors.js";
import type { ChatRequest, ChatResponse, LlmProvider } from "./types.js";

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });

/**
 * Decorator that retries transient failures with exponential backoff + full jitter.
 * Decorators keep cross-cutting concerns (retries, metrics, caching) out of provider implementations.
 */
export class RetryingProvider implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly opts: RetryOptions,
    private readonly onRetry?: (attempt: number, error: LlmError, delayMs: number) => void,
  ) {}

  get id(): string {
    return this.inner.id;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.inner.chat(request);
      } catch (err) {
        if (!(err instanceof LlmError) || !err.retryable || attempt >= this.opts.maxRetries) throw err;
        const cap = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** attempt);
        const delay = Math.round(Math.random() * cap);
        this.onRetry?.(attempt + 1, err, delay);
        await sleep(delay, request.signal);
      }
    }
  }

  isAvailable(signal?: AbortSignal): Promise<boolean> {
    return this.inner.isAvailable(signal);
  }
}
