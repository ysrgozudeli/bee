/**
 * Error raised by providers. `retryable` drives the retry wrapper; `fallbackable` tells the agent it may
 * move on to the next model in the routing decision (e.g. the server is down or the model refused).
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly options: {
      provider: string;
      status?: number;
      retryable?: boolean;
      fallbackable?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "LlmError";
  }

  get retryable(): boolean {
    return this.options.retryable ?? false;
  }

  get fallbackable(): boolean {
    return this.options.fallbackable ?? true;
  }
}

/** HTTP status codes worth retrying with backoff. */
export const isRetryableStatus = (status: number): boolean =>
  status === 408 || status === 409 || status === 429 || status >= 500;
