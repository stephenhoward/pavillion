import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Report } from '@/common/model/report';
import { BlockedInstance } from '@/common/model/blocked_instance';
import { BlockedReporter } from '@/common/model/blocked_reporter';
import { CalendarEvent } from '@/common/model/events';
import { BlockedActor } from '@/common/model/follow';
import ModerationService from '../service/moderation';
import AnalyticsService from '../service/analytics';
import type { CreateReportData, CreateReportForEventData, CreateAdminReportData, ReportFilters, PaginatedReports, EscalationRecord, ModerationSettings, ReceiveRemoteReportData } from '../service/moderation';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import EmailInterface from '@/server/email/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import ActivityPubInterface, { type BlockedActorListResult } from '@/server/activitypub/interface';

/**
 * Moderation domain interface for cross-domain communication.
 *
 * Provides a clean facade over ModerationService for other domains
 * to interact with the moderation system without depending on
 * internal implementation details.
 */
export default class ModerationInterface {
  private moderationService: ModerationService;
  private analyticsService: AnalyticsService;
  private calendarInterface: CalendarInterface;
  private accountsInterface: AccountsInterface;
  private emailInterface: EmailInterface;
  private configurationInterface: ConfigurationInterface;
  /**
   * Late-bound: the ActivityPub domain is constructed AFTER moderation
   * (its inbox needs ModerationInterface for instance blocking), so this is
   * injected via {@link setActivityPubInterface} once both exist.
   */
  private activityPubInterface?: ActivityPubInterface;

  constructor(
    eventBus: EventEmitter,
    calendarInterface: CalendarInterface,
    accountsInterface: AccountsInterface,
    emailInterface: EmailInterface,
    configurationInterface: ConfigurationInterface,
    activityPubInterface?: ActivityPubInterface,
  ) {
    this.calendarInterface = calendarInterface;
    this.accountsInterface = accountsInterface;
    this.emailInterface = emailInterface;
    this.configurationInterface = configurationInterface;
    this.activityPubInterface = activityPubInterface;
    this.moderationService = new ModerationService(
      eventBus,
      calendarInterface,
      configurationInterface,
      activityPubInterface,
      accountsInterface,
    );
    this.analyticsService = new AnalyticsService();
  }

  /**
   * Injects the ActivityPub interface after construction.
   *
   * Required because the two domains are mutually dependent: the ActivityPub
   * inbox needs ModerationInterface (instance blocking, inbound Flag
   * handling), so moderation is constructed first and cannot receive the
   * ActivityPub interface as a constructor argument. Everything on the
   * outbound federation path — forwarding a report as a Flag, resolving the
   * origin calendar actor to address it to — is unreachable until this runs.
   *
   * @param activityPubInterface - The ActivityPub domain interface
   */
  setActivityPubInterface(activityPubInterface: ActivityPubInterface): void {
    this.activityPubInterface = activityPubInterface;
    this.moderationService.setActivityPubInterface(activityPubInterface);
  }

  /**
   * Returns the underlying ModerationService instance.
   * Used internally by the domain for scheduler initialization.
   *
   * @returns The ModerationService instance
   */
  getModerationService(): ModerationService {
    return this.moderationService;
  }

  /**
   * Returns the AnalyticsService instance.
   * Used by API handlers to retrieve analytics metrics.
   *
   * @returns The AnalyticsService instance
   */
  getAnalyticsService(): AnalyticsService {
    return this.analyticsService;
  }

  /**
   * Creates a new report for an event, resolving the calendarId internally
   * by looking up the event via the calendar domain.
   *
   * @param data - Report creation data (without calendarId)
   * @returns The created Report domain model
   * @throws EventNotFoundError if the event does not exist
   */
  async createReportForEvent(data: CreateReportForEventData): Promise<Report> {
    return this.moderationService.createReportForEvent(data);
  }

  /**
   * Creates a new report against an event.
   *
   * @param data - Report creation data
   * @returns The created Report domain model
   */
  async createReport(data: CreateReportData): Promise<Report> {
    return this.moderationService.createReport(data);
  }

