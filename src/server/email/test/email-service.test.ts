import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { inspect } from 'node:util';

/**
 * Tests for Email Domain Core Functionality
 *
 * These tests verify:
 * - Transport selection logic (test vs development vs mailpit vs smtp)
 * - EmailService.sendEmail() and sendEmailOrThrow() with mock transport
 * - MailConfig type validation
 * - Recipient address never reaches logs (DEC-004, privacy-playbook/logging.md)
 */

// Module-scope mocks so the logger/error-logger seams are stubbed before email.ts
// captures its module-scoped `logger`/`logError` references. A post-import spy
// after vi.resetModules() would be disconnected and pass vacuously.
const mockLoggerInfo = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerError = vi.fn();
const mockLogError = vi.fn();

vi.mock('@/server/common/helper/logger', () => ({
  createLogger: () => ({
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError,
  }),
}));

vi.mock('@/server/common/helper/error-logger', () => ({
  logError: mockLogError,
}));

/**
 * Collects every argument passed to a mocked function across all calls into a
 * single string, so a test can assert that a substring appears in (or is absent
 * from) anything the function was ever handed.
 */
function flattenCallArgs(mockFn: ReturnType<typeof vi.fn>): string {
  return mockFn.mock.calls
    .flat()
    .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
    .join(' || ');
}

// Clear logger mock call history before every test so accumulated calls from
// one describe block can't leak into another's assertions.
beforeEach(() => {
  mockLoggerInfo.mockClear();
  mockLoggerWarn.mockClear();
  mockLoggerError.mockClear();
  mockLogError.mockClear();
});

describe('EmailService Transport Selection', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // Reset modules to ensure fresh imports
    vi.resetModules();
  });

  afterEach(() => {
    sandbox.restore();
    // Restore environment in place: replacing the process.env object strands
    // other files' vi.stubEnv restores in a shared vmThreads worker.
    vi.unstubAllEnvs();
  });

  it('should select TestingTransport when NODE_ENV is test', async () => {
    // Arrange
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAIL_HOST', undefined);

    // Act - import fresh instance
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();

    // Assert
    expect(service.getTransportType()).toBe('testing');
  });

  it('should correctly instantiate MailpitTransport', async () => {
    // Since Vitest sets NODE_ENV=test, we test that the MailpitTransport
    // class works correctly when instantiated directly
    const { MailpitTransport } = await import('../transport/mailpit-transport');

    const mailConfig = {
      transport: 'mailpit' as const,
      from: 'test@example.com',
      settings: {
        host: 'mailpit',
        port: '1025',
      },
    };

    const transport = new MailpitTransport(mailConfig);
    expect(transport).toBeDefined();
  });

  it('should correctly instantiate DevelopmentTransport', async () => {
    // Since Vitest sets NODE_ENV=test, we test that the DevelopmentTransport
    // class works correctly when instantiated directly
    const { DevelopmentTransport } = await import('../transport/development-transport');

    const mailConfig = {
      transport: 'development' as const,
      from: 'test@example.com',
      settings: {
        outputDir: 'logs/mail',
      },
    };

    const transport = new DevelopmentTransport(mailConfig);
    expect(transport).toBeDefined();
  });

  it('should correctly instantiate SmtpTransport', async () => {
    // Since Vitest sets NODE_ENV=test, we test that the SmtpTransport
    // class works correctly when instantiated directly
    // (Transport selection in EmailService is overridden in test environment)
    const { SmtpTransport } = await import('../transport/smtp-transport');

    const mailConfig = {
      transport: 'smtp' as const,
      from: 'test@example.com',
      settings: {
        host: 'smtp.example.com',
        port: '587',
        user: 'user@example.com',
        pass: 'password',
        secure: 'false',
      },
    };

    const transport = new SmtpTransport(mailConfig);
    expect(transport).toBeDefined();
  });

  it('should verify transport selection priority order', async () => {
    // Test the priority order documented in getMailConfig:
    // 1. Test environment (NODE_ENV=test): Testing transport <- always true in Vitest
    // 2. Docker/Mailpit (MAIL_HOST=mailpit): Mailpit transport
    // 3. Explicit transport (MAIL_TRANSPORT env): Specified transport
    // 4. SMTP configured (MAIL_HOST set): SMTP transport
    // 5. Development environment: Development transport
    // 6. Config file transport setting
    // 7. Default: Development transport

    // In test environment, should always get testing transport
    vi.stubEnv('NODE_ENV', 'test');
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();
    expect(service.getTransportType()).toBe('testing');
  });
});

