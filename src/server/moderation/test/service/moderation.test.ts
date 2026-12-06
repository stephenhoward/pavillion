import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { Op, UniqueConstraintError } from 'sequelize';

import { Report, ReportCategory, ReportStatus } from '@/common/model/report';
import { DuplicateReportError, FederatedReportRateLimitError, ReportValidationError } from '@/common/exceptions/report';
import { ReportEntity } from '@/server/moderation/entity/report';
import { EventReporterEntity } from '@/server/moderation/entity/event_reporter';
import { ReportEscalationEntity } from '@/server/moderation/entity/report_escalation';
import ModerationService from '@/server/moderation/service/moderation';
import UnverifiedReportCleanupService from '@/server/moderation/service/unverified-report-cleanup';
import { EventNotFoundError } from '@/common/exceptions/calendar';
import {
  ReportNotFoundError,
  InvalidVerificationTokenError,
  ReportAlreadyResolvedError,
  EmailRateLimitError,
} from '@/server/moderation/exceptions';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import { CalendarEvent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { Account } from '@/common/model/account';
import { NoSigningCalendarError } from '@/server/moderation/exceptions';
import config from 'config';

/** A valid UUID v4 for use in tests. */
const VALID_UUID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

/**
 * The IRI `ActivityPubInterface.publishFlag` reports back for a published
 * Flag. Moderation records it as `forwarded_report_id` and never derives it,
 * so the stub returns a value the service could not have constructed itself.
 */
const PUBLISHED_FLAG_IRI = 'https://local.instance/flags/2f8b1c30-5a4d-4c11-9a7e-8b6f0d2e4a91';

describe('ModerationService', () => {
  let sandbox: sinon.SinonSandbox;
  let service: ModerationService;
  let eventBus: EventEmitter;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = new ModerationService(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('validateReportFields', () => {

    it('should return no errors for valid input', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', 'Valid description');

      expect(errors).toHaveLength(0);
    });

    it('should return error when eventId is missing', () => {
      const errors = service.validateReportFields(undefined, 'spam', 'Description');

      expect(errors).toContain('Event ID is required');
    });

    it('should return error when eventId is empty string', () => {
      const errors = service.validateReportFields('', 'spam', 'Description');

      expect(errors).toContain('Event ID is required');
    });

    it('should return error when eventId is not a valid UUID', () => {
      const errors = service.validateReportFields('not-a-uuid', 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should return error when eventId is a non-string type (number)', () => {
      const errors = service.validateReportFields(12345, 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should return error when eventId is an object', () => {
      const errors = service.validateReportFields({ id: 'test' }, 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should return error when eventId is a boolean', () => {
      const errors = service.validateReportFields(true, 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should return error when eventId is a UUID-like string with wrong version digit', () => {
      // UUID v3 format (version digit is 3, not 4)
      const errors = service.validateReportFields('550e8400-e29b-31d4-a716-446655440000', 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should return error when eventId is a UUID with wrong variant bits', () => {
      // Valid v4 version digit but variant bits are wrong (starts with 0 instead of 8-b)
      const errors = service.validateReportFields('550e8400-e29b-41d4-0716-446655440000', 'spam', 'Description');

      expect(errors).toContain('Event ID must be a valid UUID');
    });

    it('should accept a valid UUID v4 eventId', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', 'Description');

      const eventIdErrors = errors.filter(e => e.includes('Event ID'));
      expect(eventIdErrors).toHaveLength(0);
    });

    it('should accept an uppercase UUID v4 eventId', () => {
      const errors = service.validateReportFields('A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D', 'spam', 'Description');

      const eventIdErrors = errors.filter(e => e.includes('Event ID'));
      expect(eventIdErrors).toHaveLength(0);
    });

    it('should return error when category is missing', () => {
      const errors = service.validateReportFields(VALID_UUID, undefined, 'Description');

      expect(errors).toContain('Category is required');
    });

    it('should return error when category is empty string', () => {
      const errors = service.validateReportFields(VALID_UUID, '', 'Description');

      expect(errors).toContain('Category is required');
    });

    it('should return error when category is not in the allowlist', () => {
      const errors = service.validateReportFields(VALID_UUID, 'not_a_valid_category', 'Description');

      expect(errors.some(e => e.includes('Invalid category'))).toBe(true);
    });

    it('should accept all valid report categories', () => {
      const validCategories = ['spam', 'inappropriate', 'misleading', 'harassment', 'other'];

      for (const category of validCategories) {
        const errors = service.validateReportFields(VALID_UUID, category, 'Description');
        const categoryErrors = errors.filter(e => e.includes('category') || e.includes('Category'));
        expect(categoryErrors).toHaveLength(0);
      }
    });

    it('should return error when description is missing', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', undefined);

      expect(errors).toContain('Description is required');
    });

    it('should return error when description is empty string', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', '');

      expect(errors).toContain('Description is required');
    });

    it('should return error when description is only whitespace', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', '   ');

      expect(errors).toContain('Description is required');
    });

    it('should return error when description is a number', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', 12345);

      expect(errors).toContain('Description must be a string');
    });

    it('should return error when description is a boolean', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', true);

      expect(errors).toContain('Description must be a string');
    });

    it('should return error when description is an object', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', { text: 'hello' });

      expect(errors).toContain('Description must be a string');
    });

    it('should return error when description is an array', () => {
      const errors = service.validateReportFields(VALID_UUID, 'spam', ['line1', 'line2']);

      expect(errors).toContain('Description must be a string');
    });

    it('should return error when description exceeds 2000 characters', () => {
      const longDescription = 'a'.repeat(2001);
      const errors = service.validateReportFields(VALID_UUID, 'spam', longDescription);

      expect(errors.some(e => e.includes('2000 characters or fewer'))).toBe(true);
    });

    it('should accept a description of exactly 2000 characters', () => {
      const exactDescription = 'a'.repeat(2000);
      const errors = service.validateReportFields(VALID_UUID, 'spam', exactDescription);

      const descErrors = errors.filter(e => e.includes('Description') || e.includes('characters'));
      expect(descErrors).toHaveLength(0);
    });

    it('should collect multiple errors when multiple fields are invalid', () => {
      const errors = service.validateReportFields(undefined, undefined, undefined);

      expect(errors.length).toBeGreaterThanOrEqual(3);
      expect(errors).toContain('Event ID is required');
      expect(errors).toContain('Category is required');
      expect(errors).toContain('Description is required');
    });
  });

  describe('validateListFilters', () => {
    it('should reject the retired under_review status filter', () => {
      expect(() => {
        service.validateListFilters({ status: 'under_review' } as any);
      }).toThrow(/Invalid status/);
    });
  });

  describe('validateEmailField', () => {

    it('should return no errors for a valid email', () => {
      const errors = service.validateEmailField('test@example.com');

      expect(errors).toHaveLength(0);
    });

    it('should return error when email is missing', () => {
      const errors = service.validateEmailField(undefined);

      expect(errors).toContain('Email is required');
    });

    it('should return error when email is empty string', () => {
      const errors = service.validateEmailField('');

      expect(errors).toContain('Email is required');
    });

    it('should return error when email exceeds 254 characters', () => {
      const longEmail = 'a'.repeat(250) + '@test.com';
      const errors = service.validateEmailField(longEmail);

      expect(errors.some(e => e.includes('254 characters or fewer'))).toBe(true);
    });

    it('should return error when email format is invalid', () => {
      const errors = service.validateEmailField('not-an-email');

      expect(errors).toContain('A valid email address is required');
    });

    it('should return error when email is not a string', () => {
      const errors = service.validateEmailField(12345);

      expect(errors).toContain('A valid email address is required');
    });

    it('should accept an email of exactly 254 characters', () => {
      const exactEmail = 'a'.repeat(244) + '@test.com';
      const errors = service.validateEmailField(exactEmail);

      expect(errors).toHaveLength(0);
    });
  });

  describe('validateCreateReportForEventInput', () => {

    it('should not throw for valid authenticated report input', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterType: 'authenticated',
          reporterAccountId: 'account-1',
        });
      }).not.toThrow();
    });

    it('should not throw for valid anonymous report input', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterEmail: 'test@example.com',
          reporterType: 'anonymous',
        });
      }).not.toThrow();
    });

    it('should throw ReportValidationError for invalid eventId', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: 'not-a-uuid',
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterType: 'authenticated',
        });
      }).toThrow(ReportValidationError);
    });

    it('should throw ReportValidationError for invalid category', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: 'invalid' as ReportCategory,
          description: 'Valid report',
          reporterType: 'authenticated',
        });
      }).toThrow(ReportValidationError);
    });

    it('should throw ReportValidationError for empty description', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: '   ',
          reporterType: 'authenticated',
        });
      }).toThrow(ReportValidationError);
    });

    it('should throw ReportValidationError for non-string description (number)', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 123 as any,
          reporterType: 'authenticated',
        });
      }).toThrow(ReportValidationError);
    });

    it('should throw ReportValidationError for missing email on anonymous reports', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterType: 'anonymous',
        });
      }).toThrow(ReportValidationError);
    });

    it('should throw ReportValidationError for invalid email on anonymous reports', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterEmail: 'not-an-email',
          reporterType: 'anonymous',
        });
      }).toThrow(ReportValidationError);
    });

    it('should not validate email for authenticated reports', () => {
      expect(() => {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid report',
          reporterType: 'authenticated',
          // No email provided and that is fine for authenticated
        });
      }).not.toThrow();
    });

    it('should collect all errors across all fields in a single exception', () => {
      try {
        service.validateCreateReportForEventInput({
          eventId: 'not-a-uuid',
          category: 'invalid' as ReportCategory,
          description: '',
          reporterEmail: 'bad-email',
          reporterType: 'anonymous',
        });
        // Should not reach here
        expect(true).toBe(false);
      }
      catch (error) {
        expect(error).toBeInstanceOf(ReportValidationError);
        const validationError = error as ReportValidationError;
        expect(validationError.errors.length).toBeGreaterThanOrEqual(4);
        expect(validationError.errors.some(e => e.includes('UUID'))).toBe(true);
        expect(validationError.errors.some(e => e.includes('category'))).toBe(true);
        expect(validationError.errors.some(e => e.includes('Description'))).toBe(true);
        expect(validationError.errors.some(e => e.includes('email'))).toBe(true);
      }
    });

    it('should include email errors along with field errors for anonymous reports', () => {
      try {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 'Valid description',
          reporterEmail: 'a'.repeat(260),
          reporterType: 'anonymous',
        });
        expect(true).toBe(false);
      }
      catch (error) {
        expect(error).toBeInstanceOf(ReportValidationError);
        const validationError = error as ReportValidationError;
        expect(validationError.errors.some(e => e.includes('254 characters'))).toBe(true);
      }
    });

    it('should include "must be a string" error when non-string description is provided', () => {
      try {
        service.validateCreateReportForEventInput({
          eventId: VALID_UUID,
          category: ReportCategory.SPAM,
          description: 42 as any,
          reporterType: 'authenticated',
        });
        expect(true).toBe(false);
      }
      catch (error) {
        expect(error).toBeInstanceOf(ReportValidationError);
        const validationError = error as ReportValidationError;
        expect(validationError.errors).toContain('Description must be a string');
      }
    });
  });

  describe('createReport', () => {

    it('should create a report for an anonymous reporter with hashed email and verification token', async () => {
      const hasReporterStub = sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(false);

      // Stub the entity save to return a model-like entity
      const report = new Report('report-id-1');
      report.eventId = 'event-1';
      report.calendarId = 'calendar-1';
      report.category = ReportCategory.SPAM;
      report.description = 'This is spam';
      report.reporterType = 'anonymous';
      report.status = ReportStatus.PENDING_VERIFICATION;

      const mockEntity = {
        save: sandbox.stub().resolves({
          toModel: () => report,
        }),
      };
      sandbox.stub(ReportEntity, 'fromModel').returns(mockEntity as any);

      const mockReporterEntity = {
        save: sandbox.stub().resolves({}),
      };
      sandbox.stub(EventReporterEntity, 'fromModel').returns(mockReporterEntity as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'This is spam',
        reporterEmail: 'test@example.com',
        reporterType: 'anonymous',
      });

      expect(result).toBeDefined();
      expect(result.eventId).toBe('event-1');
      expect(hasReporterStub.calledOnce).toBe(true);
      expect(mockEntity.save.calledOnce).toBe(true);
      expect(mockReporterEntity.save.calledOnce).toBe(true);
      expect(emitSpy.calledWith('reportCreated')).toBe(true);
    });

    it('should set verification token and expiration for anonymous reporters', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(false);

      let capturedReport: Report | null = null;
      sandbox.stub(ReportEntity, 'fromModel').callsFake((r: Report) => {
        capturedReport = r;
        return {
          save: sandbox.stub().resolves({ toModel: () => r }),
        } as any;
      });
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Spam event',
        reporterEmail: 'test@example.com',
        reporterType: 'anonymous',
      });

      expect(capturedReport).not.toBeNull();
      expect(capturedReport!.verificationToken).toBeTruthy();
      expect(capturedReport!.verificationToken!.length).toBe(64); // 32 bytes hex
      expect(capturedReport!.verificationExpiration).toBeInstanceOf(Date);
      expect(capturedReport!.verificationExpiration!.getTime()).toBeGreaterThan(Date.now());
      expect(capturedReport!.status).toBe(ReportStatus.PENDING_VERIFICATION);
    });

    it('should hash the email for anonymous reporters', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(false);

      let capturedReport: Report | null = null;
      sandbox.stub(ReportEntity, 'fromModel').callsFake((r: Report) => {
        capturedReport = r;
        return {
          save: sandbox.stub().resolves({ toModel: () => r }),
        } as any;
      });
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.INAPPROPRIATE,
        description: 'Bad content',
        reporterEmail: 'Test@Example.com',
        reporterType: 'anonymous',
      });

      expect(capturedReport).not.toBeNull();
      expect(capturedReport!.reporterEmailHash).toBeTruthy();
      // Email should be lowercased before hashing
      expect(capturedReport!.reporterEmailHash!.length).toBe(64); // SHA-256 hex
    });

    it('should set status to submitted for authenticated reporters', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      let capturedReport: Report | null = null;
      sandbox.stub(ReportEntity, 'fromModel').callsFake((r: Report) => {
        capturedReport = r;
        return {
          save: sandbox.stub().resolves({ toModel: () => r }),
        } as any;
      });
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.HARASSMENT,
        description: 'Harassing content',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      });

      expect(capturedReport).not.toBeNull();
      expect(capturedReport!.status).toBe(ReportStatus.SUBMITTED);
      expect(capturedReport!.reporterAccountId).toBe('account-1');
      expect(capturedReport!.verificationToken).toBeNull();
    });

    it('should set admin fields for administrator reporters', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      let capturedReport: Report | null = null;
      sandbox.stub(ReportEntity, 'fromModel').callsFake((r: Report) => {
        capturedReport = r;
        return {
          save: sandbox.stub().resolves({ toModel: () => r }),
        } as any;
      });
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      const deadline = new Date('2026-03-01');

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.MISLEADING,
        description: 'Misleading event info',
        reporterAccountId: 'admin-account-1',
        reporterType: 'administrator',
        adminId: 'admin-account-1',
        adminPriority: 'high',
        adminDeadline: deadline,
        adminNotes: 'Urgent review needed',
      });

      expect(capturedReport).not.toBeNull();
      expect(capturedReport!.status).toBe(ReportStatus.SUBMITTED);
      expect(capturedReport!.adminId).toBe('admin-account-1');
      expect(capturedReport!.adminPriority).toBe('high');
      expect(capturedReport!.adminDeadline).toEqual(deadline);
      expect(capturedReport!.adminNotes).toBe('Urgent review needed');
    });

    it('should throw DuplicateReportError if reporter already reported the event', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(true);
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(false);
      sandbox.stub(UnverifiedReportCleanupService.prototype, 'cleanupExpiredUnverifiedReports')
        .resolves({ reportsDeleted: 0, reporterRowsDeleted: 0 });

      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Spam again',
        reporterEmail: 'test@example.com',
        reporterType: 'anonymous',
      })).rejects.toThrow(DuplicateReportError);
    });

    it('should throw an error if anonymous report is missing email', async () => {
      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Missing email',
        reporterType: 'anonymous',
      })).rejects.toThrow('Reporter email is required for anonymous reports');
    });

    it('should throw EmailRateLimitError when email exceeds rate limit', async () => {
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(true);

      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Too many reports',
        reporterEmail: 'spammer@example.com',
        reporterType: 'anonymous',
      })).rejects.toThrow(EmailRateLimitError);
    });

    it('should check email rate limit before duplicate check for anonymous reporters', async () => {
      sandbox.stub(service, 'isEmailBlocked').resolves(false);
      const emailRateLimitStub = sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(true);
      const duplicateStub = sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Rate limited',
        reporterEmail: 'limited@example.com',
        reporterType: 'anonymous',
      })).rejects.toThrow(EmailRateLimitError);

      // Email rate limit should be checked
      expect(emailRateLimitStub.calledOnce).toBe(true);
      // Duplicate check should NOT be reached since rate limit was hit first
      expect(duplicateStub.called).toBe(false);
    });

    it('should not check email rate limit for authenticated reporters', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);
      const emailRateLimitStub = sandbox.stub(service, 'hasExceededEmailRateLimit');

      const report = new Report('report-id-1');
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Auth report',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      });

      expect(emailRateLimitStub.called).toBe(false);
    });

    it('should create EventReporter record for duplicate tracking', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      const report = new Report('report-id-1');
      report.eventId = 'event-1';
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);

      let capturedReporterData: any = null;
      sandbox.stub(EventReporterEntity, 'fromModel').callsFake((data: any) => {
        capturedReporterData = data;
        return { save: sandbox.stub().resolves({}) } as any;
      });

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Test',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      });

      expect(capturedReporterData).not.toBeNull();
      expect(capturedReporterData.eventId).toBe('event-1');
      expect(capturedReporterData.reporterIdentifier).toBe('account-1');
      expect(capturedReporterData.reportId).toBe('report-id-1');
    });

    it('should throw DuplicateReportError and clean up orphaned report on concurrent duplicate insert', async () => {
      // Simulate the race condition: hasReporterAlreadyReported passes (returns false)
      // but a concurrent request inserts the EventReporter first, so our save
      // hits the DB unique constraint
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      const report = new Report('report-id-orphan');
      report.eventId = 'event-1';
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);

      const destroyStub = sandbox.stub(ReportEntity, 'destroy').resolves(1);

      // EventReporterEntity.save() throws UniqueConstraintError to simulate
      // the concurrent insert that won the race
      const uniqueError = new UniqueConstraintError({});
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().rejects(uniqueError),
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Concurrent duplicate',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      })).rejects.toThrow(DuplicateReportError);

      // The orphaned ReportEntity should be cleaned up
      expect(destroyStub.calledOnce).toBe(true);
      expect(destroyStub.firstCall.args[0]).toEqual({ where: { id: 'report-id-orphan' } });

      // No domain event should be emitted for a failed creation
      expect(emitSpy.calledWith('reportCreated')).toBe(false);
    });

    it('should re-throw non-UniqueConstraintError errors from EventReporterEntity.save()', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      const report = new Report('report-id-1');
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);

      // Simulate a generic database error (not a unique constraint violation)
      const genericError = new Error('Connection lost');
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().rejects(genericError),
      } as any);

      await expect(service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.SPAM,
        description: 'Test',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      })).rejects.toThrow('Connection lost');
    });
  });

  describe('hasExceededEmailRateLimit', () => {

    it('should return true when report count equals the max limit', async () => {
      const countStub = sandbox.stub(ReportEntity, 'count').resolves(3);

      const result = await service.hasExceededEmailRateLimit('some-email-hash');

      expect(result).toBe(true);
      expect(countStub.calledOnce).toBe(true);
    });

    it('should return true when report count exceeds the max limit', async () => {
      sandbox.stub(ReportEntity, 'count').resolves(5);

      const result = await service.hasExceededEmailRateLimit('some-email-hash');

      expect(result).toBe(true);
    });

    it('should return false when report count is below the max limit', async () => {
      sandbox.stub(ReportEntity, 'count').resolves(1);

      const result = await service.hasExceededEmailRateLimit('some-email-hash');

      expect(result).toBe(false);
    });

    it('should return false when no recent reports exist', async () => {
      sandbox.stub(ReportEntity, 'count').resolves(0);

      const result = await service.hasExceededEmailRateLimit('some-email-hash');

      expect(result).toBe(false);
    });

    it('should query with correct email hash and time window', async () => {
      const countStub = sandbox.stub(ReportEntity, 'count').resolves(0);

      await service.hasExceededEmailRateLimit('test-hash-123');

      expect(countStub.calledOnce).toBe(true);
      const callArgs = countStub.firstCall.args[0] as any;
      expect(callArgs.where.reporter_email_hash).toBe('test-hash-123');
      // The created_at filter should use Op.gte with a date within the window
      expect(callArgs.where.created_at).toBeDefined();
    });
  });

  describe('receiveRemoteReport abuse controls', () => {
    const REMOTE_INSTANCE = 'remote.example';
    const MAX_PER_INSTANCE = config.get<number>('rateLimit.moderation.federatedReportByInstance.max');
    const WINDOW_MS = config.get<number>('rateLimit.moderation.federatedReportByInstance.windowMs');
    let fedService: ModerationService;
    let saveStub: sinon.SinonStub;
    /** Stands in for the rows in `reports`: what the service has written. */
    let filedReports: Array<{ eventId: string; instance: string; createdAt: Date }>;

    /**
     * Builds a service whose event lookup succeeds and whose report save is
     * observable, so each test can assert on whether a report was written.
     */
    beforeEach(() => {
      const mockCalendarInterface = {
        getEventById: sandbox.stub().resolves({ id: VALID_UUID, calendarId: 'calendar-fed-1' }),
      } as any;
      fedService = new ModerationService(new EventEmitter(), mockCalendarInterface);

      filedReports = [];
      const savedReport = new Report('report-fed-1');
      savedReport.eventId = VALID_UUID;
      savedReport.calendarId = 'calendar-fed-1';
      savedReport.status = ReportStatus.SUBMITTED;
      saveStub = sandbox.stub().resolves({ toModel: () => savedReport });
      // `fromModel` is called only immediately before the save that follows it
      // on this path, so recording here is equivalent to recording the write.
      sandbox.stub(ReportEntity, 'fromModel').callsFake((report: any) => {
        filedReports.push({
          eventId: report.eventId,
          instance: report.forwardedFromInstance,
          createdAt: new Date(),
        });
        return { save: saveStub } as any;
      });
    });

    const remoteReport = (overrides: Record<string, any> = {}) => ({
      eventId: VALID_UUID,
      category: ReportCategory.SPAM,
      description: 'Federated report',
      forwardedFromInstance: REMOTE_INSTANCE,
      forwardedReportId: 'https://remote.example/flags/1',
      ...overrides,
    });

    /**
     * Boundary conditions for `validateRemoteReportFields`. That validator is
     * private (see its JSDoc), so it is exercised through the only caller that
     * can reach it — which also means these assert the outcome that matters:
     * whether the report was refused or filed.
     */
    describe('validateRemoteReportFields', () => {
      beforeEach(() => {
        // findAll answers the per-instance cap; count answers pattern
        // detection, which runs after the save.
        sandbox.stub(ReportEntity, 'findAll').resolves([]);
        sandbox.stub(ReportEntity, 'count').resolves(0);
      });

      it('rejects a description longer than the local report limit', async () => {
        await expect(
          fedService.receiveRemoteReport(remoteReport({ description: 'x'.repeat(2001) })),
        ).rejects.toBeInstanceOf(ReportValidationError);

        expect(saveStub.called, 'no report may be persisted').toBe(false);
      });

      it('accepts a description at exactly the limit', async () => {
        await fedService.receiveRemoteReport(remoteReport({ description: 'x'.repeat(2000) }));

        expect(saveStub.calledOnce).toBe(true);
      });

      it('accepts an empty description', async () => {
        // A Flag legitimately carries no content; the category is the report.
        // This divergence from validateReportFields is deliberate.
        await fedService.receiveRemoteReport(remoteReport({ description: '' }));

        expect(saveStub.calledOnce).toBe(true);
      });

      it('rejects a missing or empty forwardedFromInstance', async () => {
        // The per-(event, instance) cap is keyed on this field. An empty
        // string would pool every unparseable sender into one bucket and
        // undefined would surface as a raw database error, not a rejection.
        for (const forwardedFromInstance of ['', undefined]) {
          await expect(
            fedService.receiveRemoteReport(remoteReport({ forwardedFromInstance })),
          ).rejects.toBeInstanceOf(ReportValidationError);
        }

        expect(saveStub.called).toBe(false);
      });

      it('rejects a category outside the allowlist', async () => {
        await expect(
          fedService.receiveRemoteReport(remoteReport({ category: 'not-a-category' as any })),
        ).rejects.toBeInstanceOf(ReportValidationError);

        expect(saveStub.called).toBe(false);
      });

      it('rejects a non-string description', async () => {
        await expect(
          fedService.receiveRemoteReport(remoteReport({ description: { toString: () => 'x' } as any })),
        ).rejects.toBeInstanceOf(ReportValidationError);

        expect(saveStub.called).toBe(false);
      });

      it('does not reject an eventId that is not UUID-shaped', async () => {
        // The other deliberate divergence from validateReportFields: the id
        // was parsed out of an object IRI, and the event lookup — not the
        // string's shape — is the real invariant. A future refactor that
        // "fixes" the divergence by copying validateReportFields wholesale
        // would start rejecting ids that resolve to a real event.
        await fedService.receiveRemoteReport(remoteReport({ eventId: 'not-a-uuid' }));

        expect(saveStub.calledOnce).toBe(true);
      });
    });

    describe('per-instance report cap', () => {
      /**
       * Answers the cap's query from the reports this test has actually
       * filed, so the cap's behavior can be observed end to end rather than
       * inferred from the query the service builds.
       *
       * The fake filters by event and window only and returns every sending
       * host, leaving the "same instance" comparison to the service. Like a
       * real query, it reads the rows when called and answers a turn of the
       * event loop later, so concurrent callers can all read before any of
       * them saves unless the service's lock serializes them.
       */
      beforeEach(() => {
        sandbox.stub(ReportEntity, 'findAll').callsFake((async (options: any) => {
          const { event_id, created_at } = options.where;
          const windowStart = created_at[Op.gte] as Date;
          const rows = filedReports
            .filter((r) => r.eventId === event_id && r.createdAt >= windowStart)
            .map((r) => ({ forwarded_from_instance: r.instance }));
          await new Promise((resolve) => setImmediate(resolve));
          return rows;
        }) as any);
        // Pattern detection counts after the save; it does not bear on the cap.
        sandbox.stub(ReportEntity, 'count').resolves(0);
      });

      /** Files `count` reports, asserting each is accepted. */
      const fileReports = async (count: number, overrides: Record<string, any> = {}) => {
        for (let i = 0; i < count; i++) {
          await fedService.receiveRemoteReport(remoteReport({
            ...overrides,
            forwardedReportId: `https://remote.example/flags/${i}`,
          }));
        }
      };

      it('accepts reports from the same instance up to the cap, then suppresses', async () => {
        // The cap is not 1: a remote instance forwards each of its own users'
        // reports separately, so corroborating reports are legitimate.
        await fileReports(MAX_PER_INSTANCE);
        expect(filedReports).toHaveLength(MAX_PER_INSTANCE);

        await expect(
          fedService.receiveRemoteReport(remoteReport()),
        ).rejects.toBeInstanceOf(FederatedReportRateLimitError);

        expect(filedReports, 'suppressed reports are dropped, not persisted')
          .toHaveLength(MAX_PER_INSTANCE);
      });

      it('caps each event separately', async () => {
        // A sender that saturates one event must not lock the same instance
        // out of reporting any other event.
        const OTHER_EVENT = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
        await fileReports(MAX_PER_INSTANCE);

        await expect(
          fedService.receiveRemoteReport(remoteReport()),
        ).rejects.toBeInstanceOf(FederatedReportRateLimitError);

        await fedService.receiveRemoteReport(remoteReport({ eventId: OTHER_EVENT }));

        expect(
          filedReports.filter((r) => r.eventId === OTHER_EVENT),
          'a saturated event does not suppress reports about another event',
        ).toHaveLength(1);
      });

      it('caps each reporting instance separately', async () => {
        // Otherwise one hostile instance could silence every other instance's
        // reports about the same event.
        const OTHER_INSTANCE = 'other.example';
        await fileReports(MAX_PER_INSTANCE);

        await expect(
          fedService.receiveRemoteReport(remoteReport()),
        ).rejects.toBeInstanceOf(FederatedReportRateLimitError);

        await fedService.receiveRemoteReport(remoteReport({ forwardedFromInstance: OTHER_INSTANCE }));

        expect(
          filedReports.filter((r) => r.instance === OTHER_INSTANCE),
          'a saturated instance does not suppress another instance',
        ).toHaveLength(1);
      });

      it('does not count reports that fell out of the window', async () => {
        // The cap is a rolling window, not a lifetime total.
        for (let i = 0; i < MAX_PER_INSTANCE; i++) {
          filedReports.push({
            eventId: VALID_UUID,
            instance: REMOTE_INSTANCE,
            createdAt: new Date(Date.now() - WINDOW_MS - 60_000),
          });
        }

        await fedService.receiveRemoteReport(remoteReport());

        expect(saveStub.calledOnce, 'expired reports no longer occupy the cap').toBe(true);
      });

      it('holds the cap when reports from one instance arrive concurrently', async () => {
        // On PostgreSQL inbox handlers dispatch concurrently, so a burst of
        // Flags must not all read the count before any of them is saved.
        const attempts = MAX_PER_INSTANCE + 3;
        const results = await Promise.allSettled(
          Array.from({ length: attempts }, (_, i) => fedService.receiveRemoteReport(remoteReport({
            forwardedReportId: `https://remote.example/flags/burst-${i}`,
          }))),
        );

        expect(filedReports).toHaveLength(MAX_PER_INSTANCE);
        const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
        expect(rejected).toHaveLength(attempts - MAX_PER_INSTANCE);
        for (const r of rejected) {
          expect(r.reason).toBeInstanceOf(FederatedReportRateLimitError);
        }
      });

      it('shares one budget across subdomains of one registrable domain', async () => {
        // A peer must not get a fresh budget per subdomain it mints.
        const siblings = ['a1.remote.example', 'a2.remote.example', 'remote.example'];
        for (let i = 0; i < MAX_PER_INSTANCE; i++) {
          await fedService.receiveRemoteReport(remoteReport({
            forwardedFromInstance: siblings[i % siblings.length],
            forwardedReportId: `https://remote.example/flags/sibling-${i}`,
          }));
        }

        await expect(
          fedService.receiveRemoteReport(remoteReport({ forwardedFromInstance: 'a3.remote.example' })),
        ).rejects.toBeInstanceOf(FederatedReportRateLimitError);

        expect(filedReports).toHaveLength(MAX_PER_INSTANCE);
      });

      it('holds the cap when sibling subdomains report concurrently', async () => {
        // At unit level on purpose: the integration tier shares one SQLite
        // connection, which serializes the calls, so a burst there passes
        // without the lock. Here the fake interleaves, so a lock keyed on the
        // raw host (one bucket per subdomain) lets the burst overshoot.
        const siblings = ['a1.remote.example', 'a2.remote.example', 'remote.example'];
        const attempts = MAX_PER_INSTANCE + 3;
        const results = await Promise.allSettled(
          Array.from({ length: attempts }, (_, i) => fedService.receiveRemoteReport(remoteReport({
            forwardedFromInstance: siblings[i % siblings.length],
            forwardedReportId: `https://remote.example/flags/sibling-burst-${i}`,
          }))),
        );

        expect(filedReports).toHaveLength(MAX_PER_INSTANCE);
        const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
        expect(rejected).toHaveLength(attempts - MAX_PER_INSTANCE);
        for (const r of rejected) {
          expect(r.reason).toBeInstanceOf(FederatedReportRateLimitError);
        }
      });
    });
  });

  describe('getReportById', () => {

    it('should return a report when found', async () => {
      const report = new Report('report-id-1');
      report.eventId = 'event-1';
      report.status = ReportStatus.SUBMITTED;

      const findByPkStub = sandbox.stub(ReportEntity, 'findByPk');
      findByPkStub.resolves({
        toModel: () => report,
      } as any);

      const result = await service.getReportById('report-id-1');

      expect(result).not.toBeNull();
      expect(result!.id).toBe('report-id-1');
      expect(result!.eventId).toBe('event-1');
      expect(findByPkStub.calledWith('report-id-1')).toBe(true);
    });

    it('should return null when report not found', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves(null);

      const result = await service.getReportById('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('getReportForCalendar', () => {

    it('should scope the query to both the report id and the calendar id', async () => {
      const report = new Report('report-id-1');
      report.calendarId = 'calendar-1';

      const findOneStub = sandbox.stub(ReportEntity, 'findOne');
      findOneStub.resolves({
        toModel: () => report,
      } as any);

      const result = await service.getReportForCalendar('report-id-1', 'calendar-1');

      expect(result.id).toBe('report-id-1');
      expect(findOneStub.calledOnce).toBe(true);

      // Both keys must be present: a query scoped on id alone would return
      // another calendar's report.
      const callArgs = findOneStub.firstCall.args[0] as any;
      expect(callArgs.where.id).toBe('report-id-1');
      expect(callArgs.where.calendar_id).toBe('calendar-1');
    });

    it('should throw ReportNotFoundError when the scoped query matches no row', async () => {
      sandbox.stub(ReportEntity, 'findOne').resolves(null);

      await expect(service.getReportForCalendar('report-id-1', 'calendar-1'))
        .rejects.toThrow(ReportNotFoundError);
    });

    it('should not read the report through an unscoped lookup', async () => {
      const findByPkStub = sandbox.stub(ReportEntity, 'findByPk');
      const findAllStub = sandbox.stub(ReportEntity, 'findAll');
      const findOneStub = sandbox.stub(ReportEntity, 'findOne').resolves(null);

      await expect(service.getReportForCalendar('report-id-1', 'calendar-1'))
        .rejects.toThrow(ReportNotFoundError);

      expect(findByPkStub.called).toBe(false);
      expect(findAllStub.called).toBe(false);

      // Exactly one read, and its where clause carries nothing but the two
      // scoping keys - an id-only lookup reintroduced here would fail.
      expect(findOneStub.calledOnce).toBe(true);
      const callArgs = findOneStub.firstCall.args[0] as any;
      expect(Object.keys(callArgs.where).sort()).toEqual(['calendar_id', 'id', 'status']);
    });

    it('should throw ReportNotFoundError without querying when calendarId is missing', async () => {
      const findOneStub = sandbox.stub(ReportEntity, 'findOne');

      // A null calendarId would otherwise become `calendar_id IS NULL`, which
      // matches admin-initiated reports against remote events.
      await expect(service.getReportForCalendar('report-id-1', null as any))
        .rejects.toThrow(ReportNotFoundError);

      expect(findOneStub.called).toBe(false);
    });

    it('should throw ReportNotFoundError without querying when calendarId is an operator object', async () => {
      const findOneStub = sandbox.stub(ReportEntity, 'findOne');

      // Express's extended query parser turns `?calendarId[ne]=x` into an
      // object, which Sequelize would read as an operator expression rather
      // than a value - widening the scope instead of narrowing it.
      await expect(service.getReportForCalendar('report-id-1', { ne: null } as unknown as string))
        .rejects.toThrow(ReportNotFoundError);

      expect(findOneStub.called).toBe(false);
    });

    it('should throw ReportNotFoundError without querying when reportId is missing', async () => {
      const findOneStub = sandbox.stub(ReportEntity, 'findOne');

      await expect(service.getReportForCalendar(null as any, 'calendar-1'))
        .rejects.toThrow(ReportNotFoundError);
      await expect(service.getReportForCalendar('', 'calendar-1'))
        .rejects.toThrow(ReportNotFoundError);

      expect(findOneStub.called).toBe(false);
    });
  });

  describe('getReportsForCalendar', () => {

    it('should return paginated reports for a calendar', async () => {
      const report1 = new Report('r-1');
      report1.calendarId = 'calendar-1';
      const report2 = new Report('r-2');
      report2.calendarId = 'calendar-1';

      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({
        rows: [
          { toModel: () => report1 } as any,
          { toModel: () => report2 } as any,
        ],
        count: 2,
      });

      const result = await service.getReportsForCalendar('calendar-1');

      expect(result.reports).toHaveLength(2);
      expect(result.pagination.currentPage).toBe(1);
      expect(result.pagination.totalCount).toBe(2);
      expect(result.pagination.totalPages).toBe(1);
    });

    it('should apply status filter when provided', async () => {
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 0 });

      await service.getReportsForCalendar('calendar-1', { status: ReportStatus.SUBMITTED });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.where.status).toBe(ReportStatus.SUBMITTED);
    });

    it('should apply category filter when provided', async () => {
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 0 });

      await service.getReportsForCalendar('calendar-1', { category: ReportCategory.SPAM });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.where.category).toBe(ReportCategory.SPAM);
    });

    it('should apply source filter for federation reports', async () => {
      // 'federation' is written by receiveRemoteReport, so the owner queue
      // must accept it as a source filter rather than rejecting it.
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 0 });

      await service.getReportsForCalendar('calendar-1', { source: 'federation' });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.where.reporter_type).toBe('federation');
    });

    it('should reject an invalid source value', async () => {
      sandbox.stub(ReportEntity, 'findAndCountAll').resolves({ rows: [], count: 0 });

      await expect(
        service.getReportsForCalendar('calendar-1', { source: 'invalid_source' as any }),
      ).rejects.toThrow(ReportValidationError);
    });

    it('should paginate with custom page and limit', async () => {
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 50 });

      const result = await service.getReportsForCalendar('calendar-1', { page: 3, limit: 10 });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.offset).toBe(20); // (3 - 1) * 10
      expect(callArgs.limit).toBe(10);
      expect(result.pagination.currentPage).toBe(3);
      expect(result.pagination.totalPages).toBe(5);
      expect(result.pagination.totalCount).toBe(50);
      expect(result.pagination.limit).toBe(10);
    });
  });

  describe('getAdminReports', () => {

    it('should accept source=federation and AND it with the escalated-or-admin base condition', async () => {
      // The admin queue keeps its escalated-OR-admin-initiated base
      // condition (DEC-015 owner-first routing); source=federation is a
      // filter within that set, so only escalated federation reports match.
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 0 });

      await service.getAdminReports({ source: 'federation' });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      const andConditions = callArgs.where[Op.and];
      expect(andConditions).toBeDefined();
      expect(andConditions[0][Op.or]).toEqual([
        { status: ReportStatus.ESCALATED },
        { reporter_type: 'administrator' },
      ]);
      expect(andConditions).toContainEqual({ reporter_type: 'federation' });
    });

    it('should reject an invalid source value', async () => {
      sandbox.stub(ReportEntity, 'findAndCountAll').resolves({ rows: [], count: 0 });

      await expect(
        service.getAdminReports({ source: 'invalid_source' as any }),
      ).rejects.toThrow(ReportValidationError);
    });
  });

  describe('getReportsForEvent', () => {

    it('should return all reports for an event', async () => {
      const report1 = new Report('r-1');
      report1.eventId = 'event-1';
      const report2 = new Report('r-2');
      report2.eventId = 'event-1';

      const findAllStub = sandbox.stub(ReportEntity, 'findAll');
      findAllStub.resolves([
        { toModel: () => report1 } as any,
        { toModel: () => report2 } as any,
      ]);

      const result = await service.getReportsForEvent('event-1');

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('r-1');
      expect(result[1].id).toBe('r-2');
      expect(findAllStub.calledOnce).toBe(true);
      const callArgs = findAllStub.firstCall.args[0];
      expect(callArgs.where.event_id).toBe('event-1');
    });

    it('should return empty array when no reports exist', async () => {
      sandbox.stub(ReportEntity, 'findAll').resolves([]);

      const result = await service.getReportsForEvent('event-no-reports');

      expect(result).toHaveLength(0);
    });
  });

  describe('getOpenReportCountsForCalendars', () => {

    it('should return empty map and skip the query when input is empty', async () => {
      const findAllStub = sandbox.stub(ReportEntity, 'findAll');

      const result = await service.getOpenReportCountsForCalendars([]);

      expect(result.size).toBe(0);
      expect(findAllStub.called).toBe(false);
    });

    it('should return counts keyed by calendar_id for mixed totals', async () => {
      const findAllStub = sandbox.stub(ReportEntity, 'findAll');
      findAllStub.resolves([
        { calendar_id: 'cal-a', count: 3 },
        { calendar_id: 'cal-b', count: 1 },
      ] as any);

      const result = await service.getOpenReportCountsForCalendars(['cal-a', 'cal-b', 'cal-c']);

      expect(result.get('cal-a')).toBe(3);
      expect(result.get('cal-b')).toBe(1);
      expect(result.has('cal-c')).toBe(false); // zero-count calendars omitted; caller defaults to 0
      expect(result.size).toBe(2);
    });

    it('should parse count strings from raw query results', async () => {
      // Postgres returns COUNT() as a string in raw queries; ensure we coerce to number.
      sandbox.stub(ReportEntity, 'findAll').resolves([
        { calendar_id: 'cal-a', count: '7' },
      ] as any);

      const result = await service.getOpenReportCountsForCalendars(['cal-a']);

      expect(result.get('cal-a')).toBe(7);
      expect(typeof result.get('cal-a')).toBe('number');
    });

    it('should scope the query to the provided calendar IDs and open statuses only', async () => {
      const findAllStub = sandbox.stub(ReportEntity, 'findAll');
      findAllStub.resolves([]);

      await service.getOpenReportCountsForCalendars(['cal-a', 'cal-b']);

      expect(findAllStub.calledOnce).toBe(true);
      const callArgs = findAllStub.firstCall.args[0] as any;
      expect(callArgs.where.calendar_id[Op.in]).toEqual(['cal-a', 'cal-b']);
      expect(callArgs.where.status[Op.in]).toEqual([
        ReportStatus.SUBMITTED,
        ReportStatus.ESCALATED,
      ]);
      expect(callArgs.group).toEqual(['calendar_id']);
      expect(callArgs.raw).toBe(true);
    });

    it('should return empty map when no calendars have open reports', async () => {
      sandbox.stub(ReportEntity, 'findAll').resolves([]);

      const result = await service.getOpenReportCountsForCalendars(['cal-a', 'cal-b']);

      expect(result.size).toBe(0);
    });
  });

  describe('calendarIdsWithOpenReports', () => {

    it('should return distinct calendar IDs with at least one open report', async () => {
      sandbox.stub(ReportEntity, 'findAll').resolves([
        { calendar_id: 'cal-a' },
        { calendar_id: 'cal-b' },
      ] as any);

      const result = await service.calendarIdsWithOpenReports();

      expect(result).toEqual(['cal-a', 'cal-b']);
    });

    it('should return empty array when no calendars have open reports', async () => {
      sandbox.stub(ReportEntity, 'findAll').resolves([]);

      const result = await service.calendarIdsWithOpenReports();

      expect(result).toEqual([]);
    });

    it('should filter to open statuses only and exclude null calendar_id', async () => {
      const findAllStub = sandbox.stub(ReportEntity, 'findAll');
      findAllStub.resolves([]);

      await service.calendarIdsWithOpenReports();

      expect(findAllStub.calledOnce).toBe(true);
      const callArgs = findAllStub.firstCall.args[0] as any;
      expect(callArgs.where.status[Op.in]).toEqual([
        ReportStatus.SUBMITTED,
        ReportStatus.ESCALATED,
      ]);
      expect(callArgs.where.calendar_id[Op.not]).toBe(null);
      expect(callArgs.raw).toBe(true);
    });
  });

  describe('getEscalatedReports', () => {

    it('should return only escalated reports', async () => {
      const report = new Report('r-1');
      report.status = ReportStatus.ESCALATED;

      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({
        rows: [{ toModel: () => report } as any],
        count: 1,
      });

      const result = await service.getEscalatedReports();

      expect(result.reports).toHaveLength(1);
      expect(result.reports[0].status).toBe(ReportStatus.ESCALATED);
      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.where.status).toBe(ReportStatus.ESCALATED);
    });

    it('should apply category filter to escalated reports', async () => {
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 0 });

      await service.getEscalatedReports({ category: ReportCategory.HARASSMENT });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.where.status).toBe(ReportStatus.ESCALATED);
      expect(callArgs.where.category).toBe(ReportCategory.HARASSMENT);
    });

    it('should support pagination for escalated reports', async () => {
      const findAndCountAllStub = sandbox.stub(ReportEntity, 'findAndCountAll');
      findAndCountAllStub.resolves({ rows: [], count: 30 });

      const result = await service.getEscalatedReports({ page: 2, limit: 10 });

      const callArgs = findAndCountAllStub.firstCall.args[0];
      expect(callArgs.offset).toBe(10);
      expect(callArgs.limit).toBe(10);
      expect(result.pagination.currentPage).toBe(2);
      expect(result.pagination.totalPages).toBe(3);
    });
  });

  describe('verifyReport', () => {

    it('should verify a report with a valid token using an atomic update', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.SUBMITTED;

      // Stub ReportEntity.update (static) to simulate 1 row affected
      const updateStub = sandbox.stub(ReportEntity, 'update').resolves([1]);

      // Stub ReportEntity.findOne to return the updated entity
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: report.id } as any);
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        toModel: () => report,
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.verifyReport('valid-token');

      expect(result).toBeDefined();
      expect(result.status).toBe(ReportStatus.SUBMITTED);

      // Verify the atomic update was called with correct parameters
      expect(updateStub.calledOnce).toBe(true);
      const [updateValues, updateOptions] = updateStub.firstCall.args;
      expect(updateValues.status).toBe(ReportStatus.SUBMITTED);
      expect(updateValues.verification_token).toBeNull();
      expect(updateValues.verification_expiration).toBeNull();
      expect(updateOptions.where.verification_token).toBe('valid-token');
      expect(updateOptions.where.status).toBe(ReportStatus.PENDING_VERIFICATION);
      expect(updateOptions.where.verification_expiration).toBeDefined();

      // Legacy email-pipeline event must still fire alongside the new bus event.
      expect(emitSpy.calledWith('reportVerified')).toBe(true);
    });

    it('should throw InvalidVerificationTokenError when no rows are affected (invalid token)', async () => {
      // Atomic update returns 0 affected rows - token not found or already used
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: 'report-id-1' } as any);
      sandbox.stub(ReportEntity, 'update').resolves([0]);

      await expect(service.verifyReport('invalid-token'))
        .rejects.toThrow(InvalidVerificationTokenError);
    });

    it('should throw InvalidVerificationTokenError when token is expired (0 rows affected)', async () => {
      // An expired token will not match the WHERE clause (verification_expiration > NOW()),
      // so the atomic update returns 0 affected rows
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: 'report-id-1' } as any);
      sandbox.stub(ReportEntity, 'update').resolves([0]);

      await expect(service.verifyReport('expired-token'))
        .rejects.toThrow(InvalidVerificationTokenError);
    });

    it('should throw InvalidVerificationTokenError when token was already consumed by another request', async () => {
      // Race condition scenario: another request already consumed the token,
      // so the atomic update returns 0 affected rows
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: 'report-id-1' } as any);
      sandbox.stub(ReportEntity, 'update').resolves([0]);

      await expect(service.verifyReport('already-consumed-token'))
        .rejects.toThrow(InvalidVerificationTokenError);
    });

    it('should throw InvalidVerificationTokenError when no report carries the token', async () => {
      sandbox.stub(ReportEntity, 'findOne').resolves(null);
      const updateStub = sandbox.stub(ReportEntity, 'update').resolves([1]);

      await expect(service.verifyReport('unknown-token'))
        .rejects.toThrow(InvalidVerificationTokenError);
      expect(updateStub.called).toBe(false);
    });

    it('should scope the update to the located report and emit that report, not another submitted one', async () => {
      const verified = new Report('report-verified');
      verified.eventId = 'event-verified';
      verified.calendarId = 'calendar-verified';
      verified.status = ReportStatus.SUBMITTED;
      const other = new Report('report-other');
      other.calendarId = 'calendar-other';
      other.status = ReportStatus.SUBMITTED;

      // A different SUBMITTED report, updated more recently, is what a
      // "latest submitted with null token" query would have returned.
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: 'report-verified' } as any);
      sandbox.stub(ReportEntity, 'findByPk').callsFake((async (id: string) => ({
        toModel: () => (id === 'report-verified' ? verified : other),
      })) as any);
      const updateStub = sandbox.stub(ReportEntity, 'update').resolves([1]);
      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.verifyReport('valid-token');

      expect(result.id).toBe('report-verified');
      expect(updateStub.firstCall.args[1].where.id).toBe('report-verified');
      expect(emitSpy.calledWith('reportVerified', sinon.match({ report: verified }))).toBe(true);
      expect(emitSpy.calledWith(
        'moderation:report:flagged',
        sinon.match({ reportId: 'report-verified', calendarId: 'calendar-verified' }),
      )).toBe(true);
    });

    it('should let only one of two concurrent verifications of the same token succeed', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.SUBMITTED;
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: 'report-id-1' } as any);
      sandbox.stub(ReportEntity, 'findByPk').resolves({ toModel: () => report } as any);
      sandbox.stub(ReportEntity, 'update').onFirstCall().resolves([1]).onSecondCall().resolves([0]);

      const results = await Promise.allSettled([
        service.verifyReport('valid-token'),
        service.verifyReport('valid-token'),
      ]);

      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(InvalidVerificationTokenError);
    });

    it('should include expiration check in the atomic update WHERE clause', async () => {
      const updateStub = sandbox.stub(ReportEntity, 'update').resolves([1]);

      const report = new Report('report-id-1');
      report.status = ReportStatus.SUBMITTED;
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: report.id } as any);
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        toModel: () => report,
      } as any);

      await service.verifyReport('some-token');

      const updateOptions = updateStub.firstCall.args[1];
      // The WHERE clause should include verification_expiration with Op.gt
      expect(updateOptions.where.verification_expiration).toBeDefined();
    });
  });

  describe('resolveReport', () => {

    it('should resolve a submitted report', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.RESOLVED;

      const mockEntity = {
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      };

      sandbox.stub(ReportEntity, 'findByPk').resolves(mockEntity as any);

      const mockEscalationEntity = {
        save: sandbox.stub().resolves({}),
      };
      sandbox.stub(ReportEscalationEntity, 'fromModel').returns(mockEscalationEntity as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.resolveReport('report-id-1', 'reviewer-1', 'Looks fine');

      expect(result).toBeDefined();
      expect(mockEntity.update.calledOnce).toBe(true);
      const updateArgs = mockEntity.update.firstCall.args[0];
      expect(updateArgs.status).toBe(ReportStatus.RESOLVED);
      expect(updateArgs.reviewer_id).toBe('reviewer-1');
      expect(updateArgs.reviewer_notes).toBe('Looks fine');
      expect(updateArgs.reviewer_timestamp).toBeInstanceOf(Date);
      expect(mockEscalationEntity.save.calledOnce).toBe(true);
      expect(emitSpy.calledWith('reportResolved')).toBe(true);
    });

    it('should create an escalation record with correct data', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.RESOLVED;

      const mockEntity = {
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      };

      sandbox.stub(ReportEntity, 'findByPk').resolves(mockEntity as any);

      let capturedEscalationData: any = null;
      sandbox.stub(ReportEscalationEntity, 'fromModel').callsFake((data: any) => {
        capturedEscalationData = data;
        return { save: sandbox.stub().resolves({}) } as any;
      });

      await service.resolveReport('report-id-1', 'reviewer-1', 'Resolved');

      expect(capturedEscalationData).not.toBeNull();
      expect(capturedEscalationData.reportId).toBe('report-id-1');
      expect(capturedEscalationData.fromStatus).toBe(ReportStatus.SUBMITTED);
      expect(capturedEscalationData.toStatus).toBe(ReportStatus.RESOLVED);
      expect(capturedEscalationData.reviewerId).toBe('reviewer-1');
      expect(capturedEscalationData.reviewerRole).toBe('owner');
      expect(capturedEscalationData.decision).toBe('resolved');
      expect(capturedEscalationData.notes).toBe('Resolved');
    });

    it('should throw ReportNotFoundError if report does not exist', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves(null);

      await expect(service.resolveReport('nonexistent', 'reviewer-1', 'notes'))
        .rejects.toThrow(ReportNotFoundError);
    });

    it('should throw ReportAlreadyResolvedError if report is already resolved', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.RESOLVED,
      } as any);

      await expect(service.resolveReport('report-1', 'reviewer-1', 'notes'))
        .rejects.toThrow(ReportAlreadyResolvedError);
    });

    it('should throw ReportAlreadyResolvedError if report is already dismissed', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.DISMISSED,
      } as any);

      await expect(service.resolveReport('report-1', 'reviewer-1', 'notes'))
        .rejects.toThrow(ReportAlreadyResolvedError);
    });
  });

  describe('dismissReport', () => {

    it('should auto-escalate a dismissed report to escalated status', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.ESCALATED;

      const mockEntity = {
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      };

      sandbox.stub(ReportEntity, 'findByPk').resolves(mockEntity as any);

      const mockEscalationEntity = {
        save: sandbox.stub().resolves({}),
      };
      sandbox.stub(ReportEscalationEntity, 'fromModel').returns(mockEscalationEntity as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.dismissReport('report-id-1', 'owner-1', 'Not an issue');

      expect(result).toBeDefined();
      expect(mockEntity.update.calledOnce).toBe(true);
      const updateArgs = mockEntity.update.firstCall.args[0];
      expect(updateArgs.status).toBe(ReportStatus.ESCALATED);
      expect(updateArgs.escalation_type).toBe('automatic');
      expect(updateArgs.reviewer_id).toBe('owner-1');
      expect(updateArgs.reviewer_notes).toBe('Not an issue');
      expect(emitSpy.calledWith('reportEscalated')).toBe(true);
    });

    it('should create escalation record with automatic escalation type', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.ESCALATED;

      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      } as any);

      let capturedEscalationData: any = null;
      sandbox.stub(ReportEscalationEntity, 'fromModel').callsFake((data: any) => {
        capturedEscalationData = data;
        return { save: sandbox.stub().resolves({}) } as any;
      });

      await service.dismissReport('report-id-1', 'owner-1', 'Dismissed');

      expect(capturedEscalationData).not.toBeNull();
      expect(capturedEscalationData.fromStatus).toBe(ReportStatus.SUBMITTED);
      expect(capturedEscalationData.toStatus).toBe(ReportStatus.ESCALATED);
      expect(capturedEscalationData.decision).toBe('dismissed');
      expect(capturedEscalationData.reviewerRole).toBe('owner');
    });

    it('should throw ReportNotFoundError if report does not exist', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves(null);

      await expect(service.dismissReport('nonexistent', 'owner-1', 'notes'))
        .rejects.toThrow(ReportNotFoundError);
    });

    it('should throw ReportAlreadyResolvedError if report is already resolved', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.RESOLVED,
      } as any);

      await expect(service.dismissReport('report-1', 'owner-1', 'notes'))
        .rejects.toThrow(ReportAlreadyResolvedError);
    });

    it('should throw ReportAlreadyResolvedError if report is already dismissed', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.DISMISSED,
      } as any);

      await expect(service.dismissReport('report-1', 'owner-1', 'notes'))
        .rejects.toThrow(ReportAlreadyResolvedError);
    });
  });

  describe('escalateReport', () => {

    it('should manually escalate a report', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.ESCALATED;

      const mockEntity = {
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      };

      sandbox.stub(ReportEntity, 'findByPk').resolves(mockEntity as any);

      const mockEscalationEntity = {
        save: sandbox.stub().resolves({}),
      };
      sandbox.stub(ReportEscalationEntity, 'fromModel').returns(mockEscalationEntity as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      const result = await service.escalateReport('report-id-1', 'Needs admin review');

      expect(result).toBeDefined();
      expect(mockEntity.update.calledOnce).toBe(true);
      const updateArgs = mockEntity.update.firstCall.args[0];
      expect(updateArgs.status).toBe(ReportStatus.ESCALATED);
      expect(updateArgs.escalation_type).toBe('manual');
      expect(mockEscalationEntity.save.calledOnce).toBe(true);
      expect(emitSpy.calledWith('reportEscalated')).toBe(true);
    });

    it('should create escalation record with manual escalation type and system role', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.ESCALATED;

      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      } as any);

      let capturedEscalationData: any = null;
      sandbox.stub(ReportEscalationEntity, 'fromModel').callsFake((data: any) => {
        capturedEscalationData = data;
        return { save: sandbox.stub().resolves({}) } as any;
      });

      await service.escalateReport('report-id-1', 'Complex case');

      expect(capturedEscalationData).not.toBeNull();
      expect(capturedEscalationData.fromStatus).toBe(ReportStatus.SUBMITTED);
      expect(capturedEscalationData.toStatus).toBe(ReportStatus.ESCALATED);
      expect(capturedEscalationData.decision).toBe('escalated');
      expect(capturedEscalationData.reviewerRole).toBe('system');
      expect(capturedEscalationData.notes).toBe('Complex case');
    });

    it('should throw ReportNotFoundError if report does not exist', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves(null);

      await expect(service.escalateReport('nonexistent', 'reason'))
        .rejects.toThrow(ReportNotFoundError);
    });

    it('should throw ReportAlreadyResolvedError if report is already resolved', async () => {
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.RESOLVED,
      } as any);

      await expect(service.escalateReport('report-1', 'reason'))
        .rejects.toThrow(ReportAlreadyResolvedError);
    });
  });

  describe('hasReporterAlreadyReported', () => {

    it('should return true if a matching EventReporter record exists', async () => {
      sandbox.stub(EventReporterEntity, 'findOne').resolves({
        id: 'er-1',
        event_id: 'event-1',
        reporter_identifier: 'some-hash',
      } as any);

      const result = await service.hasReporterAlreadyReported('event-1', 'some-hash');

      expect(result).toBe(true);
    });

    it('should return false if no matching EventReporter record exists', async () => {
      sandbox.stub(EventReporterEntity, 'findOne').resolves(null);

      const result = await service.hasReporterAlreadyReported('event-1', 'new-hash');

      expect(result).toBe(false);
    });

    it('should query with correct event_id and reporter_identifier', async () => {
      const findOneStub = sandbox.stub(EventReporterEntity, 'findOne').resolves(null);

      await service.hasReporterAlreadyReported('event-42', 'reporter-abc');

      expect(findOneStub.calledOnce).toBe(true);
      const callArgs = findOneStub.firstCall.args[0];
      expect(callArgs.where.event_id).toBe('event-42');
      expect(callArgs.where.reporter_identifier).toBe('reporter-abc');
    });
  });

  describe('event emission', () => {

    it('should not throw if eventBus is not provided', async () => {
      const serviceNoEventBus = new ModerationService();

      sandbox.stub(serviceNoEventBus, 'hasReporterAlreadyReported').resolves(false);

      const report = new Report('report-id-1');
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      await expect(serviceNoEventBus.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.OTHER,
        description: 'Test',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      })).resolves.toBeDefined();
    });

    it('should emit reportCreated event with report payload', async () => {
      sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

      const report = new Report('report-id-1');
      report.eventId = 'event-1';
      sandbox.stub(ReportEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({ toModel: () => report }),
      } as any);
      sandbox.stub(EventReporterEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.createReport({
        eventId: 'event-1',
        calendarId: 'calendar-1',
        category: ReportCategory.OTHER,
        description: 'Test',
        reporterAccountId: 'account-1',
        reporterType: 'authenticated',
      });

      expect(emitSpy.calledWith('reportCreated', sinon.match({ report }))).toBe(true);
    });

    it('should emit reportResolved event with report and reviewerId', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.RESOLVED;

      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      } as any);
      sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.resolveReport('report-id-1', 'reviewer-1', 'Done');

      expect(emitSpy.calledWith('reportResolved', sinon.match({
        report,
        reviewerId: 'reviewer-1',
      }))).toBe(true);
    });

    it('should emit reportEscalated event on dismiss (auto-escalation)', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.ESCALATED;

      sandbox.stub(ReportEntity, 'findByPk').resolves({
        status: ReportStatus.SUBMITTED,
        update: sandbox.stub().resolves(),
        toModel: () => report,
      } as any);
      sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
        save: sandbox.stub().resolves({}),
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.dismissReport('report-id-1', 'owner-1', 'Not a real issue');

      expect(emitSpy.calledWith('reportEscalated', sinon.match({
        report,
        reason: 'Not a real issue',
      }))).toBe(true);
    });

    it('should emit reportVerified event on successful verification', async () => {
      const report = new Report('report-id-1');
      report.status = ReportStatus.SUBMITTED;

      // Stub atomic update to succeed
      sandbox.stub(ReportEntity, 'update').resolves([1]);

      // Stub findOne to return the updated entity
      sandbox.stub(ReportEntity, 'findOne').resolves({ id: report.id } as any);
      sandbox.stub(ReportEntity, 'findByPk').resolves({
        toModel: () => report,
      } as any);

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.verifyReport('valid-token');

      expect(emitSpy.calledWith('reportVerified', sinon.match({ report }))).toBe(true);
    });

    describe('moderation bus events', () => {

      /**
       * Retrieves the payload of the first emit() call for a given event name.
       * Returns null if no such call was made.
       */
      function getEmittedPayload(emitSpy: sinon.SinonSpy, eventName: string): any {
        const call = emitSpy.getCalls().find(c => c.args[0] === eventName);
        return call ? call.args[1] : null;
      }

      /**
       * Asserts that a payload object does NOT contain any reporter PII
       * fields. Reporter identity must never cross the moderation domain
       * boundary via the new colon-delimited bus events.
       */
      function expectNoReporterPii(payload: any): void {
        expect(payload).not.toHaveProperty('reporterEmailHash');
        expect(payload).not.toHaveProperty('reporterAccountId');
        expect(payload).not.toHaveProperty('reporterIpHash');
        expect(payload).not.toHaveProperty('reporterIpSubnet');
        expect(payload).not.toHaveProperty('reporterIpRegion');
        expect(payload).not.toHaveProperty('verificationToken');
        // Also guard against the full Report ever leaking
        expect(payload).not.toHaveProperty('report');
      }

      it('should emit moderation:report:flagged after authenticated createReport', async () => {
        sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);

        const report = new Report('report-bus-1');
        report.eventId = 'event-bus-1';
        report.calendarId = 'calendar-bus-1';
        report.status = ReportStatus.SUBMITTED;

        sandbox.stub(ReportEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({ toModel: () => report }),
        } as any);
        sandbox.stub(EventReporterEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.createReport({
          eventId: 'event-bus-1',
          calendarId: 'calendar-bus-1',
          category: ReportCategory.OTHER,
          description: 'Test',
          reporterAccountId: 'account-1',
          reporterType: 'authenticated',
        });

        // Both the old email-pipeline event and the new bus event fire.
        expect(emitSpy.calledWith('reportCreated')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:flagged',
          sinon.match({
            reportId: 'report-bus-1',
            eventId: 'event-bus-1',
            calendarId: 'calendar-bus-1',
            origin: 'local',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:flagged');
        expectNoReporterPii(payload);
      });

      it('should NOT emit moderation:report:flagged for anonymous pending-verification report', async () => {
        sandbox.stub(service, 'hasReporterAlreadyReported').resolves(false);
        sandbox.stub(service, 'isEmailBlocked').resolves(false);
        sandbox.stub(service, 'hasExceededEmailRateLimit').resolves(false);

        const pendingReport = new Report('report-pending-1');
        pendingReport.eventId = 'event-pending-1';
        pendingReport.calendarId = 'calendar-pending-1';
        pendingReport.status = ReportStatus.PENDING_VERIFICATION;

        sandbox.stub(ReportEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({ toModel: () => pendingReport }),
        } as any);
        sandbox.stub(EventReporterEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.createReport({
          eventId: 'event-pending-1',
          calendarId: 'calendar-pending-1',
          category: ReportCategory.SPAM,
          description: 'Spam',
          reporterEmail: 'anon@example.com',
          reporterType: 'anonymous',
        });

        expect(emitSpy.calledWith('moderation:report:flagged')).toBe(false);
      });

      it('should emit moderation:report:flagged when anonymous report is verified', async () => {
        const report = new Report('report-verified-1');
        report.eventId = 'event-verified-1';
        report.calendarId = 'calendar-verified-1';
        report.status = ReportStatus.SUBMITTED;

        sandbox.stub(ReportEntity, 'update').resolves([1]);
        sandbox.stub(ReportEntity, 'findOne').resolves({ id: report.id } as any);
        sandbox.stub(ReportEntity, 'findByPk').resolves({
          toModel: () => report,
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.verifyReport('valid-token');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportVerified')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:flagged',
          sinon.match({
            reportId: 'report-verified-1',
            eventId: 'event-verified-1',
            calendarId: 'calendar-verified-1',
            origin: 'local',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:flagged');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:flagged with origin federated after receiveRemoteReport', async () => {
        const event = {
          calendarId: 'calendar-fed-1',
        };
        const mockCalendarInterface = {
          getEventById: sandbox.stub().resolves(event),
        } as any;
        const fedEventBus = new EventEmitter();
        const fedService = new ModerationService(
          fedEventBus,
          mockCalendarInterface,
        );

        const fedReport = new Report('report-fed-1');
        fedReport.eventId = 'event-fed-1';
        fedReport.calendarId = 'calendar-fed-1';
        fedReport.status = ReportStatus.SUBMITTED;

        sandbox.stub(ReportEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({ toModel: () => fedReport }),
        } as any);
        // Under the per-(event, instance) cap enforced by receiveRemoteReport;
        // count answers pattern detection after the save.
        sandbox.stub(ReportEntity, 'findAll').resolves([]);
        sandbox.stub(ReportEntity, 'count').resolves(0);

        const emitSpy = sandbox.spy(fedEventBus, 'emit');

        await fedService.receiveRemoteReport({
          eventId: 'event-fed-1',
          category: ReportCategory.OTHER,
          description: 'Federated',
          forwardedFromInstance: 'remote.example',
          forwardedReportId: 'remote-1',
          actorUri: 'https://remote.example/calendars/reporter',
        });

        // Legacy intra-domain event must continue to fire alongside the new bus event.
        // The federated path forwards `actorUri` onto the bus payload so the
        // notifications domain can derive the reporting instance's display URL
        // (https://<host>).
        expect(emitSpy.calledWith('reportReceived')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:flagged',
          sinon.match({
            reportId: 'report-fed-1',
            eventId: 'event-fed-1',
            calendarId: 'calendar-fed-1',
            origin: 'federated',
            actorUri: 'https://remote.example/calendars/reporter',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:flagged');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:escalated on owner-dismiss auto-escalation', async () => {
        const report = new Report('report-esc-1');
        report.eventId = 'event-esc-1';
        report.calendarId = 'calendar-esc-1';
        report.status = ReportStatus.ESCALATED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.SUBMITTED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.dismissReport('report-esc-1', 'owner-1', 'Owner reason');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportEscalated')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:escalated',
          sinon.match({
            reportId: 'report-esc-1',
            eventId: 'event-esc-1',
            calendarId: 'calendar-esc-1',
            reason: 'Owner reason',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:escalated');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:escalated on manual escalateReport', async () => {
        const report = new Report('report-esc-2');
        report.eventId = 'event-esc-2';
        report.calendarId = 'calendar-esc-2';
        report.status = ReportStatus.ESCALATED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.SUBMITTED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.escalateReport('report-esc-2', 'Manual reason');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportEscalated')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:escalated',
          sinon.match({
            reportId: 'report-esc-2',
            eventId: 'event-esc-2',
            calendarId: 'calendar-esc-2',
            reason: 'Manual reason',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:escalated');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:escalated on threshold-based checkAutoEscalation', async () => {
        const mockConfigInterface = {
          getSetting: sandbox.stub().resolves('2'),
        } as any;
        const thresholdEventBus = new EventEmitter();
        const thresholdService = new ModerationService(
          thresholdEventBus,
          undefined,
          mockConfigInterface,
        );

        const report = new Report('report-thresh-1');
        report.eventId = 'event-thresh-1';
        report.calendarId = 'calendar-thresh-1';
        report.status = ReportStatus.ESCALATED;

        const mockEntity = {
          id: 'report-thresh-1',
          status: ReportStatus.SUBMITTED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        };

        sandbox.stub(ReportEntity, 'count').resolves(3);
        sandbox.stub(ReportEntity, 'findAll').resolves([mockEntity] as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(thresholdEventBus, 'emit');

        const escalatedCount = await thresholdService.checkAutoEscalation('event-thresh-1');

        expect(escalatedCount).toBe(1);
        // Legacy event still fires for the email pipeline (carries the full Report).
        expect(emitSpy.calledWith('reportEscalated')).toBe(true);
        // New bus event also fires with the trimmed payload.
        expect(emitSpy.calledWith(
          'moderation:report:escalated',
          sinon.match({
            reportId: 'report-thresh-1',
            eventId: 'event-thresh-1',
            calendarId: 'calendar-thresh-1',
            reason: 'Auto-escalated: event exceeded report threshold of 2',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:escalated');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:resolved on resolveReport', async () => {
        const report = new Report('report-res-1');
        report.eventId = 'event-res-1';
        report.calendarId = 'calendar-res-1';
        report.status = ReportStatus.RESOLVED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.SUBMITTED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.resolveReport('report-res-1', 'reviewer-1', 'Done');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportResolved')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:resolved',
          sinon.match({
            reportId: 'report-res-1',
            eventId: 'event-res-1',
            calendarId: 'calendar-res-1',
            reviewerId: 'reviewer-1',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:resolved');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:resolved on adminResolveReport', async () => {
        const report = new Report('report-res-2');
        report.eventId = 'event-res-2';
        report.calendarId = 'calendar-res-2';
        report.status = ReportStatus.RESOLVED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.ESCALATED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.adminResolveReport('report-res-2', 'admin-1', 'Resolved');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportResolved')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:resolved',
          sinon.match({
            reportId: 'report-res-2',
            eventId: 'event-res-2',
            calendarId: 'calendar-res-2',
            reviewerId: 'admin-1',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:resolved');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:resolved on adminDismissReport', async () => {
        // DISMISSED is semantically equivalent to RESOLVED for inbox-cleanup
        // purposes — the notifications handler treats both as terminal and
        // closes prior Flag/ReportEscalated recipient rows.
        const report = new Report('report-res-3');
        report.eventId = 'event-res-3';
        report.calendarId = 'calendar-res-3';
        report.status = ReportStatus.DISMISSED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.ESCALATED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.adminDismissReport('report-res-3', 'admin-1', 'Not actionable');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportDismissed')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:resolved',
          sinon.match({
            reportId: 'report-res-3',
            eventId: 'event-res-3',
            calendarId: 'calendar-res-3',
            reviewerId: 'admin-1',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:resolved');
        expectNoReporterPii(payload);
      });

      it('should emit moderation:report:resolved on adminOverrideReport', async () => {
        const report = new Report('report-res-4');
        report.eventId = 'event-res-4';
        report.calendarId = 'calendar-res-4';
        report.status = ReportStatus.RESOLVED;

        sandbox.stub(ReportEntity, 'findByPk').resolves({
          status: ReportStatus.SUBMITTED,
          update: sandbox.stub().resolves(),
          toModel: () => report,
        } as any);
        sandbox.stub(ReportEscalationEntity, 'fromModel').returns({
          save: sandbox.stub().resolves({}),
        } as any);

        const emitSpy = sandbox.spy(eventBus, 'emit');

        await service.adminOverrideReport('report-res-4', 'admin-1', 'Reversed owner decision');

        // Legacy email-pipeline event must continue to fire alongside the new bus event.
        expect(emitSpy.calledWith('reportOverridden')).toBe(true);
        expect(emitSpy.calledWith(
          'moderation:report:resolved',
          sinon.match({
            reportId: 'report-res-4',
            eventId: 'event-res-4',
            calendarId: 'calendar-res-4',
            reviewerId: 'admin-1',
          }),
        )).toBe(true);

        const payload = getEmittedPayload(emitSpy, 'moderation:report:resolved');
        expectNoReporterPii(payload);
      });
    });

    describe('forwardReport', () => {
      let service: ModerationService;
      let sandbox: sinon.SinonSandbox;
      let mockEventBus: EventEmitter;
      let mockCalendarInterface: CalendarInterface;
      let mockConfigInterface: ConfigurationInterface;
      let mockActivityPubInterface: ActivityPubInterface;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockEventBus = new EventEmitter();
        mockCalendarInterface = new CalendarInterface(mockEventBus);
        mockConfigInterface = new ConfigurationInterface(mockEventBus);
        mockActivityPubInterface = {} as ActivityPubInterface;

        service = new ModerationService(
          mockEventBus,
          mockCalendarInterface,
          mockConfigInterface,
          mockActivityPubInterface,
        );
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('should throw error if ActivityPubInterface is not provided', async () => {
        const serviceWithoutAP = new ModerationService(mockEventBus, mockCalendarInterface, mockConfigInterface);
        await expect(serviceWithoutAP.forwardReport('report-id', 'remote-actor')).rejects.toThrow(
          'ActivityPubInterface is required for forwardReport',
        );
      });

      it('should throw error if targetActorUri uses non-HTTPS scheme', async () => {
        await expect(service.forwardReport('report-id', 'http://remote.instance/calendars/test')).rejects.toThrow(
          'Invalid targetActorUri scheme',
        );
      });

      it('should throw ReportNotFoundError if report does not exist', async () => {
        sandbox.stub(service, 'getReportById').resolves(null);

        await expect(service.forwardReport('nonexistent-report', 'https://remote.instance/calendars/test')).rejects.toThrow(
          ReportNotFoundError,
        );
      });

      it('should throw EventNotFoundError if event does not exist', async () => {
        const mockReport = Report.fromObject({
          id: 'report-id',
          eventId: 'event-id',
          calendarId: 'calendar-id',
          category: ReportCategory.SPAM,
          description: 'Test report',
          reporterType: 'authenticated',
          status: ReportStatus.SUBMITTED,
        });

        sandbox.stub(service, 'getReportById').resolves(mockReport);
        sandbox.stub(mockCalendarInterface, 'getEventById').rejects(new EventNotFoundError());

        await expect(service.forwardReport('report-id', 'https://remote.instance/calendars/test')).rejects.toThrow(
          EventNotFoundError,
        );
      });

      it('hands the report and the reported event to the ActivityPub domain', async () => {
        const mockReport = Report.fromObject({
          id: 'report-id',
          eventId: 'event-id',
          calendarId: 'calendar-id',
          category: ReportCategory.SPAM,
          description: 'Test report description',
          reporterType: 'authenticated',
          status: ReportStatus.SUBMITTED,
          createdAt: new Date('2026-02-10T12:00:00Z'),
        });

        const mockEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: 'calendar-id',
          name: 'Test Event',
        });

        const mockCalendar = Calendar.fromObject({
          id: 'calendar-id',
          urlName: 'test-calendar',
        });

        sandbox.stub(service, 'getReportById').resolves(mockReport);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(mockEvent);
        sandbox.stub(mockCalendarInterface, 'getCalendar').resolves(mockCalendar);

        const publishFlagStub = sandbox.stub().resolves(PUBLISHED_FLAG_IRI);
        mockActivityPubInterface.publishFlag = publishFlagStub;

        const eventEmitSpy = sandbox.spy(mockEventBus, 'emit');

        // Stub ReportEntity.findByPk for forwarding metadata update
        const mockUpdateStub = sandbox.stub().resolves();
        sandbox.stub(ReportEntity, 'findByPk').resolves({ update: mockUpdateStub } as any);

        await service.forwardReport('report-id', 'https://remote.instance/calendars/remote');

        // Moderation hands over its own models and the recipient. Nothing
        // ActivityPub-shaped crosses the interface: the Flag is built,
        // addressed and attributed inside the AP domain, which is where the
        // wire form is asserted.
        expect(publishFlagStub.calledOnce).toBe(true);
        expect(publishFlagStub.firstCall.args).toEqual([
          mockCalendar,
          mockReport,
          mockEvent,
          'https://remote.instance/calendars/remote',
        ]);

        // Verify forwarding metadata was persisted on the report entity
        expect(mockUpdateStub.calledOnce).toBe(true);
        const updateArgs = mockUpdateStub.getCall(0).args[0];
        // The IRI the AP domain reports back is what an acknowledgement from
        // the recipient is later matched against, so it must be recorded
        // verbatim rather than re-derived here.
        expect(updateArgs.forwarded_report_id).toBe(PUBLISHED_FLAG_IRI);
        expect(updateArgs.forward_status).toBe('pending');
        expect(updateArgs.forwarded_to_actor_uri).toBe('https://remote.instance/calendars/remote');

        // Verify event was emitted
        expect(eventEmitSpy.calledWith('reportForwarded')).toBe(true);
      });

      it('forwards an administrator report through the same seam', async () => {
        // The Flag wire shape is decided in the ActivityPub domain and
        // asserted there. What moderation owns is that an admin report takes
        // the same route out and records the same metadata.
        const mockReport = Report.fromObject({
          id: 'report-id',
          eventId: 'event-id',
          calendarId: 'calendar-id',
          category: ReportCategory.INAPPROPRIATE_CONTENT,
          description: 'Admin concern',
          reporterType: 'administrator',
          status: ReportStatus.SUBMITTED,
          adminId: 'admin-id',
          adminPriority: 'high',
          createdAt: new Date('2026-02-10T12:00:00Z'),
        });

        const mockEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: 'calendar-id',
          name: 'Test Event',
        });

        const mockCalendar = Calendar.fromObject({
          id: 'calendar-id',
          urlName: 'test-calendar',
        });

        sandbox.stub(service, 'getReportById').resolves(mockReport);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(mockEvent);
        sandbox.stub(mockCalendarInterface, 'getCalendar').resolves(mockCalendar);

        const publishFlagStub = sandbox.stub().resolves(PUBLISHED_FLAG_IRI);
        mockActivityPubInterface.publishFlag = publishFlagStub;

        // Stub ReportEntity.findByPk for forwarding metadata update
        const mockUpdateStub = sandbox.stub().resolves();
        sandbox.stub(ReportEntity, 'findByPk').resolves({ update: mockUpdateStub } as any);

        await service.forwardReport('report-id', 'https://remote.instance/admin');

        expect(publishFlagStub.calledOnce).toBe(true);
        expect(publishFlagStub.firstCall.args).toEqual([
          mockCalendar,
          mockReport,
          mockEvent,
          'https://remote.instance/admin',
        ]);

        // Verify forwarding metadata was persisted on the report entity
        expect(mockUpdateStub.calledOnce).toBe(true);
        const updateArgs = mockUpdateStub.getCall(0).args[0];
        expect(updateArgs.forwarded_report_id).toBe(PUBLISHED_FLAG_IRI);
        expect(updateArgs.forward_status).toBe('pending');
        expect(updateArgs.forwarded_to_actor_uri).toBe('https://remote.instance/admin');
      });
    });

    // =========================================================================
    // Admin reports against remote events
    // =========================================================================
    describe('createAdminReport (remote event branch)', () => {
      let service: ModerationService;
      let sandbox: sinon.SinonSandbox;
      let mockEventBus: EventEmitter;
      let mockCalendarInterface: CalendarInterface;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockEventBus = new EventEmitter();
        mockCalendarInterface = new CalendarInterface(mockEventBus);
        service = new ModerationService(mockEventBus, mockCalendarInterface);
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('persists calendarId === null and reporterType === administrator for a remote event', async () => {
        // Branch contract: when the reported event is remote (calendarId
        // is null on this instance), createAdminReport persists the report
        // with calendar_id null, bypassing createReportForEvent's gate.
        const remoteEvent = CalendarEvent.fromObject({
          id: '11111111-1111-4111-8111-111111111111',
          calendarId: null,
          name: 'Remote Event',
        });
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);

        const createReportSpy = sandbox.stub(service, 'createReport').callsFake(async (data) => {
          const r = new Report('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
          r.eventId = data.eventId;
          r.calendarId = data.calendarId;
          r.reporterType = data.reporterType;
          r.adminId = data.adminId ?? null;
          r.status = ReportStatus.SUBMITTED;
          return r;
        });

        const created = await service.createAdminReport({
          eventId: '11111111-1111-4111-8111-111111111111',
          adminId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          category: ReportCategory.SPAM,
          description: 'Reporting a remote event',
          priority: 'high',
        });

        expect(created.calendarId).toBeNull();
        expect(created.reporterType).toBe('administrator');
        expect(created.adminId).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

        expect(createReportSpy.calledOnce).toBe(true);
        const passed = createReportSpy.firstCall.args[0];
        expect(passed.calendarId).toBeNull();
        expect(passed.reporterType).toBe('administrator');
      });

      it('delegates to createReportForEvent for a local event', async () => {
        // Regression guard: local events must continue to flow through
        // createReportForEvent so the existing calendarId-resolution path
        // is preserved.
        const localEvent = CalendarEvent.fromObject({
          id: '22222222-2222-4222-8222-222222222222',
          calendarId: '33333333-3333-4333-8333-333333333333',
          name: 'Local Event',
        });
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(localEvent);

        const localCreateSpy = sandbox.stub(service, 'createReportForEvent').resolves(
          new Report('cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
        );
        const directCreateSpy = sandbox.stub(service, 'createReport').resolves(
          new Report('dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
        );

        await service.createAdminReport({
          eventId: '22222222-2222-4222-8222-222222222222',
          adminId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          category: ReportCategory.SPAM,
          description: 'Local admin report',
          priority: 'medium',
        });

        expect(localCreateSpy.calledOnce).toBe(true);
        // Direct createReport is reserved for the remote branch; local
        // events delegate to createReportForEvent which then calls
        // createReport internally — but our spy here is on the service
        // method, so we expect 0 direct calls.
        expect(directCreateSpy.called).toBe(false);
      });

      it('throws EventNotFoundError when the event does not exist', async () => {
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(undefined as any);

        await expect(service.createAdminReport({
          eventId: '99999999-9999-4999-8999-999999999999',
          adminId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          category: ReportCategory.SPAM,
          description: 'Nonexistent event',
          priority: 'low',
        })).rejects.toThrow(EventNotFoundError);
      });

      it('createReportForEvent propagates a lookup failure instead of reporting the event as not found', async () => {
        // A database failure during the event lookup must surface as
        // itself (a 500 at the route), not be masked as a 404.
        const lookupFailure = new Error('database connection lost');
        sandbox.stub(mockCalendarInterface, 'getEventById').rejects(lookupFailure);

        const result = service.createReportForEvent({
          eventId: '22222222-2222-4222-8222-222222222222',
          category: ReportCategory.SPAM,
          description: 'Report during a database failure',
          reporterType: 'authenticated',
          reporterAccountId: 'account-1',
        });

        await expect(result).rejects.toBe(lookupFailure);
        await expect(result).rejects.not.toBeInstanceOf(EventNotFoundError);
      });

      it('throws ReportValidationError before looking up the event when fields are invalid', async () => {
        // The validation pass must run before any I/O so callers get a
        // 400 (validation) instead of a 404 (event not found) for bad
        // request bodies.
        const lookupSpy = sandbox.stub(mockCalendarInterface, 'getEventById');

        await expect(service.createAdminReport({
          eventId: 'not-a-uuid',
          adminId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          category: ReportCategory.SPAM,
          description: 'Bad request',
          priority: 'medium',
        })).rejects.toThrow(ReportValidationError);

        expect(lookupSpy.called).toBe(false);
      });
    });

    describe('forwardReport (null-calendarId branch)', () => {
      const REMOTE_TARGET_ACTOR_URI = 'https://alpha.remote/admin';

      let service: ModerationService;
      let sandbox: sinon.SinonSandbox;
      let mockEventBus: EventEmitter;
      let mockCalendarInterface: CalendarInterface;
      let mockAccountsInterface: AccountsInterface;
      let mockConfigInterface: ConfigurationInterface;
      let mockActivityPubInterface: ActivityPubInterface;
      let mockUpdateStub: sinon.SinonStub;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockEventBus = new EventEmitter();
        mockCalendarInterface = new CalendarInterface(mockEventBus);
        mockAccountsInterface = new AccountsInterface(mockEventBus);
        mockConfigInterface = new ConfigurationInterface(mockEventBus);
        mockActivityPubInterface = {} as ActivityPubInterface;

        service = new ModerationService(
          mockEventBus,
          mockCalendarInterface,
          mockConfigInterface,
          mockActivityPubInterface,
          mockAccountsInterface,
        );

        mockUpdateStub = sandbox.stub().resolves();
        sandbox.stub(ReportEntity, 'findByPk').resolves({ update: mockUpdateStub } as any);

        const configStub = sandbox.stub(config, 'get');
        configStub.withArgs('domain').returns('beta.local');
      });

      afterEach(() => {
        sandbox.restore();
      });

      function buildRemoteAdminReport(): Report {
        return Report.fromObject({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          eventId: 'event-id',
          calendarId: null,
          category: ReportCategory.SPAM,
          description: 'Remote event report',
          reporterType: 'administrator',
          status: ReportStatus.SUBMITTED,
          adminId: 'admin-id',
          adminPriority: 'medium',
          createdAt: new Date('2026-05-14T12:00:00Z'),
        });
      }

      function buildAdminAccount(): Account {
        const account = new Account('admin-id', 'admin', 'admin@beta.example');
        account.roles = ['admin'];
        return account;
      }

      function buildSigningCalendar(): Calendar {
        return Calendar.fromObject({
          id: 'admin-cal',
          urlName: 'admin-cal',
        });
      }

      it('signs a remote-event admin report with the admin primary calendar', async () => {
        const report = buildRemoteAdminReport();
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
        });
        const adminAccount = buildAdminAccount();
        const signingCalendar = buildSigningCalendar();

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);
        sandbox.stub(mockAccountsInterface, 'getAccountById').resolves(adminAccount);
        sandbox.stub(mockCalendarInterface, 'getPrimaryCalendarForUser').resolves(signingCalendar);
        const publishFlagStub = sandbox.stub().resolves(PUBLISHED_FLAG_IRI);
        mockActivityPubInterface.publishFlag = publishFlagStub;

        await service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI);

        // The report has no owning local calendar, so the admin's primary
        // calendar carries it as courier. Picking the wrong calendar here
        // signs the Flag with a key that does not match the actor the AP
        // domain derives from it, and the far end refuses it.
        expect(publishFlagStub.calledOnce).toBe(true);
        expect(publishFlagStub.firstCall.args).toEqual([
          signingCalendar,
          report,
          remoteEvent,
          REMOTE_TARGET_ACTOR_URI,
        ]);
      });

      it('hands over the remote event itself, not a locally-minted reference', async () => {
        const report = buildRemoteAdminReport();
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
          eventSourceUrl: 'https://alpha.local/calendars/alpha_cal/events/origin-event-id',
        });

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);
        sandbox.stub(mockAccountsInterface, 'getAccountById').resolves(buildAdminAccount());
        sandbox.stub(mockCalendarInterface, 'getPrimaryCalendarForUser').resolves(buildSigningCalendar());
        const publishFlagStub = sandbox.stub().resolves(PUBLISHED_FLAG_IRI);
        mockActivityPubInterface.publishFlag = publishFlagStub;

        await service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI);

        // The event carries the origin IRI the recipient can resolve. The AP
        // domain reads it off the model to address the Flag — a local id
        // minted for this instance's own copy names nothing the recipient
        // knows, and the report is dropped at the far end. Passing anything
        // less than the event forecloses that choice here.
        const [, , eventArg] = publishFlagStub.firstCall.args;
        expect(eventArg).toBe(remoteEvent);
        expect(eventArg.eventSourceUrl).toBe(
          'https://alpha.local/calendars/alpha_cal/events/origin-event-id',
        );
      });

      it('throws NoSigningCalendarError when the admin account cannot be resolved', async () => {
        const report = buildRemoteAdminReport();
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
        });

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);
        sandbox.stub(mockAccountsInterface, 'getAccountById').resolves(undefined);

        mockActivityPubInterface.actorUrl = sandbox.stub();
        mockActivityPubInterface.publishFlag = sandbox.stub();

        await expect(
          service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI),
        ).rejects.toThrow(NoSigningCalendarError);
      });

      it('throws NoSigningCalendarError when the admin has no primary calendar', async () => {
        const report = buildRemoteAdminReport();
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
        });
        const adminAccount = buildAdminAccount();

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);
        sandbox.stub(mockAccountsInterface, 'getAccountById').resolves(adminAccount);
        sandbox.stub(mockCalendarInterface, 'getPrimaryCalendarForUser').resolves(null);

        mockActivityPubInterface.actorUrl = sandbox.stub();
        mockActivityPubInterface.publishFlag = sandbox.stub();

        await expect(
          service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI),
        ).rejects.toThrow(NoSigningCalendarError);
      });

      it('throws NoSigningCalendarError when adminId is missing on the report', async () => {
        const report = buildRemoteAdminReport();
        report.adminId = null;
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
        });

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);

        mockActivityPubInterface.actorUrl = sandbox.stub();
        mockActivityPubInterface.publishFlag = sandbox.stub();

        await expect(
          service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI),
        ).rejects.toThrow(NoSigningCalendarError);
      });

      it('persists forwarding metadata with the published Flag IRI', async () => {
        const report = buildRemoteAdminReport();
        const remoteEvent = CalendarEvent.fromObject({
          id: 'event-id',
          calendarId: null,
          name: 'Remote Event',
        });
        const adminAccount = buildAdminAccount();
        const signingCalendar = buildSigningCalendar();

        sandbox.stub(service, 'getReportById').resolves(report);
        sandbox.stub(mockCalendarInterface, 'getEventById').resolves(remoteEvent);
        sandbox.stub(mockAccountsInterface, 'getAccountById').resolves(adminAccount);
        sandbox.stub(mockCalendarInterface, 'getPrimaryCalendarForUser').resolves(signingCalendar);
        const publishFlagStub = sandbox.stub().resolves(PUBLISHED_FLAG_IRI);
        mockActivityPubInterface.publishFlag = publishFlagStub;

        await service.forwardReport('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', REMOTE_TARGET_ACTOR_URI);

        expect(mockUpdateStub.calledOnce).toBe(true);
        const updateArgs = mockUpdateStub.firstCall.args[0];
        expect(updateArgs.forwarded_report_id).toBe(PUBLISHED_FLAG_IRI);
        expect(updateArgs.forward_status).toBe('pending');
        expect(updateArgs.forwarded_to_actor_uri).toBe(REMOTE_TARGET_ACTOR_URI);
      });
    });
  });
});
