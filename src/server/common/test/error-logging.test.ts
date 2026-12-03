import { describe, it, expect, vi } from 'vitest';
import { DatabaseError } from 'sequelize';
import { DatabaseError as PgDatabaseError } from 'pg';
import { serializeError } from '@/server/common/helper/log-serializers';
import logger from '@/server/common/helper/logger';
import { logError, getSafeErrorMessage, isKnownError } from '@/server/common/helper/error-logger';

// Define some test error types
class KnownErrorType extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnownErrorType';
  }
}

class AnotherKnownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnotherKnownError';
  }
}

describe('Error Logging Utilities', () => {
  describe('logError', () => {
    it('should log Error instances with stack trace', () => {
      const error = new Error('Test error message');
      // This test just verifies the function doesn't throw
      expect(() => logError(error, 'Test context')).not.toThrow();
    });

    it('does not put database driver values in the log line', () => {
      const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const driver = Object.assign(new Error('invalid input syntax for type uuid: "leak@example.com"'), { code: '22P02' });
      logError(new DatabaseError(driver as any), 'ctx');
      expect(String(spy.mock.calls[0][1])).not.toContain('leak@example.com');
      spy.mockRestore();
    });

    it('does not put raw pg driver values in the log line', () => {
      const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const pgErr = Object.assign(
        new PgDatabaseError('invalid input syntax for type uuid: "leak@example.com"', 10, 'error'),
        { severity: 'ERROR', code: '22P02', detail: 'Key (email)=(leak@example.com) is bad.' },
      );
      logError(pgErr, 'ctx');
      expect(String(spy.mock.calls[0][1])).not.toContain('leak@example.com');
      expect(String(spy.mock.calls[0][1])).toContain('22P02');
      spy.mockRestore();
    });

    it('scrubs a plain spread pg-boss error object', () => {
      const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const pgErr = Object.assign(
        new PgDatabaseError('duplicate key', 10, 'error'),
        { severity: 'ERROR', code: '23505', detail: 'Key (email)=(leak@example.com) already exists.' },
      );
      const plain = { ...pgErr, message: pgErr.message, stack: pgErr.stack };
      logError(plain, 'ctx');
      expect(spy.mock.calls[0][1]).toBe('Non-Error object thrown');
      expect(JSON.stringify(serializeError((spy.mock.calls[0][0] as any).error))).not.toContain('leak@example.com');
      spy.mockRestore();
    });

    it('logs a plain error with its own message', () => {
      const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      logError(new Error('plain failure'), 'ctx');
      expect(spy.mock.calls[0][1]).toBe('plain failure');
      spy.mockRestore();
    });

    it('should log non-Error values', () => {
      expect(() => logError('String error', 'Test context')).not.toThrow();
      expect(() => logError({ message: 'Object error' }, 'Test context')).not.toThrow();
      expect(() => logError(null, 'Test context')).not.toThrow();
    });
  });

  describe('getSafeErrorMessage', () => {
    it('should return error message for known error types', () => {
      const error = new KnownErrorType('This is a known error');
      const message = getSafeErrorMessage(error, [KnownErrorType]);
      expect(message).toBe('This is a known error');
    });

    it('should return generic message for unknown error types', () => {
      const error = new Error('Internal system details here');
      const message = getSafeErrorMessage(error, [KnownErrorType]);
      expect(message).toBe('An unexpected error occurred');
    });

    it('should return generic message for non-Error values', () => {
      const message1 = getSafeErrorMessage('string error', []);
      expect(message1).toBe('An unexpected error occurred');

      const message2 = getSafeErrorMessage({ foo: 'bar' }, []);
      expect(message2).toBe('An unexpected error occurred');

      const message3 = getSafeErrorMessage(null, []);
      expect(message3).toBe('An unexpected error occurred');
    });

    it('should work with multiple known error types', () => {
      const error1 = new KnownErrorType('Known error 1');
      const error2 = new AnotherKnownError('Known error 2');
      const error3 = new Error('Unknown error');

      const knownTypes = [KnownErrorType, AnotherKnownError];

      expect(getSafeErrorMessage(error1, knownTypes)).toBe('Known error 1');
      expect(getSafeErrorMessage(error2, knownTypes)).toBe('Known error 2');
      expect(getSafeErrorMessage(error3, knownTypes)).toBe('An unexpected error occurred');
    });

    it('should return generic message when no known types provided', () => {
      const error = new KnownErrorType('This should not be exposed');
      const message = getSafeErrorMessage(error, []);
      expect(message).toBe('An unexpected error occurred');
    });
  });

  describe('isKnownError', () => {
    it('should return true for known error types', () => {
      const error = new KnownErrorType('Test error');
      expect(isKnownError(error, [KnownErrorType])).toBe(true);
    });

    it('should return false for unknown error types', () => {
      const error = new Error('Test error');
      expect(isKnownError(error, [KnownErrorType])).toBe(false);
    });

    it('should return false for non-Error values', () => {
      expect(isKnownError('string', [KnownErrorType])).toBe(false);
      expect(isKnownError({ message: 'object' }, [KnownErrorType])).toBe(false);
      expect(isKnownError(null, [KnownErrorType])).toBe(false);
    });

    it('should work with multiple error types', () => {
      const error1 = new KnownErrorType('Error 1');
      const error2 = new AnotherKnownError('Error 2');
      const error3 = new Error('Unknown');

      const knownTypes = [KnownErrorType, AnotherKnownError];

      expect(isKnownError(error1, knownTypes)).toBe(true);
      expect(isKnownError(error2, knownTypes)).toBe(true);
      expect(isKnownError(error3, knownTypes)).toBe(false);
    });
  });
});
