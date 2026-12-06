import { randomBytes, createHmac } from 'crypto';
import { EventEmitter } from 'events';
import { Op, UniqueConstraintError, fn, col } from 'sequelize';
import config from 'config';

import { Account } from '@/common/model/account';
import { Report, ReportCategory, ReportStatus, ForwardStatus } from '@/common/model/report';
import type { ReporterType, EscalationType } from '@/common/model/report';
import { BlockedInstance } from '@/common/model/blocked_instance';
import { BlockedReporter } from '@/common/model/blocked_reporter';
import { EventNotFoundError } from '@/common/exceptions/calendar';
import { isValidUuidV4 } from '@/server/common/helper/uuid';
import { DuplicateReportError, FederatedReportRateLimitError, ReportValidationError } from '@/common/exceptions/report';
import { ReportEntity } from '@/server/moderation/entity/report';
import { EventReporterEntity } from '@/server/moderation/entity/event_reporter';
import { ReportEscalationEntity } from '@/server/moderation/entity/report_escalation';
import { BlockedInstanceEntity } from '@/server/moderation/entity/blocked_instance';
import {
  InvalidVerificationTokenError,
  NoSigningCalendarError,
  ReportNotFoundError,
  ReportAlreadyResolvedError,
  ReportNotVerifiedError,
  EmailRateLimitError,
  InstanceAlreadyBlockedError,
  InvalidDomainError,
  ReporterBlockedError,
} from '@/server/moderation/exceptions';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import { validateActorUriProtocol } from '@/server/common/helper/uri-validation';
import {
  instanceBlockLookupHosts,
  instanceDomainKey,
  instanceHostFromOrigin,
  instanceRegistrableDomain,
  normalizeInstanceHost,
} from '@/server/common/helper/instance-host';
import { MODERATION_BUS_EVENTS } from '@/server/moderation/events/types';
import EmailBlockingService from '@/server/moderation/service/email-blocking';
import { PatternDetectionService } from '@/server/moderation/service/pattern-detection';
import UnverifiedReportCleanupService from '@/server/moderation/service/unverified-report-cleanup';
import { hashIp } from '@/server/moderation/service/ip-utils';
import { createLogger } from '@/server/common/helper/logger';
import { withKeyedLock } from '@/server/common/helper/keyed-lock';
import { instanceDomainKey } from '@/server/common/helper/instance-host';

const logger = createLogger('moderation');

/** Token expiration duration in hours. */
const VERIFICATION_TOKEN_EXPIRY_HOURS = 24;

/** Default page size for paginated queries. */
const DEFAULT_PAGE_LIMIT = 20;

/** Valid report categories derived from the ReportCategory enum values. */
const VALID_CATEGORIES = Object.values(ReportCategory);

/** Valid sort fields for report listing. */
const VALID_SORT_FIELDS = ['created_at', 'updated_at', 'status', 'category'];

/** Valid sort orders. */
const VALID_SORT_ORDERS = ['ASC', 'DESC'];

/** Valid report status values for filtering. */
const VALID_STATUSES = Object.values(ReportStatus);

/**
 * Valid reporter type values for source filtering. Covers every value the
 * system writes, including 'federation' (written by receiveRemoteReport for
 * inbound federated Flag activities). On the admin queue, source=federation
 * matches only escalated federated reports — the escalated-OR-admin-initiated
 * base condition stands per DEC-015's owner-first routing.
 */
const VALID_SOURCES: ReporterType[] = ['anonymous', 'authenticated', 'administrator', 'federation'];

/** Valid escalation type values for filtering. */
const VALID_ESCALATION_TYPES: EscalationType[] = ['manual', 'automatic'];

/**
 * Report statuses that count as "open" for admin dashboards and bulk
 * decoration queries. A report is open when it has been verified and
 * is awaiting or undergoing action by an owner/admin. Pending verification
 * and terminal states (resolved/dismissed) are excluded.
 */
const OPEN_REPORT_STATUSES: ReportStatus[] = [
  ReportStatus.SUBMITTED,
  ReportStatus.ESCALATED,
];

/** Maximum allowed length for report description text. */
const MAX_DESCRIPTION_LENGTH = 2000;

/** Basic email format validation pattern. */
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Maximum allowed length for email address (RFC 5321 limit). */
const MAX_EMAIL_LENGTH = 254;

/** Valid admin priority values. */
const VALID_PRIORITIES = ['low', 'medium', 'high'];

/** Valid admin action values for PUT /admin/reports/:reportId. */
const VALID_ADMIN_ACTIONS = ['override', 'resolve', 'dismiss'];

/** Default moderation settings stored as string key-value pairs in Configuration. */
const MODERATION_SETTING_DEFAULTS: Record<string, number> = {
  'moderation.autoEscalationHours': 72,
  'moderation.adminReportEscalationHours': 24,
  'moderation.reminderBeforeEscalationHours': 12,
  'moderation.autoEscalationThreshold': 5,
  'moderation.ipHashRetentionDays': 30,
  'moderation.ipSubnetRetentionDays': 90,
};

/**
 * Input data for creating a new report.
 */
interface CreateReportData {
  eventId: string;
  calendarId: string | null;
  category: ReportCategory;
  description: string;
  reporterEmail?: string;
  reporterAccountId?: string;
  reporterType: ReporterType;
  adminId?: string;
  adminPriority?: 'low' | 'medium' | 'high';
  adminDeadline?: Date;
  adminNotes?: string;
  reporterIp?: string;
  reporterIpSubnet?: string;
  reporterIpRegion?: string;
}

/**
 * Input data for creating a report by event ID, without requiring calendarId.
 * The service resolves the calendarId internally via the calendar domain.
 */
interface CreateReportForEventData {
  eventId: string;
  category: ReportCategory;
  description: string;
  reporterEmail?: string;
  reporterAccountId?: string;
  reporterType: ReporterType;
  adminId?: string;
  adminPriority?: 'low' | 'medium' | 'high';
  adminDeadline?: Date;
  adminNotes?: string;
  reporterIp?: string;
  reporterIpSubnet?: string;
  reporterIpRegion?: string;
}

/**
 * Input data for creating an admin-initiated report.
 * Admin reports skip verification and go directly to submitted status.
 */
interface CreateAdminReportData {
  eventId: string;
  adminId: string;
  category: ReportCategory;
  description: string;
  priority: 'low' | 'medium' | 'high';
  deadline?: Date;
  adminNotes?: string;
  reporterIp?: string;
  reporterIpSubnet?: string;
  reporterIpRegion?: string;
}


/**
 * Input data for receiving a remote report forwarded from another federated instance.
 * Federation reports bypass email verification and go directly to submitted status.
 *
 * `calendarId` is intentionally NOT part of this interface: the receiver
 * derives it from the local event lookup (`event.calendarId`) inside
 * `receiveRemoteReport`. Callers (e.g. the AP-inbox handler) must not
 * pass a calendarId — it would be ignored anyway and conflicts with the
 * authoritative server-side resolution.
 */
interface ReceiveRemoteReportData {
  eventId: string;
  category: ReportCategory;
  description: string;
  forwardedFromInstance: string;
  forwardedReportId: string;
  /**
   * The federated reporter's ActivityPub actor URI from the inbound
   * `Flag` activity. Forwarded onto the `moderation:report:flagged`
   * bus event so the notifications domain can attribute the Flag to
   * the reporting instance (`https://<host>`)
   * anonymization. Optional for callers that have no actor context
   * (e.g. legacy paths); when present it must be the raw URI string
   * supplied on the AP activity.
   */
  actorUri?: string;
}

/**
 * Filter options for listing reports.
 */
interface ReportFilters {
  status?: ReportStatus;
  category?: ReportCategory;
  eventId?: string;
  calendarId?: string;
  source?: ReporterType;
  escalationType?: EscalationType;
  sortBy?: 'created_at' | 'updated_at' | 'status' | 'category';
  sortOrder?: 'ASC' | 'DESC';
  page?: number;
  limit?: number;
}

/**
 * Paginated result shape returned by list methods.
 */
interface PaginatedReports {
  reports: Report[];
  pagination: {
    currentPage: number;
    totalPages: number;
    totalCount: number;
    limit: number;
  };
}

/**
 * Escalation history record shape returned by getEscalationHistory.
 */
interface EscalationRecord {
  id: string;
  reportId: string;
  fromStatus: string;
  toStatus: string;
  reviewerId: string | null;
  reviewerRole: string;
  decision: string;
  notes: string | null;
  createdAt: Date | null;
}

/**
 * Moderation settings shape returned by getModerationSettings.
 */
interface ModerationSettings {
  autoEscalationHours: number;
  adminReportEscalationHours: number;
  reminderBeforeEscalationHours: number;
  ipHashRetentionDays: number;
  ipSubnetRetentionDays: number;
}

/**
 * Service for managing the report lifecycle including creation,
 * duplicate detection, verification, status transitions, and escalation.
 * Also manages instance-level blocking for federation moderation.
 */
class ModerationService {
  private eventBus?: EventEmitter;
  private patternDetectionService: PatternDetectionService;
  private calendarInterface?: CalendarInterface;
  private accountsInterface?: AccountsInterface;
  private emailBlockingService: EmailBlockingService;
  private unverifiedReportCleanup: UnverifiedReportCleanupService;
  private configurationInterface?: ConfigurationInterface;
  private activityPubInterface?: ActivityPubInterface;

