import express, { Application } from 'express';
import ModerationInterface from './interface';
import ModerationEventHandlers from './events';
import EscalationScheduler from './service/escalation-scheduler';
import PublicReportRoutes from './api/v1/public-report-routes';
import AuthenticatedReportRoutes from './api/v1/authenticated-report-routes';
import VerifyRoutes from './api/v1/verify-routes';
import OwnerReportRoutes from './api/v1/owner-report-routes';
import AdminReportRoutes from './api/v1/admin-report-routes';
import AdminSettingsRoutes from './api/v1/admin-settings-routes';
import AdminInstanceRoutes from './api/v1/admin-instance-routes';
import AdminFollowBlockRoutes from './api/v1/admin-follow-block-routes';
import BlockedReportersRoutes from './api/v1/blocked-reporters-routes';
import AnalyticsRoutes from './api/v1/analytics-routes';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import EmailInterface from '@/server/email/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import { EventEmitter } from 'events';

/**
 * Moderation domain entry point.
 *
 * Manages the report lifecycle including creation, verification,
 * status transitions, and escalation for content moderation.
 * Includes a scheduled task for automatic escalation of overdue reports.
 */
export default class ModerationDomain {
  public readonly interface: ModerationInterface;
  private readonly eventBus: EventEmitter;
  private readonly calendarInterface: CalendarInterface;
  private readonly accountsInterface: AccountsInterface;
  private readonly emailInterface: EmailInterface;
  private readonly configurationInterface: ConfigurationInterface;
  private scheduler: EscalationScheduler | null = null;

  constructor(
    eventBus: EventEmitter,
    calendarInterface: CalendarInterface,
    accountsInterface: AccountsInterface,
    emailInterface: EmailInterface,
    configurationInterface: ConfigurationInterface,
  ) {
    this.eventBus = eventBus;
    this.calendarInterface = calendarInterface;
    this.accountsInterface = accountsInterface;
    this.emailInterface = emailInterface;
    this.configurationInterface = configurationInterface;
    this.interface = new ModerationInterface(eventBus, calendarInterface, accountsInterface, emailInterface, configurationInterface);
  }

  /**
   * Sets the ActivityPub interface after construction.
   * Necessary due to circular dependency between Moderation and ActivityPub domains.
   *
   * @param activityPubInterface - The ActivityPub domain interface
   */
  public setActivityPubInterface(activityPubInterface: ActivityPubInterface): void {
    this.interface.setActivityPubInterface(activityPubInterface);
  }

  public initialize(app: Application): void {
    this.installEventHandlers();
    this.installAPI(app);
    this.startScheduler();
  }

  public installEventHandlers() {
    new ModerationEventHandlers(
      this.interface,
      this.calendarInterface,
      this.accountsInterface,
      this.emailInterface,
      this.configurationInterface,
    ).install(this.eventBus);
  }

  public installAPI(app: Application): void {
    // Scoped to this domain's prefixes (not a global parser): a bare
    // app.use(express.json()) would consume raw-body routes like the Stripe
    // webhook (/api/funding/webhooks) and break signature verification (pv-ufag).
    app.use(['/api/public/v1', '/api/v1'], express.json());

    const publicReportRoutes = new PublicReportRoutes(this.interface);
    publicReportRoutes.installHandlers(app, '/api/public/v1');

    const authenticatedReportRoutes = new AuthenticatedReportRoutes(this.interface);
    authenticatedReportRoutes.installHandlers(app, '/api/v1');

    const verifyRoutes = new VerifyRoutes(this.interface);
    verifyRoutes.installHandlers(app, '/api/public/v1');

    const ownerReportRoutes = new OwnerReportRoutes(this.interface, this.calendarInterface);
    ownerReportRoutes.installHandlers(app, '/api/v1');

    const adminReportRoutes = new AdminReportRoutes(this.interface);
    adminReportRoutes.installHandlers(app, '/api/v1');

    const adminSettingsRoutes = new AdminSettingsRoutes(this.interface);
    adminSettingsRoutes.installHandlers(app, '/api/v1');

    const adminInstanceRoutes = new AdminInstanceRoutes(this.interface);
    adminInstanceRoutes.installHandlers(app, '/api/v1');

    const adminFollowBlockRoutes = new AdminFollowBlockRoutes(this.interface);
    adminFollowBlockRoutes.installHandlers(app, '/api/v1');

    const blockedReportersRoutes = new BlockedReportersRoutes(this.interface);
    blockedReportersRoutes.installHandlers(app, '/api/v1');

    const analyticsRoutes = new AnalyticsRoutes(this.interface);
    analyticsRoutes.installHandlers(app, '/api/v1');
  }

  /**
   * Starts the escalation scheduler for periodic deadline checks.
   * The scheduler is not started in test environments.
   */
  private startScheduler(): void {
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    this.scheduler = new EscalationScheduler(
      this.interface.getModerationService(),
      this.eventBus,
    );
    this.scheduler.start();
  }

  /**
   * Gracefully shuts down the moderation domain.
   * Stops the escalation scheduler if running.
   */
  public shutdown(): void {
    if (this.scheduler) {
      this.scheduler.stop();
      this.scheduler = null;
    }
  }
}
