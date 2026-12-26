/** An expected, user-facing failure. `code` is stable so clients and tests can rely on it. */
export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}