describe('EmailService.sendEmail', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    vi.resetModules();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should send an email with correct parameters using testing transport', async () => {
    // Arrange
    process.env.NODE_ENV = 'test';

    const { createEmailService } = await import('../service/email');
    const { EmailStore } = await import('../transport/testing-transport');
    const service = createEmailService();
    const emailStore = EmailStore.getInstance();
    emailStore.clear();

    const emailData = {
      emailAddress: 'recipient@example.com',
      subject: 'Test Subject',
      textMessage: 'Test plain text content',
      htmlMessage: '<p>Test HTML content</p>',
    };

    // Act
    const result = await service.sendEmail(emailData);

    // Assert
    expect(result).not.toBeNull();
    expect(result?.messageId).toBeDefined();

    const storedEmail = emailStore.getLatest();
    expect(storedEmail).toBeDefined();
    // Note: `to` is stored as an array by nodemailer
    expect(storedEmail?.to).toContain('recipient@example.com');
    expect(storedEmail?.subject).toBe('Test Subject');
  });

  it('should return null and log error when sending fails', async () => {
    // Arrange
    process.env.NODE_ENV = 'test';

    const { createEmailService } = await import('../service/email');
    const service = createEmailService();

    // Mock the transport to fail
    const errorMessage = 'Sending failed';
    const sendMailStub = sandbox.stub(service.transportInstance, 'sendMail');
    sendMailStub.rejects(new Error(errorMessage));

    // Act
    const result = await service.sendEmail({
      emailAddress: 'test@example.com',
      subject: 'Test Subject',
      textMessage: 'Test content',
    });

    // Assert
    expect(result).toBeNull();
  });

  it('should use MAIL_FROM environment variable when set', async () => {
    // Arrange
    process.env.NODE_ENV = 'test';
    process.env.MAIL_FROM = 'custom-sender@example.com';

    const { createEmailService } = await import('../service/email');
    const service = createEmailService();

    const sendMailStub = sandbox.stub(service.transportInstance, 'sendMail');
    sendMailStub.resolves({
      messageId: 'test-message-id',
      envelope: { from: 'custom-sender@example.com', to: ['to@example.com'] },
    });

    // Act
    await service.sendEmail({
      emailAddress: 'test@example.com',
      subject: 'Test Subject',
      textMessage: 'Test content',
    });

    // Assert
    expect(sendMailStub.calledOnce).toBe(true);
    expect(sendMailStub.firstCall.args[0]).toHaveProperty('from', 'custom-sender@example.com');

    // Cleanup
    delete process.env.MAIL_FROM;
  });
});