  /**
   * Creates an admin-initiated report for an event.
   * Admin reports skip verification and go directly to submitted status.
   *
   * @param data - Admin report creation data
   * @returns The created Report domain model
   * @throws ReportValidationError if input validation fails
   * @throws EventNotFoundError if the event does not exist
   * @throws DuplicateReportError if admin has already reported this event
   */
  async createAdminReport(data: CreateAdminReportData): Promise<Report> {
    return this.moderationService.createAdminReport(data);
  }

  /**
   * Receives a remote report forwarded from another federated instance.
   * Creates a Report with reporterType='federation'.
   *
   * **The caller owns binding the report to the delivery endpoint.** The
   * report is filed against the calendar that owns `eventId`, and this method
   * takes no parameter describing where the report arrived, so it cannot check
   * that the two agree. A federated report must only be accepted at the inbox
   * of the calendar owning the reported event (the ActivityPub convention that
   * a Flag goes to the object's host); the ActivityPub inbox handler enforces
   * that before calling here. Any future caller must enforce the same
   * relationship for its own transport, or it reopens a path for writing into
   * one calendar's moderation queue by way of another calendar's endpoint.
   *
   * @param data - Remote report data
   * @returns The created Report domain model
   * @throws EventNotFoundError if the event does not exist
   * @throws ReportValidationError if the report fields are invalid
   * @throws FederatedReportRateLimitError if the reporting instance has already
   *   filed the maximum number of reports about this event within the window.
   *   Callers on the inbound federation path should treat this as a policy
   *   outcome, not a processing failure.
   */
  async receiveRemoteReport(data: ReceiveRemoteReportData): Promise<Report> {
    return this.moderationService.receiveRemoteReport(data);
  }

  /**
   * Retrieves a single report by its ID.
   *
   * @param id - Report UUID
   * @returns The Report or null if not found
   */
  async getReportById(id: string): Promise<Report | null> {
    return this.moderationService.getReportById(id);
  }

  /**
   * Retrieves paginated reports for a calendar with optional filters.
   *
   * @param calendarId - Calendar UUID
   * @param filters - Optional status, category, eventId, source, sorting, page, limit filters
   * @returns Paginated list of reports
   */
  async getReportsForCalendar(calendarId: string, filters: ReportFilters = {}): Promise<PaginatedReports> {
    return this.moderationService.getReportsForCalendar(calendarId, filters);
  }

  /**
   * Retrieves all reports for a specific event.
   *
   * @param eventId - Event UUID
   * @returns Array of reports for the event
   */
  async getReportsForEvent(eventId: string): Promise<Report[]> {
    return this.moderationService.getReportsForEvent(eventId);
  }

  /**
   * Returns a map of calendar ID to the number of open reports on that
   * calendar, for the given set of calendar IDs. Calendars with zero
   * open reports are omitted from the map (callers default to 0).
   *
   * Used by the admin calendars listing to decorate rows without
   * exposing Report entities across the domain boundary.
   *
   * @param calendarIds - Calendar UUIDs to count open reports for
   * @returns Map of calendar_id to open report count
   */
  async getOpenReportCountsForCalendars(calendarIds: string[]): Promise<Map<string, number>> {
    return this.moderationService.getOpenReportCountsForCalendars(calendarIds);
  }

  /**
   * Returns the set of calendar IDs that currently have at least one
   * open report. Used by the admin calendars listing to pre-filter
   * when the caller requests only calendars with open moderation
   * activity.
   *
   * @returns Array of calendar UUIDs with at least one open report
   */
  async calendarIdsWithOpenReports(): Promise<string[]> {
    return this.moderationService.calendarIdsWithOpenReports();
  }

  /**
   * Retrieves paginated escalated reports for admin review.
   *
   * @param filters - Optional category, page, limit filters
   * @returns Paginated list of escalated reports
   */
  async getEscalatedReports(filters: ReportFilters = {}): Promise<PaginatedReports> {
    return this.moderationService.getEscalatedReports(filters);
  }

