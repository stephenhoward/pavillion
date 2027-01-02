/**
 * Custom error class for an email that could not be sent.
 *
 * Never attach the transport error, the recipient or the subject: an SMTP
 * rejection quotes the recipient's address, which would then reach any log
 * this error is written to.
 */
export class EmailNotSentError extends Error {
  constructor(message: string = 'The email could not be sent') {
    super(message);
    this.name = 'EmailNotSentError';
    // Maintaining proper prototype chain in ES5+
    Object.setPrototypeOf(this, EmailNotSentError.prototype);
  }
}