describe('EmailService.sendEmail recipient-address log safety', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    vi.resetModules();
    mockLoggerInfo.mockClear();
    mockLoggerWarn.mockClear();
    mockLoggerError.mockClear();
    mockLogError.mockClear();
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should not log the full recipient address on the pre-send info log, but should log the domain', async () => {
    // Arrange
    const { createEmailService } = await import('../service/email');
    const { EmailStore } = await import('../transport/testing-transport');
    const service = createEmailService();
    EmailStore.getInstance().clear();

    // Act
    await service.sendEmail({
      emailAddress: 'recipient@example.com',
      subject: 'Test Subject',
      textMessage: 'Test content',
      htmlMessage: '<p>Test content</p>',
    });

    // Assert: the full address never appears in any logger.info argument,
    // but the domain does (so the test can't pass by the log being removed/empty).
    const infoArgs = flattenCallArgs(mockLoggerInfo);
    expect(infoArgs).not.toContain('recipient@example.com');
    expect(infoArgs).toContain('example.com');
  });

  it('should not log the full recipient address on the failure log, but should keep it diagnosable', async () => {
    // Arrange
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();

    const sendMailStub = sandbox.stub(service.transportInstance, 'sendMail');
    sendMailStub.rejects(new Error('Sending failed'));

    // Act
    const result = await service.sendEmail({
      emailAddress: 'recipient@example.com',
      subject: 'Test Subject',
      textMessage: 'Test content',
    });

    // Assert
    expect(result).toBeNull();
    const errorArgs = flattenCallArgs(mockLoggerError);
    expect(errorArgs).not.toContain('recipient@example.com');
    expect(errorArgs).toContain('example.com');
    expect(errorArgs).toContain('Test Subject');
  });

  it('should not log the recipient address carried by a nodemailer-shaped transport error', async () => {
    // Arrange
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();

    const transportError = Object.assign(
      new Error('550 5.1.1 <recipient@example.com>: Recipient address rejected'),
      {
        code: 'EENVELOPE',
        responseCode: 550,
        command: 'RCPT TO',
        response: '550 5.1.1 <recipient@example.com>: Recipient address rejected',
        recipient: 'recipient@example.com',
        rejected: ['recipient@example.com'],
      },
    );
    sandbox.stub(service.transportInstance, 'sendMail').rejects(transportError);

    // Act
    const result = await service.sendEmail({
      emailAddress: 'recipient@example.com',
      subject: 'Test Subject',
      textMessage: 'Test content',
    });

    // Assert
    expect(result).toBeNull();
    expect(mockLogError).not.toHaveBeenCalled();
    const errorArgs = flattenCallArgs(mockLoggerError);
    expect(errorArgs).not.toContain('recipient@example.com');
    expect(errorArgs).toContain('example.com');
    expect(errorArgs).toContain('EENVELOPE');
    expect(errorArgs).toContain('550');
  });
});