  /**
   * Retrieves paginated admin-relevant reports with optional filters.
   * Returns reports that are either escalated OR admin-initiated.
   *
   * @param filters - Optional status, category, calendarId, source, escalationType, sorting, page, limit filters
   * @returns Paginated list of admin-relevant reports
   */
  async getAdminReports(filters: ReportFilters = {}): Promise<PaginatedReports> {
    return this.moderationService.getAdminReports(filters);
  }

  /**
   * Retrieves a single report by ID for admin review.
   * Unlike getReportForCalendar, this has no calendar scoping.
   *
   * @param reportId - Report UUID
   * @returns The Report
   * @throws ReportNotFoundError if report not found
   */
  async getAdminReport(reportId: string): Promise<Report> {
    return this.moderationService.getAdminReport(reportId);
  }

  /**
   * Retrieves the escalation history for a report.
   *
   * @param reportId - Report UUID
   * @returns Array of escalation records ordered by creation date
   */
  async getEscalationHistory(reportId: string): Promise<EscalationRecord[]> {
    return this.moderationService.getEscalationHistory(reportId);
  }

  /**
   * Updates owner notes on a report.
   *
   * @param reportId - Report UUID
   * @param ownerNotes - Notes from the calendar owner
   * @returns The updated Report
   * @throws ReportNotFoundError if report not found
   */
  async updateReportNotes(reportId: string, ownerNotes: string): Promise<Report> {
    return this.moderationService.updateReportNotes(reportId, ownerNotes);
  }

  /**
   * Verifies a report using its verification token.
   *
   * @param token - Verification token string
   * @returns The verified Report
   * @throws InvalidVerificationTokenError if token is invalid, expired, or already used
   */
  async verifyReport(token: string): Promise<Report> {
    return this.moderationService.verifyReport(token);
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
   */
  async resolveReport(reportId: string, reviewerId: string, notes: string): Promise<Report> {
    return this.moderationService.resolveReport(reportId, reviewerId, notes);
  }

  /**
   * Dismisses a report. Auto-escalates to admin.
   *
   * @param reportId - Report UUID
   * @param reviewerId - Account UUID of the calendar owner who dismissed
   * @param notes - Dismissal notes
   * @returns The escalated Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async dismissReport(reportId: string, reviewerId: string, notes: string): Promise<Report> {
    return this.moderationService.dismissReport(reportId, reviewerId, notes);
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
    return this.moderationService.escalateReport(reportId, reason);
  }

  /**
   * Resolves a report as an admin, recording the admin as reviewer.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Resolution notes
   * @returns The resolved Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async adminResolveReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    return this.moderationService.adminResolveReport(reportId, adminId, notes);
  }

  /**
   * Dismisses a report as an admin. This is a final decision,
   * no further escalation is possible.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Dismissal notes
   * @returns The dismissed Report
   * @throws ReportNotFoundError if report not found
   * @throws ReportAlreadyResolvedError if report is already resolved or dismissed
   */
  async adminDismissReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    return this.moderationService.adminDismissReport(reportId, adminId, notes);
  }

  /**
   * Overrides the current status of a report as an admin,
   * changing status regardless of current state.
   *
   * @param reportId - Report UUID
   * @param adminId - Admin account UUID
   * @param notes - Override notes
   * @returns The overridden Report
   * @throws ReportNotFoundError if report not found
   */
  async adminOverrideReport(reportId: string, adminId: string, notes: string): Promise<Report> {
    return this.moderationService.adminOverrideReport(reportId, adminId, notes);
  }

  /**
   * Checks whether a reporter has already reported a specific event.
   *
   * @param eventId - Event UUID
   * @param reporterIdentifier - Email hash or account ID
   * @returns True if a report already exists for this reporter and event
   */
  async hasReporterAlreadyReported(eventId: string, reporterIdentifier: string): Promise<boolean> {
    return this.moderationService.hasReporterAlreadyReported(eventId, reporterIdentifier);
  }

  /**
   * Checks if a user has permission to review reports for a calendar.
   *
   * @param account - The authenticated account
   * @param calendarId - Calendar UUID
   * @returns True if the user can review reports
   */
  async userCanReviewReports(account: Account, calendarId: string): Promise<boolean> {
    return this.moderationService.userCanReviewReports(account, calendarId);
  }