  constructor(
    eventBus?: EventEmitter,
    calendarInterface?: CalendarInterface,
    configurationInterface?: ConfigurationInterface,
    activityPubInterface?: ActivityPubInterface,
    accountsInterface?: AccountsInterface,
  ) {
    this.eventBus = eventBus;
    this.patternDetectionService = new PatternDetectionService();
    this.calendarInterface = calendarInterface;
    this.accountsInterface = accountsInterface;
    this.configurationInterface = configurationInterface;
    this.emailBlockingService = new EmailBlockingService();
    this.unverifiedReportCleanup = new UnverifiedReportCleanupService();
    this.activityPubInterface = activityPubInterface;
  }

  /**
   * Injects the ActivityPub interface after construction.
   *
   * The ActivityPub domain is built after moderation (its inbox depends on
   * ModerationInterface), so the constructor argument is only populated by
   * tests and by callers that already hold both. In the running server this
   * setter is what makes {@link forwardReport} reachable at all.
   *
   * @param activityPubInterface - The ActivityPub domain interface
   */
  setActivityPubInterface(activityPubInterface: ActivityPubInterface): void {
    this.activityPubInterface = activityPubInterface;
  }

  /**
   * Collects validation errors for eventId, category, and description fields.
   * Does not throw - returns an array of error messages for aggregation.
   *
   * Governs the locally-submitted report paths only. The inbound federated
   * path has its own validator, {@link validateRemoteReportFields}, which
   * shares the description length limit but deliberately diverges on empty
   * descriptions and eventId format — change one and check the other.
   *
   * @param eventId - Event UUID to report
   * @param category - Report category value
   * @param description - Report description text
   * @returns Array of validation error messages (empty if valid)
   */
  validateReportFields(eventId: any, category: any, description: any): string[] {
    const errors: string[] = [];

    // Event ID validation - must be present and valid UUID format
    if (!eventId) {
      errors.push('Event ID is required');
    }
    else if (!isValidUuidV4(eventId)) {
      errors.push('Event ID must be a valid UUID');
    }

    // Category validation - must be in the allowlist
    if (!category) {
      errors.push('Category is required');
    }
    else if (!VALID_CATEGORIES.includes(category)) {
      errors.push(`Invalid category. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
    }

    // Description validation - must be a non-empty string within length limit
    if (!description && description !== 0 && description !== false) {
      errors.push('Description is required');
    }
    else if (typeof description !== 'string') {
      errors.push('Description must be a string');
    }
    else if (description.trim().length === 0) {
      errors.push('Description is required');
    }
    else if (description.trim().length > MAX_DESCRIPTION_LENGTH) {
      errors.push(`Description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`);
    }

    return errors;
  }

  /**
   * Collects validation errors for email field.
   * Does not throw - returns an array of error messages for aggregation.
   *
   * @param email - Reporter email address
   * @returns Array of validation error messages (empty if valid)
   */
  validateEmailField(email: any): string[] {
    const errors: string[] = [];

    if (!email) {
      errors.push('Email is required');
    }
    else if (typeof email === 'string' && email.trim().length > MAX_EMAIL_LENGTH) {
      errors.push(`Email address must be ${MAX_EMAIL_LENGTH} characters or fewer`);
    }
    else if (typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
      errors.push('A valid email address is required');
    }

    return errors;
  }

  /**
   * Validates all report input fields and throws if any are invalid.
   * Collects all errors across all fields before throwing, so the
   * caller receives all validation issues in a single response.
   *
   * @param data - Report creation data to validate
   * @throws ReportValidationError if any validation checks fail
   */
  validateCreateReportForEventInput(data: CreateReportForEventData): void {
    const errors: string[] = [
      ...this.validateReportFields(data.eventId, data.category, data.description),
    ];

    // Validate email for anonymous reporters
    if (data.reporterType === 'anonymous') {
      errors.push(...this.validateEmailField(data.reporterEmail));
    }

    if (errors.length > 0) {
      throw new ReportValidationError(errors);
    }
  }

  /**
   * Validates admin-specific report fields (priority, deadline).
   * Does not throw - returns an array of error messages for aggregation.
   *
   * @param priority - Admin priority value
   * @param deadline - Optional deadline date
   * @returns Array of validation error messages (empty if valid)
   */
  validateAdminReportFields(priority: any, deadline?: Date): string[] {
    const errors: string[] = [];

    if (!priority) {
      errors.push('Priority is required');
    }
    else if (!VALID_PRIORITIES.includes(priority)) {
      errors.push(`Invalid priority. Must be one of: ${VALID_PRIORITIES.join(', ')}`);
    }

    if (deadline !== undefined) {
      if (!(deadline instanceof Date) || isNaN(deadline.getTime())) {
        errors.push('Deadline must be a valid date');
      }
      else if (deadline.getTime() <= Date.now()) {
        errors.push('Deadline must be in the future');
      }
    }

    return errors;
  }

  /**
   * Validates admin action update parameters (action and notes).
   * Does not throw - returns an array of error messages for aggregation.
   *
   * @param action - Admin action to perform
   * @param notes - Notes describing the action
   * @returns Array of validation error messages (empty if valid)
   */
  validateAdminActionFields(action: any, notes: any): string[] {
    const errors: string[] = [];

    if (!action) {
      errors.push('Action is required');
    }
    else if (!VALID_ADMIN_ACTIONS.includes(action)) {
      errors.push(`Invalid action. Must be one of: ${VALID_ADMIN_ACTIONS.join(', ')}`);
    }

    if (!notes || (typeof notes === 'string' && notes.trim().length === 0)) {
      errors.push('Notes are required for admin actions');
    }
    else if (typeof notes !== 'string') {
      errors.push('Notes must be a string');
    }

    return errors;
  }

  /**
   * Creates a new report for an event, resolving the calendarId internally.
   * Validates all input fields before proceeding with event lookup and
   * report creation.
   *
   * @param data - Report creation data (without calendarId)
   * @returns The created Report domain model
   * @throws ReportValidationError if input validation fails
   * @throws EventNotFoundError if the event does not exist or has no calendarId
   * @throws DuplicateReportError if the reporter has already reported this event
   * @throws EmailRateLimitError if the email has exceeded the verification email limit
   * @throws ReporterBlockedError if the email is blocked from submitting reports
   */
  async createReportForEvent(data: CreateReportForEventData): Promise<Report> {
    if (!this.calendarInterface) {
      throw new Error('CalendarInterface is required for createReportForEvent');
    }

    // Validate all input fields in one pass
    this.validateCreateReportForEventInput(data);

    const event = await this.calendarInterface.getEventById(data.eventId);
    if (!event || !event.calendarId) {
      throw new EventNotFoundError();
    }

    return this.createReport({
      ...data,
      calendarId: event.calendarId,
    });
  }

  /**
   * Creates an admin-initiated report for an event.
   * Validates admin-specific fields (priority, deadline) in addition
   * to standard report fields. Admin reports skip verification and go
   * directly to submitted status.
   *
   * Single dispatch point: branches on `event.isRemote()`.
   * - For local events, delegates to `createReportForEvent` (which still
   *   rejects events with no calendarId, preserving the gate for the
   *   anonymous/authenticated public report paths).
   * - For remote events, calls `createReport` directly with
   *   `calendarId: null`. Remote events have no owning local calendar,
   *   so the public report paths (which require a calendar context)
   *   continue to reject them; only the admin path supports them.
   *
   * @param data - Admin report creation data
   * @returns The created Report domain model
   * @throws ReportValidationError if input validation fails
   * @throws EventNotFoundError if the event does not exist
   * @throws DuplicateReportError if admin has already reported this event
   */
  async createAdminReport(data: CreateAdminReportData): Promise<Report> {
    if (!this.calendarInterface) {
      throw new Error('CalendarInterface is required for createAdminReport');
    }

    // Validate standard report fields + admin-specific fields in one pass
    const errors: string[] = [
      ...this.validateReportFields(data.eventId, data.category, data.description),
      ...this.validateAdminReportFields(data.priority, data.deadline),
    ];

    if (errors.length > 0) {
      throw new ReportValidationError(errors);
    }

    // Look up the event once to decide which path to take.
    const event = await this.calendarInterface.getEventById(data.eventId);
    if (!event) {
      throw new EventNotFoundError();
    }

    if (event.isRemote()) {
      // Remote-event admin report: skip createReportForEvent's calendar
      // resolution and persist with calendarId = null.
      return this.createReport({
        eventId: data.eventId,
        calendarId: null,
        category: data.category,
        description: data.description,
        reporterType: 'administrator',
        reporterAccountId: data.adminId,
        adminId: data.adminId,
        adminPriority: data.priority,
        adminDeadline: data.deadline,
        adminNotes: data.adminNotes,
        reporterIp: data.reporterIp,
        reporterIpSubnet: data.reporterIpSubnet,
        reporterIpRegion: data.reporterIpRegion,
      });
    }

    return this.createReportForEvent({
      eventId: data.eventId,
      category: data.category,
      description: data.description,
      reporterType: 'administrator',
      reporterAccountId: data.adminId,
      adminId: data.adminId,
      adminPriority: data.priority,
      adminDeadline: data.deadline,
      adminNotes: data.adminNotes,
      reporterIp: data.reporterIp,
      reporterIpSubnet: data.reporterIpSubnet,
      reporterIpRegion: data.reporterIpRegion,
    });
  }

  /**
   * Receives a remote report forwarded from another federated instance via ActivityPub Flag activity.
   * Creates a Report with reporterType='federation', status='submitted'.
   * Emits reportReceived domain event for notification handling.
   *
   * @param data - Remote report data extracted from Flag activity
   * @returns The created Report domain model
   * @throws EventNotFoundError if the event does not exist
   */

  /**
   * Creates a new report against an event.
   * For anonymous reporters the email is hashed and a verification token is generated.
   * For authenticated and administrator reporters the status starts as submitted.
   * Checks for duplicate reports before creation.
   * For anonymous reporters, enforces per-email rate limiting on verification emails.
   *
   * If IP data is provided (reporterIp, reporterIpSubnet, reporterIpRegion),
   * it will be captured and stored with the report. The IP address is hashed
   * for privacy preservation.
   *
   * If a concurrent request creates the EventReporter record between the
   * duplicate check and the save, the DB unique constraint will reject the
   * second insert. In that case the orphaned ReportEntity is cleaned up and
   * a DuplicateReportError is thrown, keeping behavior consistent regardless
   * of timing.
   *
   * @param data - Report creation data
   * @returns The created Report domain model
   * @throws DuplicateReportError if the reporter has already reported this event
   * @throws EmailRateLimitError if the email has exceeded the verification email limit
   * @throws ReporterBlockedError if the email is blocked from submitting reports
   */
  async createReport(data: CreateReportData): Promise<Report> {
    const report = new Report();
    report.eventId = data.eventId;
    report.calendarId = data.calendarId;
    report.category = data.category;
    report.description = data.description;
    report.reporterType = data.reporterType;

    // Capture IP data if provided
    if (data.reporterIp && data.reporterIp !== 'unknown') {
      report.reporterIpHash = hashIp(data.reporterIp);
      report.reporterIpSubnet = data.reporterIpSubnet ?? null;
      report.reporterIpRegion = data.reporterIpRegion ?? null;
    }
    else if (data.reporterIp === 'unknown') {
      // Hash "unknown" so we can track it, but don't set subnet/region
      report.reporterIpHash = hashIp(data.reporterIp);
      report.reporterIpSubnet = null;
      report.reporterIpRegion = null;
    }

    let reporterIdentifier: string;

    if (data.reporterType === 'anonymous') {
      if (!data.reporterEmail) {
        throw new Error('Reporter email is required for anonymous reports');
      }
      const emailHash = this.hashEmail(data.reporterEmail);
      report.reporterEmailHash = emailHash;
      reporterIdentifier = emailHash;

      // Check if email is blocked before proceeding
      const isBlocked = await this.isEmailBlocked(emailHash);
      if (isBlocked) {
        throw new ReporterBlockedError();
      }

      // Check per-email rate limit before proceeding
      const emailExceedsLimit = await this.hasExceededEmailRateLimit(emailHash);
      if (emailExceedsLimit) {
        throw new EmailRateLimitError();
      }

      // Anonymous reporters start in pending_verification
      report.status = ReportStatus.PENDING_VERIFICATION;

      // Generate verification token
      const token = this.generateVerificationToken();
      report.verificationToken = token;
      report.verificationExpiration = this.createTokenExpiration();
    }
    else if (data.reporterType === 'authenticated') {
      report.reporterAccountId = data.reporterAccountId ?? null;
      reporterIdentifier = data.reporterAccountId ?? '';
      report.status = ReportStatus.SUBMITTED;
    }
    else {
      // administrator
      report.reporterAccountId = data.reporterAccountId ?? null;
      report.adminId = data.adminId ?? null;
      report.adminPriority = data.adminPriority ?? null;
      report.adminDeadline = data.adminDeadline ?? null;
      report.adminNotes = data.adminNotes ?? null;
      reporterIdentifier = data.reporterAccountId ?? data.adminId ?? '';
      report.status = ReportStatus.SUBMITTED;
    }

    // Check for duplicate reports
    const alreadyReported = await this.hasReporterAlreadyReported(data.eventId, reporterIdentifier);
    if (alreadyReported) {
      // An expired unverified report can never be completed, so it must not
      // block a fresh attempt. Purge it; refuse only if nothing was purged.
      const purged = data.reporterType === 'anonymous'
        ? await this.unverifiedReportCleanup.cleanupExpiredUnverifiedReports({
          eventId: data.eventId,
          reporterIdentifier,
        })
        : { reportsDeleted: 0, reporterRowsDeleted: 0 };
      if (purged.reportsDeleted === 0) {
        throw new DuplicateReportError();
      }
    }

    // Persist the report
    const entity = ReportEntity.fromModel(report);
    const saved = await entity.save();
    const createdReport = saved.toModel();

    // Create EventReporter record for duplicate tracking.
    // The DB unique constraint on (event_id, reporter_identifier) guards
    // against a race where a concurrent request passed the duplicate check
    // above. If the constraint fires, clean up the orphaned report and
    // surface the duplicate as a proper DuplicateReportError.
    const reporterRecord = EventReporterEntity.fromModel({
      eventId: data.eventId,
      reporterIdentifier,
      reportId: createdReport.id,
    });

    try {
      await reporterRecord.save();
    }
    catch (error) {
      if (error instanceof UniqueConstraintError) {
        // Clean up the orphaned ReportEntity created moments ago
        await ReportEntity.destroy({ where: { id: createdReport.id } });
        throw new DuplicateReportError();
      }
      throw error;
    }


    // Run pattern detection and update flags
    await this.detectAndSetPatternFlags(createdReport);
    // Emit domain event with reporter email for verification email sending
    this.emit('reportCreated', {
      report: createdReport,
      reporterEmail: data.reporterEmail,
    });
    // Emit cross-domain bus event for notifications.
    // Anonymous reports in PENDING_VERIFICATION should NOT trigger a Flag
    // activity record yet — they have not been confirmed by the reporter.
    // verifyReport() will emit moderation:report:flagged when the user
    // clicks the verification link.
    if (createdReport.status === ReportStatus.SUBMITTED) {
      this.emit(MODERATION_BUS_EVENTS.REPORT_FLAGGED, {
        reportId: createdReport.id,
        eventId: createdReport.eventId,
        calendarId: createdReport.calendarId,
        origin: 'local',
      });
    }

    return createdReport;
  }

  /**
   * Retrieves a single report by its ID.
   *
   * @param id - Report UUID
   * @returns The Report or null if not found
   */
  async getReportById(id: string): Promise<Report | null> {
    const entity = await ReportEntity.findByPk(id);
    return entity ? entity.toModel() : null;
  }

  /**
   * Retrieves paginated reports for a calendar with optional filters.
   *
   * @param calendarId - Calendar UUID
   * @param filters - Optional status, category, eventId, source, sorting, page, limit filters
   * @returns Paginated list of reports
   */
  async getReportsForCalendar(calendarId: string, filters: ReportFilters = {}): Promise<PaginatedReports> {
    this.validateListFilters(filters);

    const page = filters.page ?? 1;
    const limit = filters.limit ?? DEFAULT_PAGE_LIMIT;
    const offset = (page - 1) * limit;

    // Reports awaiting reporter email verification are never visible to the
    // calendar's reviewers. An explicit request for them matches nothing.
    if (filters.status === ReportStatus.PENDING_VERIFICATION) {
      return {
        reports: [],
        pagination: { currentPage: page, totalPages: 0, totalCount: 0, limit },
      };
    }

    const where: Record<string, any> = {
      calendar_id: calendarId,
      status: filters.status ?? { [Op.ne]: ReportStatus.PENDING_VERIFICATION },
    };
    if (filters.category) {
      where.category = filters.category;
    }
    if (filters.eventId) {
      where.event_id = filters.eventId;
    }
    if (filters.source) {
      where.reporter_type = filters.source;
    }

    const sortBy = filters.sortBy ?? 'created_at';
    const sortOrder = filters.sortOrder ?? 'DESC';

    const { rows, count } = await ReportEntity.findAndCountAll({
      where,
      limit,
      offset,
      order: [[sortBy, sortOrder]],
    });

    return {
      reports: rows.map((entity) => entity.toModel()),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit),
        totalCount: count,
        limit,
      },
    };
  }

  /**
   * Checks if a user has permission to review reports for a calendar.
   * Delegates to CalendarInterface.userCanReviewReports.
   *
   * @param account - The authenticated account
   * @param calendarId - Calendar UUID
   * @returns True if the user can review reports
   */
  async userCanReviewReports(account: Account, calendarId: string): Promise<boolean> {
    if (!this.calendarInterface) {
      throw new Error('CalendarInterface is required for userCanReviewReports');
    }
    return this.calendarInterface.userCanReviewReports(account, calendarId);
  }

  /**
   * Retrieves a report by ID, scoping the lookup to the specified calendar.
   * Calendar ownership is part of the query rather than a check applied
   * after loading, so a report belonging to another calendar is never read.
   *
   * @param reportId - Report UUID
   * @param calendarId - Calendar UUID the report must belong to
   * @returns The Report
   * @throws ReportNotFoundError if either id is missing, or the report is not
   *   found, or it belongs to a different calendar
   */
  async getReportForCalendar(reportId: string, calendarId: string): Promise<Report> {
    // Both ids must be concrete strings before the query runs. A null calendarId
    // would become `calendar_id IS NULL` in SQL, matching exactly the
    // admin-initiated reports against remote events that the owner path must
    // never return, and an undefined one would raise a raw Sequelize error.
    //
    // No current caller can pass a non-string: both ids arrive from
    // `req.params` and are UUID-validated in owner-report-routes.ts, and
    // Express route params are always strings. The `typeof` half of this guard
    // is therefore defensive rather than load-bearing — it removes the failure
    // mode if a future caller ever sources either id from a query string, where
    // a nested object in a where value is read by Sequelize as an operator
    // expression and would widen the scope instead of narrowing it. Route
    // validation, not this check, is what performs that job today.
    //
    // Throwing ReportNotFoundError rather than a validation error is deliberate:
    // per the privacy-playbook `error-responses` standard (no existence
    // disclosure) and ordinary IDOR hygiene, the owner path emits one
    // indistinguishable failure, so a caller can never tell a malformed request
    // from a report that isn't theirs. Not DEC-004 — that decision governs
    // anonymous attendee access and excludes organizer/admin surfaces such as
    // this one; see DEC-015 (Consequences) for the recorded mis-citation.
    // The accepted trade is that an `undefined` id — a genuine programming
    // error — is masked as a 404 rather than surfacing as a crash.
    if (typeof reportId !== 'string' || typeof calendarId !== 'string' || !reportId || !calendarId) {
      throw new ReportNotFoundError();
    }

    // A report still awaiting reporter verification is hidden from the
    // calendar's reviewers and reads as not found, like any other report
    // that is not theirs to see.
    const entity = await ReportEntity.findOne({
      where: {
        id: reportId,
        calendar_id: calendarId,
        status: { [Op.ne]: ReportStatus.PENDING_VERIFICATION },
      },
    });
    if (!entity) {
      throw new ReportNotFoundError();
    }
    return entity.toModel();
  }

  /**
   * Validates list filter parameters for report listing.
   * Throws ReportValidationError if any filter values are invalid.
   *
   * @param filters - Filter parameters to validate
   * @throws ReportValidationError if any filter is invalid
   */
  validateListFilters(filters: ReportFilters): void {
    const errors: string[] = [];

    if (filters.page !== undefined && (isNaN(filters.page) || filters.page < 1)) {
      errors.push('Page must be a positive integer');
    }

    if (filters.limit !== undefined && (isNaN(filters.limit) || filters.limit < 1 || filters.limit > 100)) {
      errors.push('Limit must be between 1 and 100');
    }

    if (filters.status && !VALID_STATUSES.includes(filters.status)) {
      errors.push(`Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }

    if (filters.category && !VALID_CATEGORIES.includes(filters.category)) {
      errors.push(`Invalid category. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
    }

    if (filters.source && !VALID_SOURCES.includes(filters.source)) {
      errors.push(`Invalid source. Must be one of: ${VALID_SOURCES.join(', ')}`);
    }

    if (filters.escalationType && !VALID_ESCALATION_TYPES.includes(filters.escalationType)) {
      errors.push(`Invalid escalationType. Must be one of: ${VALID_ESCALATION_TYPES.join(', ')}`);
    }

    if (filters.sortBy && !VALID_SORT_FIELDS.includes(filters.sortBy)) {
      errors.push(`Invalid sortBy. Must be one of: ${VALID_SORT_FIELDS.join(', ')}`);
    }

    if (filters.sortOrder && !VALID_SORT_ORDERS.includes(filters.sortOrder)) {
      errors.push('Invalid sortOrder. Must be ASC or DESC');
    }

    if (errors.length > 0) {
      throw new ReportValidationError(errors);
    }
  }

  /**
   * Retrieves all reports for a specific event.
   *
   * @param eventId - Event UUID
   * @returns Array of reports for the event
   */
  async getReportsForEvent(eventId: string): Promise<Report[]> {
    const entities = await ReportEntity.findAll({
      where: { event_id: eventId },
      order: [['created_at', 'DESC']],
    });
    return entities.map((entity) => entity.toModel());
  }

  /**
   * Returns a map of calendar ID to the number of open reports on that
   * calendar, for the given set of calendar IDs. Only calendars that
   * actually have one or more open reports appear in the returned map;
   * callers should default missing IDs to zero.
   *
   * Open reports are those in SUBMITTED or ESCALATED status
   * (verified but not yet resolved/dismissed).
   *
   * Executes a single aggregated query (WHERE calendar_id IN (...) GROUP BY
   * calendar_id) — no per-calendar round trips, no Report entities leave
   * the domain boundary.
   *
   * @param calendarIds - Calendar UUIDs to count open reports for
   * @returns Map of calendar_id to open report count (calendars with zero are omitted)
   */
  async getOpenReportCountsForCalendars(calendarIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (calendarIds.length === 0) {
      return result;
    }

    const rows = await ReportEntity.findAll({
      attributes: [
        'calendar_id',
        [fn('COUNT', col('id')), 'count'],
      ],
      where: {
        calendar_id: { [Op.in]: calendarIds },
        status: { [Op.in]: OPEN_REPORT_STATUSES },
      },
      group: ['calendar_id'],
      raw: true,
    });

    for (const row of rows as unknown as Array<{ calendar_id: string; count: string | number }>) {
      result.set(row.calendar_id, typeof row.count === 'number' ? row.count : parseInt(row.count, 10));
    }

    return result;
  }

  /**
   * Returns the set of calendar IDs that currently have at least one open
   * report. Used by the admin calendars listing to pre-filter when the
   * caller requests only calendars with open moderation activity.
   *
   * Executes a single DISTINCT query — no Report entities cross the
   * domain boundary, only IDs.
   *
   * @returns Array of calendar UUIDs with at least one open report
   */
  async calendarIdsWithOpenReports(): Promise<string[]> {
    const rows = await ReportEntity.findAll({
      attributes: [
        [fn('DISTINCT', col('calendar_id')), 'calendar_id'],
      ],
      where: {
        status: { [Op.in]: OPEN_REPORT_STATUSES },
        calendar_id: { [Op.not]: null },
      },
      raw: true,
    });

    return (rows as unknown as Array<{ calendar_id: string }>).map((row) => row.calendar_id);
  }

  /**
   * Retrieves paginated escalated reports for admin review.
   *
   * @param filters - Optional category, page, limit filters
   * @returns Paginated list of escalated reports
   */
  async getEscalatedReports(filters: ReportFilters = {}): Promise<PaginatedReports> {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? DEFAULT_PAGE_LIMIT;
    const offset = (page - 1) * limit;

    const where: Record<string, any> = { status: ReportStatus.ESCALATED };
    if (filters.category) {
      where.category = filters.category;
    }

    const { rows, count } = await ReportEntity.findAndCountAll({
      where,
      limit,
      offset,
      order: [['created_at', 'DESC']],
    });

    return {
      reports: rows.map((entity) => entity.toModel()),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit),
        totalCount: count,
        limit,
      },
    };
  }

  /**
   * Retrieves paginated admin-relevant reports with optional filters.
   * Returns reports that are either escalated OR admin-initiated
   * (reporterType = 'administrator'), with full filtering and sorting support.
   *
   * @param filters - Optional status, category, calendarId, source, escalationType, sorting, page, limit filters
   * @returns Paginated list of admin-relevant reports
   * @throws ReportValidationError if any filter values are invalid
   */
  async getAdminReports(filters: ReportFilters = {}): Promise<PaginatedReports> {
    this.validateListFilters(filters);

    const page = filters.page ?? 1;
    const limit = filters.limit ?? DEFAULT_PAGE_LIMIT;
    const offset = (page - 1) * limit;

    // Base condition: escalated reports OR admin-initiated reports
    const baseCondition: Record<string, any> = {
      [Op.or]: [
        { status: ReportStatus.ESCALATED },
        { reporter_type: 'administrator' },
      ],
    };

    // Build additional filter conditions
    const additionalConditions: Record<string, any>[] = [];

    if (filters.status) {
      additionalConditions.push({ status: filters.status });
    }
    if (filters.category) {
      additionalConditions.push({ category: filters.category });
    }
    if (filters.calendarId) {
      additionalConditions.push({ calendar_id: filters.calendarId });
    }
    if (filters.source) {
      additionalConditions.push({ reporter_type: filters.source });
    }
    if (filters.escalationType) {
      additionalConditions.push({ escalation_type: filters.escalationType });
    }

    // Combine base condition with additional filters using AND
    const where: Record<string, any> = additionalConditions.length > 0
      ? { [Op.and]: [baseCondition, ...additionalConditions] }
      : baseCondition;

    const sortBy = filters.sortBy ?? 'created_at';
    const sortOrder = filters.sortOrder ?? 'DESC';

    const { rows, count } = await ReportEntity.findAndCountAll({
      where,
      limit,
      offset,
      order: [[sortBy, sortOrder]],
    });

    return {
      reports: rows.map((entity) => entity.toModel()),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit),
        totalCount: count,
        limit,
      },
    };
  }

  /**
   * Retrieves a single report by ID for admin review.
   * Unlike getReportForCalendar, this has no calendar scoping -
   * admins can view any report across all calendars.
   *
   * @param reportId - Report UUID
   * @returns The Report
   * @throws ReportNotFoundError if report not found
   */
  async getAdminReport(reportId: string): Promise<Report> {
    const report = await this.getReportById(reportId);
    if (!report) {
      throw new ReportNotFoundError();
    }
    return report;
  }

  /**
   * Retrieves the escalation history for a report.
   *
   * @param reportId - Report UUID
   * @returns Array of escalation records ordered by creation date
   */
  async getEscalationHistory(reportId: string): Promise<EscalationRecord[]> {
    const entities = await ReportEscalationEntity.findAll({
      where: { report_id: reportId },
      order: [['created_at', 'ASC']],
    });
    return entities.map((entity) => entity.toModel() as EscalationRecord);
  }

  /**
   * Updates the owner notes on a report.
   *
   * @param reportId - Report UUID
   * @param ownerNotes - Notes from the calendar owner
   * @returns The updated Report
   * @throws ReportNotFoundError if report not found
   */
  async updateReportNotes(reportId: string, ownerNotes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    await entity.update({ owner_notes: ownerNotes });
    return entity.toModel();
  }

  /**
   * Verifies a report using its verification token via an atomic update.
   * Uses a single UPDATE ... WHERE query that matches on the token,
   * expected status, and non-expired expiration to prevent race conditions
   * from concurrent verification requests. If 0 rows are affected, the
   * token is invalid, expired, or was already consumed by another request.
   *
   * @param token - Verification token string
   * @returns The verified Report
   * @throws InvalidVerificationTokenError if token is invalid, expired, or already used
   */
  async verifyReport(token: string): Promise<Report> {
    // Locate the report by token first so the row we act on and emit for is
    // the one that was verified, not whichever report was updated last.
    const candidate = await ReportEntity.findOne({
      where: { verification_token: token },
    });

    if (!candidate) {
      throw new InvalidVerificationTokenError();
    }

    // Atomic update: only succeeds if the row still carries the token, the
    // report is still pending verification, and the token has not expired.
    // Scoped to the id so only one concurrent request can win.
    const [affectedCount] = await ReportEntity.update(
      {
        status: ReportStatus.SUBMITTED,
        verification_token: null,
        verification_expiration: null,
      },
      {
        where: {
          id: candidate.id,
          verification_token: token,
          status: ReportStatus.PENDING_VERIFICATION,
          verification_expiration: {
            [Op.gt]: new Date(),
          },
        },
      },
    );

    if (affectedCount === 0) {
      throw new InvalidVerificationTokenError();
    }

    const entity = await ReportEntity.findByPk(candidate.id);

    if (!entity) {
      throw new InvalidVerificationTokenError();
    }

    const report = entity.toModel();

    this.emit('reportVerified', { report });
    // Emit cross-domain bus event for notifications. The verification
    // step is when an anonymous report becomes "real" — that is the
    // moment to record a Flag activity for notification recipients.
    this.emit(MODERATION_BUS_EVENTS.REPORT_FLAGGED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      origin: 'local',
    });

    return report;
  }

  /**
   * Resolves a report, recording the reviewer and notes.
   *
   * @param reportId - Report UUID
   * @param reviewerId - Account UUID of the reviewer
   * @param notes - Resolution notes
   * @returns The resolved Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   * @throws ReportNotVerifiedError if the reporter has not yet verified the report
   */
  async resolveReport(reportId: string, reviewerId: string, notes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;
    if (currentStatus === ReportStatus.RESOLVED || currentStatus === ReportStatus.DISMISSED) {
      throw new ReportAlreadyResolvedError();
    }

    if (currentStatus === ReportStatus.PENDING_VERIFICATION) {
      throw new ReportNotVerifiedError();
    }

    // Update report status
    await entity.update({
      status: ReportStatus.RESOLVED,
      reviewer_id: reviewerId,
      reviewer_notes: notes,
      reviewer_timestamp: new Date(),
    });

    // Create escalation record (audit trail)
    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.RESOLVED,
      reviewerId,
      reviewerRole: 'owner',
      decision: 'resolved',
      notes,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportResolved', { report, reviewerId });
    this.emit(MODERATION_BUS_EVENTS.REPORT_RESOLVED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reviewerId,
    });

    return report;
  }

  /**
   * Dismisses a report. Because dismissals by calendar owners auto-escalate to admin,
   * this transitions the report to escalated status with escalation_type: automatic.
   *
   * @param reportId - Report UUID
   * @param reviewerId - Account UUID of the calendar owner who dismissed
   * @param notes - Dismissal notes
   * @returns The escalated Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   * @throws ReportNotVerifiedError if the reporter has not yet verified the report
   */
  async dismissReport(reportId: string, reviewerId: string, notes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;
    if (currentStatus === ReportStatus.RESOLVED || currentStatus === ReportStatus.DISMISSED) {
      throw new ReportAlreadyResolvedError();
    }

    if (currentStatus === ReportStatus.PENDING_VERIFICATION) {
      throw new ReportNotVerifiedError();
    }

    // Auto-escalate: dismissals become escalations to admin
    await entity.update({
      status: ReportStatus.ESCALATED,
      escalation_type: 'automatic' as EscalationType,
      reviewer_id: reviewerId,
      reviewer_notes: notes,
      reviewer_timestamp: new Date(),
    });

    // Create escalation record
    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.ESCALATED,
      reviewerId,
      reviewerRole: 'owner',
      decision: 'dismissed',
      notes,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportEscalated', { report, reason: notes });
    this.emit(MODERATION_BUS_EVENTS.REPORT_ESCALATED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reason: notes,
    });

    return report;
  }

  /**
   * Manually escalates a report to admin review.
   *
   * @param reportId - Report UUID
   * @param reason - Reason for manual escalation
   * @returns The escalated Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async escalateReport(reportId: string, reason: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;
    if (currentStatus === ReportStatus.RESOLVED || currentStatus === ReportStatus.DISMISSED) {
      throw new ReportAlreadyResolvedError();
    }

    await entity.update({
      status: ReportStatus.ESCALATED,
      escalation_type: 'manual' as EscalationType,
    });

    // Create escalation record
    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.ESCALATED,
      reviewerRole: 'system',
      decision: 'escalated',
      notes: reason,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportEscalated', { report, reason });
    this.emit(MODERATION_BUS_EVENTS.REPORT_ESCALATED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reason,
    });

    return report;
  }

  /**
   * Resolves a report as an admin, recording the admin as reviewer.
   * Creates an escalation record with reviewer_role 'admin'.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Resolution notes
   * @returns The resolved Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async adminResolveReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;
    if (currentStatus === ReportStatus.RESOLVED || currentStatus === ReportStatus.DISMISSED) {
      throw new ReportAlreadyResolvedError();
    }

    await entity.update({
      status: ReportStatus.RESOLVED,
      reviewer_id: adminId,
      reviewer_notes: notes,
      reviewer_timestamp: new Date(),
    });

    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.RESOLVED,
      reviewerId: adminId,
      reviewerRole: 'admin',
      decision: 'resolved',
      notes,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportResolved', { report, reviewerId: adminId });
    this.emit(MODERATION_BUS_EVENTS.REPORT_RESOLVED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reviewerId: adminId,
    });

    return report;
  }

  /**
   * Dismisses a report as an admin. This is a final decision -
   * no further escalation is possible. Sets status to 'dismissed'.
   * Creates an escalation record with reviewer_role 'admin' and
   * decision 'dismissed'.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Dismissal notes
   * @returns The dismissed Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async adminDismissReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;
    if (currentStatus === ReportStatus.RESOLVED || currentStatus === ReportStatus.DISMISSED) {
      throw new ReportAlreadyResolvedError();
    }

    await entity.update({
      status: ReportStatus.DISMISSED,
      reviewer_id: adminId,
      reviewer_notes: notes,
      reviewer_timestamp: new Date(),
    });

    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.DISMISSED,
      reviewerId: adminId,
      reviewerRole: 'admin',
      decision: 'dismissed',
      notes,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportDismissed', { report, reviewerId: adminId });
    // DISMISSED is semantically equivalent to RESOLVED for inbox-cleanup
    // purposes — emit REPORT_RESOLVED so the notifications handler closes
    // prior Flag / ReportEscalated recipient rows. dismissForObject is
    // idempotent on `WHERE dismissed_at IS NULL`, so any future over-
    // emission of REPORT_RESOLVED from another terminal path is harmless.
    this.emit(MODERATION_BUS_EVENTS.REPORT_RESOLVED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reviewerId: adminId,
    });

    return report;
  }

  /**
   * Overrides the current status of a report as an admin, setting it
   * to 'resolved' regardless of its current state. This allows admins
   * to reverse owner decisions or act on reports in any status.
   * Creates an escalation record with reviewer_role 'admin' and
   * decision 'override'.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Override notes
   * @returns The overridden Report
   * @throws ReportNotFoundError if report not found
   */
  async adminOverrideReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      throw new ReportNotFoundError();
    }

    const currentStatus = entity.status as ReportStatus;

    await entity.update({
      status: ReportStatus.RESOLVED,
      reviewer_id: adminId,
      reviewer_notes: notes,
      reviewer_timestamp: new Date(),
    });

    const escalationRecord = ReportEscalationEntity.fromModel({
      reportId,
      fromStatus: currentStatus,
      toStatus: ReportStatus.RESOLVED,
      reviewerId: adminId,
      reviewerRole: 'admin',
      decision: 'override',
      notes,
    });
    await escalationRecord.save();

    const report = entity.toModel();

    this.emit('reportOverridden', { report, reviewerId: adminId });
    // Admin override always terminates with status=RESOLVED — emit the
    // bus event so the notifications handler closes prior Flag /
    // ReportEscalated recipient rows. See `adminDismissReport` for the
    // idempotency note covering future over-emission.
    this.emit(MODERATION_BUS_EVENTS.REPORT_RESOLVED, {
      reportId: report.id,
      eventId: report.eventId,
      calendarId: report.calendarId,
      reviewerId: adminId,
    });

    return report;
  }

  /**
   * Checks whether a reporter has already reported a specific event.
   *
   * @param eventId - Event UUID
   * @param reporterIdentifier - Email hash or account ID
   * @returns True if a report already exists for this reporter and event
   */
  async hasReporterAlreadyReported(eventId: string, reporterIdentifier: string): Promise<boolean> {
    const existing = await EventReporterEntity.findOne({
      where: {
        event_id: eventId,
        reporter_identifier: reporterIdentifier,
      },
    });
    return existing !== null;
  }

  /**
   * Checks whether an email hash has exceeded the per-email rate limit
   * for report submissions within the configured time window.
   *
   * @param emailHash - HMAC-SHA256 hash of the reporter email
   * @returns True if the email has exceeded the rate limit
   */
  async hasExceededEmailRateLimit(emailHash: string): Promise<boolean> {
    const windowMs = config.get<number>('rateLimit.moderation.byEmail.windowMs');
    const maxReports = config.get<number>('rateLimit.moderation.byEmail.max');

    const windowStart = new Date(Date.now() - windowMs);

    const recentCount = await ReportEntity.count({
      where: {
        reporter_email_hash: emailHash,
        created_at: {
          [Op.gte]: windowStart,
        },
      },
    });

    return recentCount >= maxReports;
  }

  /**
   * Retrieves current moderation settings from the Configuration domain.
   * Returns defaults for any settings not explicitly configured.
   *
   * @returns Current moderation settings with defaults applied
   */
  async getModerationSettings(): Promise<ModerationSettings> {
    if (!this.configurationInterface) {
      throw new Error('ConfigurationInterface is required for getModerationSettings');
    }

    const autoEscalation = await this.configurationInterface.getSetting('moderation.autoEscalationHours');
    const adminReportEscalation = await this.configurationInterface.getSetting('moderation.adminReportEscalationHours');
    const reminderBefore = await this.configurationInterface.getSetting('moderation.reminderBeforeEscalationHours');
    const ipHashRetention = await this.configurationInterface.getSetting('moderation.ipHashRetentionDays');
    const ipSubnetRetention = await this.configurationInterface.getSetting('moderation.ipSubnetRetentionDays');

    return {
      autoEscalationHours: autoEscalation
        ? parseFloat(autoEscalation)
        : MODERATION_SETTING_DEFAULTS['moderation.autoEscalationHours'],
      adminReportEscalationHours: adminReportEscalation
        ? parseFloat(adminReportEscalation)
        : MODERATION_SETTING_DEFAULTS['moderation.adminReportEscalationHours'],
      reminderBeforeEscalationHours: reminderBefore
        ? parseFloat(reminderBefore)
        : MODERATION_SETTING_DEFAULTS['moderation.reminderBeforeEscalationHours'],
      ipHashRetentionDays: ipHashRetention
        ? parseFloat(ipHashRetention)
        : MODERATION_SETTING_DEFAULTS['moderation.ipHashRetentionDays'],
      ipSubnetRetentionDays: ipSubnetRetention
        ? parseFloat(ipSubnetRetention)
        : MODERATION_SETTING_DEFAULTS['moderation.ipSubnetRetentionDays'],
    };
  }


  /**
   * Updates moderation settings via the Configuration domain.
   * Supports partial updates - only provided keys are updated.
   * Returns the complete settings after update with defaults for unchanged values.
   *
   * @param updates - Partial settings object with values to update
   * @returns Updated moderation settings
   */
  async updateModerationSettings(updates: Partial<ModerationSettings>): Promise<ModerationSettings> {
    if (!this.configurationInterface) {
      throw new Error('ConfigurationInterface is required for updateModerationSettings');
    }

    if (updates.autoEscalationHours !== undefined) {
      await this.configurationInterface.setSetting(
        'moderation.autoEscalationHours',
        String(updates.autoEscalationHours),
      );
    }

    if (updates.adminReportEscalationHours !== undefined) {
      await this.configurationInterface.setSetting(
        'moderation.adminReportEscalationHours',
        String(updates.adminReportEscalationHours),
      );
    }

    if (updates.reminderBeforeEscalationHours !== undefined) {
      await this.configurationInterface.setSetting(
        'moderation.reminderBeforeEscalationHours',
        String(updates.reminderBeforeEscalationHours),
      );
    }

    if (updates.ipHashRetentionDays !== undefined) {
      await this.configurationInterface.setSetting(
        'moderation.ipHashRetentionDays',
        String(updates.ipHashRetentionDays),
      );
    }

    if (updates.ipSubnetRetentionDays !== undefined) {
      await this.configurationInterface.setSetting(
        'moderation.ipSubnetRetentionDays',
        String(updates.ipSubnetRetentionDays),
      );
    }

    return this.getModerationSettings();
  }

  /**
   * Checks if an event has exceeded the auto-escalation threshold and automatically
   * escalates pending reports if the threshold is met.
   *
   * The auto-escalation threshold is configurable via the Configuration domain
   * ('moderation.autoEscalationThreshold'). A threshold of 0 disables auto-escalation.
   *
   * Only reports in 'submitted' status are eligible for auto-escalation.
   * Already escalated, resolved, or dismissed reports are not affected.
   *
   * @param eventId - Event UUID to check
   * @returns Count of reports that were auto-escalated (0 if disabled or threshold not met)
   */
  async checkAutoEscalation(eventId: string): Promise<number> {
    if (!this.configurationInterface) {
      throw new Error('ConfigurationInterface is required for checkAutoEscalation');
    }

    // Get the auto-escalation threshold from configuration
    const thresholdSetting = await this.configurationInterface.getSetting('moderation.autoEscalationThreshold');
    const threshold = thresholdSetting
      ? parseInt(thresholdSetting, 10)
      : MODERATION_SETTING_DEFAULTS['moderation.autoEscalationThreshold'];

    // If threshold is 0, auto-escalation is disabled
    if (threshold === 0) {
      return 0;
    }

    // Count total reports for this event
    const totalReports = await ReportEntity.count({
      where: { event_id: eventId },
    });

    // If total reports haven't reached the threshold, do nothing
    if (totalReports < threshold) {
      return 0;
    }

    // Get all submitted reports, the only status that can be escalated
    const reportsToEscalate = await ReportEntity.findAll({
      where: {
        event_id: eventId,
        status: ReportStatus.SUBMITTED,
      },
    });

    // If no reports to escalate, return 0
    if (reportsToEscalate.length === 0) {
      return 0;
    }

    // Escalate each report
    let escalatedCount = 0;
    for (const entity of reportsToEscalate) {
      const currentStatus = entity.status as ReportStatus;

      // Update report status to escalated
      await entity.update({
        status: ReportStatus.ESCALATED,
        escalation_type: 'automatic' as EscalationType,
      });

      // Create escalation record for audit trail
      const escalationRecord = ReportEscalationEntity.fromModel({
        reportId: entity.id,
        fromStatus: currentStatus,
        toStatus: ReportStatus.ESCALATED,
        reviewerRole: 'system',
        decision: 'auto-escalated',
        notes: `Automatically escalated: event exceeded report threshold of ${threshold}`,
      });
      await escalationRecord.save();

      // Emit domain event
      const report = entity.toModel();
      const reason = `Auto-escalated: event exceeded report threshold of ${threshold}`;
      this.emit('reportEscalated', {
        report,
        reason,
      });
      this.emit(MODERATION_BUS_EVENTS.REPORT_ESCALATED, {
        reportId: report.id,
        eventId: report.eventId,
        calendarId: report.calendarId,
        reason,
      });

      escalatedCount++;
    }

    return escalatedCount;
  }

  /**
   * Blocks an instance from federating with this instance.
   *
   * Stores the registrable domain of the entered host (per the Public Suffix
   * List, private section included), not the host itself, so blocking
   * `a1.evil.example` blocks `evil.example` and every host below it, while
   * `alice.github.io` stays apart from `bob.github.io`. The returned model
   * carries the stored domain.
   *
   * @param domain - Domain name to block, as the admin entered it
   * @param reason - Reason for blocking
   * @param adminAccountId - Admin account ID who initiated the block
   * @returns The created BlockedInstance domain model
   * @throws InvalidDomainError if the domain has an empty label, has no
   *   registrable domain (a bare public suffix such as `co.uk` or
   *   `github.io`), or shares this instance's own registrable domain
   * @throws InstanceAlreadyBlockedError if the domain is already covered by
   *   a block, including a legacy row on a parent domain
   */
  async blockInstance(domain: string, reason: string, adminAccountId: string): Promise<BlockedInstance> {
    const host = normalizeInstanceHost(domain);

    if (host.split('.').some((label) => label === '')) {
      throw new InvalidDomainError('Domain must not contain an empty label');
    }

    if (instanceRegistrableDomain(host) === null) {
      throw new InvalidDomainError('Domain must not be a public suffix');
    }

    const key = instanceDomainKey(host);
    const ownHost = instanceHostFromOrigin(`https://${config.get<string>('domain')}`);
    if (key === instanceDomainKey(ownHost)) {
      throw new InvalidDomainError('Domain must not be this instance\'s own domain');
    }

    if (await this.isInstanceBlocked(key)) {
      throw new InstanceAlreadyBlockedError();
    }

    const blockedInstance = new BlockedInstance();
    blockedInstance.domain = key;
    blockedInstance.reason = reason;
    blockedInstance.blockedAt = new Date();
    blockedInstance.blockedBy = adminAccountId;

    const entity = BlockedInstanceEntity.fromModel(blockedInstance);
    const saved = await entity.save();

    return saved.toModel();
  }

  /**
   * Unblocks an instance, allowing it to federate again.
   * Silent if the domain was not blocked (idempotent operation).
   *
   * Removes the row named `domain` exactly; it is not reduced to a
   * registrable domain, so a legacy row stored under a subdomain stays
   * removable by its own name.
   *
   * @param domain - Stored domain of the block to remove
   */
  async unblockInstance(domain: string): Promise<void> {
    await BlockedInstanceEntity.destroy({
      where: { domain },
    });
  }

  /**
   * Lists all blocked instances, sorted by blocked_at DESC.
   *
   * @returns Array of BlockedInstance domain models
   */
  async listBlockedInstances(): Promise<BlockedInstance[]> {
    const entities = await BlockedInstanceEntity.findAll({
      order: [['blocked_at', 'DESC']],
    });

    return entities.map((entity) => entity.toModel());
  }

  /**
   * Checks if an instance is blocked: true when the host or any parent
   * domain down to its ICANN registrable domain has a block row. Stopping at
   * the ICANN boundary keeps legacy rows on a private-section suffix (such as
   * `github.io`) matching their tenants.
   *
   * @param host - Hostname of the instance to check
   * @returns True if the host is covered by a block
   */
  async isInstanceBlocked(host: string): Promise<boolean> {
    const candidates = instanceBlockLookupHosts(host);
    if (candidates.length === 0) {
      return false;
    }

    const entity = await BlockedInstanceEntity.findOne({
      where: { domain: { [Op.in]: candidates } },
    });

    return entity !== null;
  }

  /**
   * Checks if an email hash is blocked from submitting reports.
   *
   * @param emailHash - The hashed email address to check
   * @returns True if the email is blocked
   */
  async isEmailBlocked(emailHash: string): Promise<boolean> {
    return this.emailBlockingService.isEmailBlocked(emailHash);
  }

  /**
   * Blocks a reporter email address from submitting reports.
   *
   * @param email - The reporter's email address (will be hashed)
   * @param adminAccount - The admin account performing the block
   * @param reason - Reason for blocking the reporter
   * @returns The created BlockedReporter domain model
   */
  async blockReporter(email: string, adminAccount: Account, reason: string): Promise<BlockedReporter> {
    return this.emailBlockingService.blockReporter(email, adminAccount, reason);
  }

  /**
   * Unblocks a reporter email address.
   * Silent if the email was not blocked (idempotent operation).
   *
   * @param emailHash - The hashed email address to unblock
   */
  async unblockReporter(emailHash: string): Promise<void> {
    return this.emailBlockingService.unblockReporter(emailHash);
  }

  /**
   * Lists all blocked reporters, sorted by creation date DESC.
   *
   * @returns Array of BlockedReporter domain models
   */
  async listBlockedReporters(): Promise<BlockedReporter[]> {
    return this.emailBlockingService.listBlockedReporters();
  }

  /**
   * Forwards a report to a remote calendar owner via ActivityPub.
   * Sends a Flag activity to the remote instance's inbox.
   *
   * @param reportId - Report UUID to forward
   * @param targetActorUri - Actor URI of the remote calendar owner
   * @throws ReportNotFoundError if report not found
   */
  async forwardReport(reportId: string, targetActorUri: string): Promise<void> {
    if (!this.activityPubInterface) {
      throw new Error('ActivityPubInterface is required for forwardReport');
    }
    if (!this.calendarInterface) {
      throw new Error('CalendarInterface is required for forwardReport');
    }
    if (!validateActorUriProtocol(targetActorUri)) {
      throw new Error(`Invalid targetActorUri scheme: ${targetActorUri}`);
    }
    // Get the report
    const report = await this.getReportById(reportId);
    if (!report) {
      throw new ReportNotFoundError();
    }
    // Get the event being reported
    const event = await this.calendarInterface.getEventById(report.eventId);
    if (!event) {
      throw new EventNotFoundError();
    }

    // Resolve the signing calendar.
    //
    // Two paths share this method:
    //
    // 1. Legacy local-event report: `report.calendarId` is set, signing
    //    happens via the calendar that owns the reported event.
    //
    // 2. Admin report against a remote event:
    //    `report.calendarId` is null because the event is remote on this
    //    instance. There is no owning local calendar to sign as. Instead,
    //    we resolve the admin's primary owned calendar and use it as the
    //    federation courier — both as the Flag's `actor` field and as the
    //    HTTP-signing identity. This preserves the actor/signer match
    //    invariant required by ActivityPub HTTP signatures: the activity
    //    `actor` and the Signature `keyId` resolve to the same calendar
    //    actor key.
    let signingCalendar;
    if (report.calendarId !== null) {
      signingCalendar = await this.calendarInterface.getCalendar(report.calendarId);
      if (!signingCalendar) {
        throw new Error('Calendar not found for report');
      }
    }
    else {
      if (!this.accountsInterface) {
        throw new Error('AccountsInterface is required to forward remote-event reports');
      }
      if (!report.adminId) {
        throw new NoSigningCalendarError();
      }
      const adminAccount = await this.accountsInterface.getAccountById(report.adminId);
      if (!adminAccount) {
        throw new NoSigningCalendarError();
      }
      const primaryCalendar = await this.calendarInterface.getPrimaryCalendarForUser(adminAccount);
      if (!primaryCalendar) {
        throw new NoSigningCalendarError();
      }
      signingCalendar = primaryCalendar;
    }

    // Hand the report to the ActivityPub domain in Pavillion's own terms —
    // the report, the event it is about, and who it is for. Everything
    // protocol-shaped is decided there: the Flag itself, the IRI minted for
    // it, which IRI names the reported event, and which actor it is
    // attributed to. Moderation records only the IRI it went out under.
    const forwardedFlagId = await this.activityPubInterface.publishFlag(
      signingCalendar,
      report,
      event,
      targetActorUri,
    );
    // Update the report entity with forwarding metadata
    const reportEntity = await ReportEntity.findByPk(reportId);
    if (reportEntity) {
      await reportEntity.update({
        forwarded_report_id: forwardedFlagId,
        forward_status: ForwardStatus.PENDING,
        forwarded_to_actor_uri: targetActorUri,
      });
    }
    // Emit domain event for tracking
    this.emit('reportForwarded', {
      report,
      targetActorUri,
    });
  }
  /**
   * Collects validation errors for an inbound federated report.
   *
   * Shares the description length invariant with {@link validateReportFields}
   * (same `MAX_DESCRIPTION_LENGTH`), and deliberately diverges on two points
   * because the inputs are ActivityPub wire values rather than form fields:
   *
   * - **Empty description is allowed.** A `Flag` legitimately carries no
   *   `content`; the category alone is the report. Requiring text here would
   *   reject well-formed reports from other implementations.
   * - **No eventId format check.** The caller resolves the event by ID before
   *   this runs, so existence — not UUID shape — is the real invariant, and
   *   the id was parsed out of an object IRI rather than submitted directly.
   *
   * `private` on purpose, unlike the sibling validators on this service, and
   * not an oversight. A caller outside the service can reach this validator's
   * rules only by calling {@link receiveRemoteReport}, which always runs it
   * first — there is nothing a direct call would let a caller do except run
   * the checks without the write they guard. (The siblings are public because
   * validation for the locally-submitted paths is aggregated across several
   * calls before responding; `validateAdminActionFields` is invoked from
   * `admin-report-routes` for exactly that reason.) Its boundary conditions
   * are pinned through `receiveRemoteReport` rather than by calling it
   * directly, which also keeps those tests behavioral.
   *
   * @param data - Remote report data from the inbound Flag
   * @returns Array of validation error messages (empty if valid)
   */
  private validateRemoteReportFields(data: ReceiveRemoteReportData): string[] {
    const errors: string[] = [];

    // The per-(event, instance) cap is keyed on this field: an empty value
    // would pool every such report into one shared bucket.
    if (typeof data.forwardedFromInstance !== 'string' || data.forwardedFromInstance.length === 0) {
      errors.push('Forwarding instance is required');
    }

    if (!data.category) {
      errors.push('Category is required');
    }
    else if (!VALID_CATEGORIES.includes(data.category)) {
      errors.push(`Invalid category. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
    }

    if (typeof data.description !== 'string') {
      errors.push('Description must be a string');
    }
    else if (data.description.trim().length > MAX_DESCRIPTION_LENGTH) {
      errors.push(`Description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`);
    }

    return errors;
  }

  /**
   * Reports whether a remote instance has hit its cap on federated reports
   * about a single event within the configured window.
   *
   * Keyed on `(eventId, instanceDomainKey(forwardedFromInstance))` rather
   * than on the delivery endpoint: the inbox route's per-actor and
   * per-calendar limiters bound how fast a sender may talk to one inbox, but
   * neither bounds how many reports accumulate against one target event.
   * Keying on the registrable domain, not the raw host, stops a peer from
   * minting a fresh budget per subdomain.
   *
   * @param eventId - The reported event's UUID
   * @param instance - The reporting instance's host
   * @returns True when the instance has reached the cap for this event
   */
  async hasExceededFederatedReportLimit(eventId: string, instance: string): Promise<boolean> {
    const windowMs = config.get<number>('rateLimit.moderation.federatedReportByInstance.windowMs');
    const maxReports = config.get<number>('rateLimit.moderation.federatedReportByInstance.max');

    const windowStart = new Date(Date.now() - windowMs);

    const recentReports = await ReportEntity.findAll({
      attributes: ['forwarded_from_instance'],
      where: {
        event_id: eventId,
        reporter_type: 'federation',
        created_at: {
          [Op.gte]: windowStart,
        },
      },
    });

    // The "same instance" comparison runs here, not in SQL, on purpose: the
    // set is one event's federation reports in one window, so it stays small;
    // instanceDomainKey is the single definition of "same instance", which
    // also counts rows stored before hosts were normalized (a trailing dot);
    // and a SQL LIKE form would need dialect-specific escaping.
    const key = instanceDomainKey(instance);
    const recentCount = recentReports.filter(
      (r) => r.forwarded_from_instance !== null && instanceDomainKey(r.forwarded_from_instance) === key,
    ).length;

    return recentCount >= maxReports;
  }

  /**
   * Receives a remote report forwarded from another federated instance.
   * Creates a Report with reporterType='federation'.
   *
   * This is an unauthenticated-by-relationship write path into a calendar
   * owner's moderation queue: any instance this one has not blocked may reach
   * it, with no follow relationship in either direction. The two abuse
   * controls the local report paths enforce therefore apply here as well —
   * field validation (bounding what a single report may contain) and a
   * per-(event, instance) window cap (bounding how many of them there can be).
   * Both are enforced at the service layer rather than only at the inbox
   * schema, so every caller of this method inherits them.
   *
   * A suppressed report is dropped, not persisted in any form: recording
   * suppressions would put a second write path into the very table the cap
   * exists to bound. On the ActivityPub path the `ap_inbox` row (DEC-013) is
   * the durable record that the Flag arrived and was authenticated.
   *
   * The cap holds under concurrent delivery within one process only: the
   * count-and-save is serialized by an in-process keyed lock, not by the
   * database, so a multi-process deployment needs a database-side guard.
   *
   * @param data - Remote report data including source instance information
   * @returns The created Report domain model
   * @throws EventNotFoundError if the event does not exist
   * @throws ReportValidationError if the report fields are invalid
   * @throws FederatedReportRateLimitError if the instance has hit its cap for this event
   */
  async receiveRemoteReport(data: ReceiveRemoteReportData): Promise<Report> {
    if (!this.calendarInterface) {
      throw new Error('CalendarInterface is required for receiveRemoteReport');
    }
    const validationErrors = this.validateRemoteReportFields(data);
    if (validationErrors.length > 0) {
      throw new ReportValidationError(validationErrors);
    }
    // Look up the event to get calendarId
    const event = await this.calendarInterface.getEventById(data.eventId);
    if (!event || !event.calendarId) {
      throw new EventNotFoundError();
    }
    // Throttle before writing: a remote instance mints its own activity ids,
    // so nothing about the Flag itself bounds how many it can send.
    //
    // The count and the save run under a per-(event, instance) lock because
    // inbox handlers dispatch concurrently on PostgreSQL: without it a burst
    // of Flags all read the count before any insert lands. The lock is
    // in-process only — it does not hold across multiple server processes —
    // and its key must change in lockstep with the count's comparison in
    // hasExceededFederatedReportLimit (both use instanceDomainKey), or the
    // two stop guarding the same bucket.
    const lockKey = `${data.eventId}|${instanceDomainKey(data.forwardedFromInstance)}`;
    const createdReport = await withKeyedLock(lockKey, async () => {
      if (await this.hasExceededFederatedReportLimit(data.eventId, data.forwardedFromInstance)) {
        logger.warn(
          { eventId: data.eventId, instance: data.forwardedFromInstance },
          '[MODERATION] Suppressed federated report: per-instance cap reached for this event',
        );
        throw new FederatedReportRateLimitError();
      }
      // Create the report with federation reporter type
      const report = new Report();
      report.eventId = data.eventId;
      report.calendarId = event.calendarId;
      report.category = data.category;
      report.description = data.description;
      report.reporterType = 'federation' as ReporterType;
      report.status = ReportStatus.SUBMITTED;
      report.forwardedFromInstance = data.forwardedFromInstance;
      report.forwardedReportId = data.forwardedReportId;
      // Persist the report
      const entity = ReportEntity.fromModel(report);
      const saved = await entity.save();
      return saved.toModel();
    });

    // Run pattern detection for federation reports
    await this.detectAndSetPatternFlagsForFederation(createdReport);
    // Emit domain event for notification
    this.emit('reportReceived', { report: createdReport });
    // Emit cross-domain bus event for notifications. Federated reports
    // share the same recordActivity verb (`Flag`) as local reports; the
    // `origin` field discriminates downstream.
    // The federated actor URI is forwarded so the Flag anonymizer can
    // derive the reporting instance's `https://<host>` display URL.
    // The URI itself is never stored on the notification activity row.
    this.emit(MODERATION_BUS_EVENTS.REPORT_FLAGGED, {
      reportId: createdReport.id,
      eventId: createdReport.eventId,
      calendarId: createdReport.calendarId,
      origin: 'federated',
      actorUri: data.actorUri,
    });
    return createdReport;
  }

  /**
   * Checks the acknowledgment status of a forwarded report.
   * Returns the forward_status field which tracks whether the remote
   * instance has acknowledged receipt of the forwarded Flag activity.
   *
   * @param reportId - Report UUID
   * @returns {ForwardStatus | null} Forward status enum value, or null if not found or not forwarded
   */
  async checkForwardStatus(reportId: string): Promise<ForwardStatus | null> {
    const entity = await ReportEntity.findByPk(reportId);
    if (!entity) {
      return null;
    }
    return (entity.forward_status as ForwardStatus) ?? null;
  }

  /**
   * Acknowledges a forwarded report by updating its forward_status to ForwardStatus.ACKNOWLEDGED.
   * Used when a remote instance sends an Accept activity for a Flag we forwarded.
   * Validates that the sender's hostname matches the instance the report was forwarded to.
   *
   * @param forwardedReportId - The forwarded_report_id (Flag activity ID) to look up
   * @param senderActorUri - The actor URI of the Accept activity sender
   * @returns True if a report was found and updated, false if validation fails or no matching report exists
   */
  async acknowledgeForwardedReport(forwardedReportId: string, senderActorUri: string): Promise<boolean> {
    // Format validation: forwardedReportId must be a valid URI
    if (!forwardedReportId) {
      return false;
    }
    try {
      const parsedUrl = new URL(forwardedReportId);
      if (parsedUrl.protocol !== 'https:') {
        return false;
      }
    }
    catch {
      return false;
    }

    const entity = await ReportEntity.findOne({
      where: { forwarded_report_id: forwardedReportId },
    });
    if (!entity) {
      return false;
    }

    // Sender validation: the sender must be from the same instance the report was forwarded to
    if (!entity.forwarded_to_actor_uri) {
      logger.warn({ reportId: entity.id }, 'Cannot validate Accept sender: forwarded_to_actor_uri is null');
      return false;
    }

    if (!validateActorUriProtocol(senderActorUri)) {
      return false;
    }

    try {
      const targetHostname = new URL(entity.forwarded_to_actor_uri).hostname;
      const senderHostname = new URL(senderActorUri).hostname;
      if (targetHostname !== senderHostname) {
        logger.warn({ reportId: entity.id, targetHostname, senderHostname }, 'Accept sender hostname mismatch');
        return false;
      }
    }
    catch {
      logger.warn({ reportId: entity.id }, 'Invalid URI in sender validation');
      return false;
    }
    // Idempotency: if already acknowledged, return true without updating
    if (entity.forward_status === ForwardStatus.ACKNOWLEDGED) {
      return true;
    }

    await entity.update({ forward_status: ForwardStatus.ACKNOWLEDGED });
    return true;
  }

  /**
   * Hashes an email address using HMAC-SHA256 with a server-side secret
   * for anonymous reporter tracking. Uses HMAC to prevent rainbow table
   * attacks against the low-entropy email address space.
   *
   * @param email - Email address to hash
   * @returns Hex-encoded HMAC-SHA256 hash of the lowercase email
   */
  hashEmail(email: string): string {
    const secret = config.get<string>('moderation.emailHashSecret');
    return createHmac('sha256', secret)
      .update(email.toLowerCase().trim())
      .digest('hex');
  }

  /**
   * Generates a cryptographically random verification token.
   *
   * @returns Hex-encoded random token
   */
  private generateVerificationToken(): string {
    return randomBytes(32).toString('hex');
  }

  /**
   * Creates a token expiration date set to VERIFICATION_TOKEN_EXPIRY_HOURS from now.
   *
   * @returns Date object representing the expiration time
   */
  private createTokenExpiration(): Date {
    const expiration = new Date();
    expiration.setHours(expiration.getHours() + VERIFICATION_TOKEN_EXPIRY_HOURS);
    return expiration;
  }

  /**
   * Emits a domain event on the event bus if available.
   *
   * @param event - Event name
   * @param payload - Event payload
   */
  /**
   * Detects abuse patterns and sets flags on a report.
   * Runs source flooding and event targeting detection.
   * Does not fail report creation if pattern detection errors.
   *
   * @param report - The report to analyze
   */
  private async detectAndSetPatternFlags(report: Report): Promise<void> {
    try {
      // Detect source flooding pattern
      const floodingResult = await this.patternDetectionService.detectSourceFlooding(report.id);
      if (floodingResult && floodingResult.severity === 'high') {
        report.hasSourceFloodingPattern = true;
        await ReportEntity.update(
          { has_source_flooding_pattern: true },
          { where: { id: report.id } },
        );
      }

      // Detect event targeting pattern
      const targetingResult = await this.patternDetectionService.detectEventTargeting(report.eventId);
      if (targetingResult && targetingResult.severity === 'high') {
        report.hasEventTargetingPattern = true;
        await ReportEntity.update(
          { has_event_targeting_pattern: true },
          { where: { id: report.id } },
        );
      }
    }
    catch {
      // Silently handle errors - pattern detection should not fail report creation
    }
  }

  /**
   * Detects patterns for federation reports and sets flags.
   * Runs event targeting and instance pattern detection.
   * Does not fail report creation if pattern detection errors.
   *
   * @param report - The federation report to analyze
   */
  private async detectAndSetPatternFlagsForFederation(report: Report): Promise<void> {
    try {
      // Detect event targeting pattern
      const targetingResult = await this.patternDetectionService.detectEventTargeting(report.eventId);
      if (targetingResult && targetingResult.severity === 'high') {
        report.hasEventTargetingPattern = true;
        await ReportEntity.update(
          { has_event_targeting_pattern: true },
          { where: { id: report.id } },
        );
      }

      // Detect instance pattern (only for federation reports)
      if (report.forwardedFromInstance) {
        const instanceResult = await this.patternDetectionService.detectInstancePatterns(report.forwardedFromInstance);
        if (instanceResult && instanceResult.severity === 'high') {
          report.hasInstancePattern = true;
          await ReportEntity.update(
            { has_instance_pattern: true },
            { where: { id: report.id } },
          );
        }
      }
    }
    catch {
      // Silently handle errors - pattern detection should not fail report creation
    }
  }

  private emit(event: string, payload: Record<string, any>): void {
    if (this.eventBus) {
      this.eventBus.emit(event, payload);
    }
  }
}

export default ModerationService;
export { VALID_ADMIN_ACTIONS };
export type { CreateReportData, CreateReportForEventData, CreateAdminReportData, ReceiveRemoteReportData, ReportFilters, PaginatedReports, EscalationRecord, ModerationSettings };
