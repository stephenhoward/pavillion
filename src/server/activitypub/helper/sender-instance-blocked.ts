/**
 * Raised when the synchronous Person-actor path refuses an activity because
 * its sender is on a blocked instance. The service logs the rejection before
 * throwing, so callers answer the request without logging again. The message
 * is fixed: it names no host, actor or activity id.
 */
export class SenderInstanceBlockedError extends Error {
  constructor(message: string = 'Sender instance is blocked') {
    super(message);
    this.name = 'SenderInstanceBlockedError';
    Object.setPrototypeOf(this, SenderInstanceBlockedError.prototype);
  }
}