  /**
   * Retrieves a report by ID, verifying it belongs to the specified calendar.
   *
   * @param reportId - Report UUID
   * @param calendarId - Calendar UUID the report must belong to
   * @returns The Report
   * @throws ReportNotFoundError if report not found or belongs to a different calendar
   */
  async getReportForCalendar(reportId: string, calendarId: string): Promise<Report> {
    return this.moderationService.getReportForCalendar(reportId, calendarId);
  }

  /**
   * Retrieves current moderation settings.
   *
   * @returns Current moderation settings with defaults applied
   */
  async getModerationSettings(): Promise<ModerationSettings> {
    return this.moderationService.getModerationSettings();
  }

  /**
   * Updates moderation settings. Supports partial updates.
   *
   * @param updates - Partial settings to update
   * @returns Updated moderation settings
   */
  async updateModerationSettings(updates: Partial<ModerationSettings>): Promise<ModerationSettings> {
    return this.moderationService.updateModerationSettings(updates);
  }

  /**
   * Blocks an instance from federating with this instance.
   *
   * Stores the registrable domain of the entered host, not the host itself,
   * so the returned model's `domain` may differ from the argument: blocking
   * `a1.evil.example` stores, and blocks, `evil.example` and every host
   * below it.
   *
   * @param domain - Domain name to block, as the admin entered it
   * @param reason - Reason for blocking the instance
   * @param adminAccountId - Admin account UUID performing the block
   * @returns The created BlockedInstance, carrying the stored domain
   * @throws InvalidDomainError if the domain has an empty label, is a bare
   *   public suffix, or shares this instance's own registrable domain
   * @throws InstanceAlreadyBlockedError if the domain is already covered by
   *   a block, including a legacy row on a parent domain
   */
  async blockInstance(domain: string, reason: string, adminAccountId: string): Promise<BlockedInstance> {
    return this.moderationService.blockInstance(domain, reason, adminAccountId);
  }

  /**
   * Unblocks an instance, allowing it to federate again.
   * Silent if the domain was not blocked (idempotent operation).
   *
   * @param domain - Domain name to unblock
   */
  async unblockInstance(domain: string): Promise<void> {
    return this.moderationService.unblockInstance(domain);
  }

  /**
   * Lists all blocked instances, sorted by blocked_at DESC.
   *
   * @returns Array of BlockedInstance domain models
   */
  async listBlockedInstances(): Promise<BlockedInstance[]> {
    return this.moderationService.listBlockedInstances();
  }

  /**
   * Checks if an instance is blocked: true when the host or any parent
   * domain down to its ICANN registrable domain has a block row, so a block
   * on `evil.example` covers `a1.evil.example`.
   *
   * @param domain - Hostname of the instance to check
   * @returns True if the host is covered by a block
   */
  async isInstanceBlocked(domain: string): Promise<boolean> {
    return this.moderationService.isInstanceBlocked(domain);
  }

  /**
   * Checks if an email hash is blocked from submitting reports.
   *
   * @param emailHash - The hashed email address to check
   * @returns True if the email is blocked
   */
  async isEmailBlocked(emailHash: string): Promise<boolean> {
    return this.moderationService.isEmailBlocked(emailHash);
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
    return this.moderationService.blockReporter(email, adminAccount, reason);
  }

  /**
   * Unblocks a reporter email address.
   * Silent if the email was not blocked (idempotent operation).
   *
   * @param emailHash - The hashed email address to unblock
   */
  async unblockReporter(emailHash: string): Promise<void> {
    return this.moderationService.unblockReporter(emailHash);
  }

  /**
   * Lists all blocked reporters, sorted by creation date DESC.
   *
   * @returns Array of BlockedReporter domain models
   */
  async listBlockedReporters(): Promise<BlockedReporter[]> {
    return this.moderationService.listBlockedReporters();
  }