describe('EmailService.sendEmailOrThrow', () => {
  let sandbox: sinon.SinonSandbox;

  const mailData = {
    emailAddress: 'recipient@example.com',
    subject: 'Test Subject',
    textMessage: 'Test content',
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(() => {
    sandbox.restore();
    vi.unstubAllEnvs();
  });

  it('should return the message info when the transport accepts the message', async () => {
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();
    const info = { messageId: 'test-message-id', envelope: { from: 'sender@example.com', to: ['recipient@example.com'] } };
    sandbox.stub(service.transportInstance, 'sendMail').resolves(info);

    const result = await service.sendEmailOrThrow(mailData);

    expect(result).toBe(info);
  });

  it('should throw EmailNotSentError, leaking no address, when the transport error quotes the recipient', async () => {
    // Import the class after resetModules so instanceof sees the service's copy.
    const { createEmailService } = await import('../service/email');
    const { EmailNotSentError } = await import('@/common/exceptions');
    const service = createEmailService();
    const rejection = '550 5.1.1 <recipient@example.com>: Recipient address rejected';
    sandbox.stub(service.transportInstance, 'sendMail').rejects(Object.assign(new Error(rejection), {
      code: 'EENVELOPE',
      responseCode: 550,
      command: 'RCPT TO',
      response: rejection,
      recipient: 'recipient@example.com',
      rejected: ['recipient@example.com'],
    }));

    const thrown = await service.sendEmailOrThrow(mailData).catch((error: unknown) => error) as Error;

    expect(thrown).toBeInstanceOf(EmailNotSentError);
    expect(thrown.name).toBe('EmailNotSentError');
    expect(thrown.message).toBe(new EmailNotSentError().message);
    expect(thrown.cause).toBeUndefined();
    // JSON.stringify skips an Error's message and stack, so read own properties.
    const ownValues = Object.getOwnPropertyNames(thrown)
      .map((key) => inspect((thrown as unknown as Record<string, unknown>)[key]))
      .join(' || ');
    expect(ownValues).toContain(thrown.message);
    expect(ownValues).not.toContain('recipient@example.com');

    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    const errorArgs = flattenCallArgs(mockLoggerError);
    expect(errorArgs).not.toContain('recipient@example.com');
    expect(errorArgs).toContain('example.com');
    expect(errorArgs).toContain('EENVELOPE');
  });

  it('should throw and log a failure when the transport returns nothing', async () => {
    const { createEmailService } = await import('../service/email');
    const service = createEmailService();
    sandbox.stub(service.transportInstance, 'sendMail').resolves(undefined);

    await expect(service.sendEmailOrThrow(mailData)).rejects.toMatchObject({ name: 'EmailNotSentError' });
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it('should be exposed on EmailInterface', async () => {
    const { default: EmailService } = await import('../service/email');
    const { default: EmailInterface } = await import('../interface');
    const emailInterface = new EmailInterface();
    const info = { messageId: 'test-message-id', envelope: { from: 'sender@example.com', to: ['recipient@example.com'] } };
    const sendMailStub = sandbox.stub(EmailService.transportInstance, 'sendMail');

    sendMailStub.resolves(info);
    await expect(emailInterface.sendEmailOrThrow(mailData)).resolves.toBe(info);

    sendMailStub.rejects(new Error('Sending failed'));
    await expect(emailInterface.sendEmailOrThrow(mailData)).rejects.toMatchObject({ name: 'EmailNotSentError' });
    await expect(emailInterface.sendEmail(mailData)).resolves.toBeNull();
  });
});

describe('MailConfig Type Validation', () => {
  it('should accept valid MailConfig with smtp transport', async () => {
    const { isValidMailConfig } = await import('../model/types');

    const config = {
      transport: 'smtp' as const,
      from: 'noreply@example.com',
      settings: {
        host: 'smtp.example.com',
        port: 587,
        secure: true,
        user: 'user',
        pass: 'password',
      },
    };

    expect(isValidMailConfig(config)).toBe(true);
  });

  it('should accept valid MailConfig with mailpit transport', async () => {
    const { isValidMailConfig } = await import('../model/types');

    const config = {
      transport: 'mailpit' as const,
      from: 'noreply@example.com',
      settings: {},
    };

    expect(isValidMailConfig(config)).toBe(true);
  });

  it('should accept valid MailConfig with development transport', async () => {
    const { isValidMailConfig } = await import('../model/types');

    const config = {
      transport: 'development' as const,
      from: 'noreply@example.com',
      settings: {
        outputDir: 'logs/mail',
      },
    };

    expect(isValidMailConfig(config)).toBe(true);
  });

  it('should accept valid MailConfig with testing transport', async () => {
    const { isValidMailConfig } = await import('../model/types');

    const config = {
      transport: 'testing' as const,
      from: 'noreply@example.com',
      settings: {},
    };

    expect(isValidMailConfig(config)).toBe(true);
  });

  it('should reject MailConfig with missing required fields', async () => {
    const { isValidMailConfig } = await import('../model/types');

    // Missing transport
    expect(isValidMailConfig({
      from: 'noreply@example.com',
      settings: {},
    })).toBe(false);

    // Missing from
    expect(isValidMailConfig({
      transport: 'smtp',
      settings: {},
    })).toBe(false);

    // Missing settings
    expect(isValidMailConfig({
      transport: 'smtp',
      from: 'noreply@example.com',
    })).toBe(false);
  });

  it('should reject MailConfig with invalid transport type', async () => {
    const { isValidMailConfig } = await import('../model/types');

    const config = {
      transport: 'invalid-transport',
      from: 'noreply@example.com',
      settings: {},
    };

    expect(isValidMailConfig(config)).toBe(false);
  });
});
