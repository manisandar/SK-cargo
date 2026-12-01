/**
 * Development-only error and warning logger.
 * Prevents raw backend errors, stack traces, tokens, or signed URLs from
 * being written to production browser consoles.
 */
export function logDevError(context: string, err?: unknown): void {
  if (import.meta.env.DEV) {
    if (err !== undefined) {
      console.error(context, err);
    } else {
      console.error(context);
    }
  }
}

export function logDevWarn(context: string, err?: unknown): void {
  if (import.meta.env.DEV) {
    if (err !== undefined) {
      console.warn(context, err);
    } else {
      console.warn(context);
    }
  }
}