  /**
   * Forwards a report to a remote calendar owner via ActivityPub.
   *
   * @param reportId - Report UUID to forward
   * @param targetActorUri - Actor URI of the remote calendar owner
   * @throws ReportNotFoundError if report not found
   */
  async forwardReport(reportId: string, targetActorUri: string): Promise<void> {
    return this.moderationService.forwardReport(reportId, targetActorUri);
  }

  /**
   * Acknowledges a forwarded report by updating its forward_status to 'acknowledged'.
   * Used when a remote instance sends an Accept activity for a Flag we forwarded.
   * Validates that the sender's hostname matches the instance the report was forwarded to.
   *
   * @param forwardedReportId - The forwarded_report_id (Flag activity ID) to look up
   * @param senderActorUri - The actor URI of the Accept activity sender
   * @returns True if a report was found and updated, false if validation fails or no matching report exists
   */
  async acknowledgeForwardedReport(forwardedReportId: string, senderActorUri: string): Promise<boolean> {
    return this.moderationService.acknowledgeForwardedReport(forwardedReportId, senderActorUri);
  }

  /**
   * Retrieves an event by its ID via the calendar domain.
   * Used for verifying event properties (e.g., whether it's remote) during report forwarding.
   *
   * @param eventId - Event UUID
   * @returns The CalendarEvent
   * @throws EventNotFoundError if event not found
   */
  async getEventById(eventId: string): Promise<CalendarEvent> {
    return this.calendarInterface.getEventById(eventId);
  }

  /**
   * Looks up the ActivityPub actor URI that owns a given event.
   * Used to determine the correct target actor when forwarding reports
   * to remote calendar owners.
   *
   * @param eventId - The local event UUID
   * @returns The actor URI string, or null if no AP identity exists for this event
   */
  async getEventSourceActorUri(eventId: string): Promise<string | null> {
    if (!this.activityPubInterface) {
      throw new Error('ActivityPubInterface is required for getEventSourceActorUri');
    }
    return this.activityPubInterface.getEventSourceActorUri(eventId);
  }

  /**
   * Keeps an actor from following any calendar on this instance, and ends every
   * follow it has here. The caller must be an administrator; this does not check it.
   *
   * @param actor - The actor's URI, or a calendar's name@domain handle
   * @returns The block, and whether this call created it
   * @throws {InvalidRemoteCalendarIdentifierError} If the input names no actor that can be blocked
   * @throws {RemoteCalendarNotFoundError} If the handle names no calendar
   * @throws {RemoteDomainUnreachableError} If the handle's domain cannot be reached
   * @throws {ActivityPubNotSupportedError} If the handle has no ActivityPub actor
   * @throws {RemoteProfileFetchError} If looking up the handle fails otherwise
   */
  async blockActorInstanceWide(actor: string): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    if (!this.activityPubInterface) {
      throw new Error('ActivityPubInterface is required for blockActorInstanceWide');
    }
    return this.activityPubInterface.blockActorInstanceWide(actor);
  }

  /**
   * Lists the actors blocked instance-wide, newest first. The caller must be an
   * administrator; this does not check it.
   *
   * @param page - Page number, from 1
   * @param pageSize - Blocks per page, at most 100
   */
  async listInstanceBlockedActors(page?: number, pageSize?: number): Promise<BlockedActorListResult> {
    if (!this.activityPubInterface) {
      throw new Error('ActivityPubInterface is required for listInstanceBlockedActors');
    }
    return this.activityPubInterface.listInstanceBlockedActors(page, pageSize);
  }

  /**
   * Lifts an instance-wide block. A calendar's own block of the actor stays.
   * The caller must be an administrator; this does not check it.
   *
   * @param blockId - Id of the block
   * @throws {BlockedActorNotFoundError} If there is no such instance-wide block
   */
  async unblockActorInstanceWide(blockId: string): Promise<void> {
    if (!this.activityPubInterface) {
      throw new Error('ActivityPubInterface is required for unblockActorInstanceWide');
    }
    return this.activityPubInterface.unblockActorInstanceWide(blockId);
  }
}

export type { CreateReportData, CreateReportForEventData, CreateAdminReportData, ReportFilters, PaginatedReports, EscalationRecord, ModerationSettings, ReceiveRemoteReportData };
