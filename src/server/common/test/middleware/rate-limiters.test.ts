import { describe, it, expect, beforeEach } from 'vitest';
import config from 'config';
import express, { Express } from 'express';
import request from 'supertest';
import { addRequestUser } from '@/server/common/test/lib/express';
import { createCredentialRateLimiter } from '@/server/common/middleware/rate-limit-by-credential';
import {
  limitPasswordResetByIp,
  limitPasswordResetByEmail,
  limitLoginByIp,
  limitLoginByEmail,
  limitReportSubmissionByIp,
  limitReportSubmissionByEmail,
  limitReportVerificationByIp,
  limitReportSubmissionByAccount,
  limitPublicWidgetByIp,
  limitPublicEventInstanceByIp,
  limitPublicCalendarListByIp,
  limitWidgetConfigByAccount,
  limitCalendarFundingPlanByAccount,
  limitCheckoutSessionByAccount,
  limitCheckoutSessionStatusByAccount,
  limitFundingPlanChangeByAccount,
  limitEventStatusChangeByAccount,
  limitBillingPortalByAccount,
  limitCalendarFollowByAccount,
  limitRemoteCalendarLookupByAccount,
  limitEditorGrantByAccount,
  limitImportSourceVerifyBySource,
  limitImportSourceSyncBySource,
  limitImportSourceCreateByAccount,
  limitConfigSiteByIp,
  limitApplicationByIp,
  limitApplicationByEmail,
  limitConfirmApplicationByIp,
  limitEmailChangeByDestination,
  limitConfirmEmailChangeByIp,
  limitFundingWebhookByIp,
  limitRegisterByIp,
  limitRegisterByEmail,
  limitConfirmPasswordResetByIp,
  limitAcceptInvitationByIp,
  limitInvitationCheckByIp,
  limitEmailChangeByAccount,
} from '@/server/common/middleware/rate-limiters';

describe('rate-limiters', () => {
  describe('configuration values', () => {
    it('should use correct config values for password reset by IP', () => {
      const maxRequests = config.get<number>('rateLimit.passwordReset.byIp.max');
      const windowMs = config.get<number>('rateLimit.passwordReset.byIp.windowMs');

      expect(maxRequests).toBe(5);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for password reset by email', () => {
      const maxRequests = config.get<number>('rateLimit.passwordReset.byEmail.max');
      const windowMs = config.get<number>('rateLimit.passwordReset.byEmail.windowMs');

      expect(maxRequests).toBe(3);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for login by IP', () => {
      const maxRequests = config.get<number>('rateLimit.login.byIp.max');
      const windowMs = config.get<number>('rateLimit.login.byIp.windowMs');

      expect(maxRequests).toBe(10);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for login by email', () => {
      const maxRequests = config.get<number>('rateLimit.login.byEmail.max');
      const windowMs = config.get<number>('rateLimit.login.byEmail.windowMs');

      expect(maxRequests).toBe(5);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for moderation report submission by IP', () => {
      const maxRequests = config.get<number>('rateLimit.moderation.reportByIp.max');
      const windowMs = config.get<number>('rateLimit.moderation.reportByIp.windowMs');

      expect(maxRequests).toBe(10);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for moderation report verification by IP', () => {
      const maxRequests = config.get<number>('rateLimit.moderation.verifyByIp.max');
      const windowMs = config.get<number>('rateLimit.moderation.verifyByIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for moderation report submission by email', () => {
      const maxRequests = config.get<number>('rateLimit.moderation.byEmail.max');
      const windowMs = config.get<number>('rateLimit.moderation.byEmail.windowMs');

      expect(maxRequests).toBe(3);
      expect(windowMs).toBe(86400000); // 24 hours
    });

    it('should use correct config values for moderation report submission by account', () => {
      const maxRequests = config.get<number>('rateLimit.moderation.byAccount.max');
      const windowMs = config.get<number>('rateLimit.moderation.byAccount.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for public widget by IP', () => {
      const maxRequests = config.get<number>('rateLimit.publicWidget.byIp.max');
      const windowMs = config.get<number>('rateLimit.publicWidget.byIp.windowMs');

      expect(maxRequests).toBe(300);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for public event instance by IP', () => {
      const maxRequests = config.get<number>('rateLimit.publicEventInstance.byIp.max');
      const windowMs = config.get<number>('rateLimit.publicEventInstance.byIp.windowMs');

      expect(maxRequests).toBe(120);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for public calendar list by IP', () => {
      const maxRequests = config.get<number>('rateLimit.publicCalendarList.byIp.max');
      const windowMs = config.get<number>('rateLimit.publicCalendarList.byIp.windowMs');

      expect(maxRequests).toBe(60);
      expect(windowMs).toBe(60000); // 1 minute
    });

    it('should use correct config values for widget config by account', () => {
      const maxRequests = config.get<number>('rateLimit.widgetConfig.byAccount.max');
      const windowMs = config.get<number>('rateLimit.widgetConfig.byAccount.windowMs');

      expect(maxRequests).toBe(100);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for media upload by account', () => {
      const maxRequests = config.get<number>('rateLimit.mediaUpload.byAccount.max');
      const windowMs = config.get<number>('rateLimit.mediaUpload.byAccount.windowMs');

      expect(maxRequests).toBe(60);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for calendar funding plan by account', () => {
      const maxRequests = config.get<number>('rateLimit.calendarFundingPlan.byAccount.max');
      const windowMs = config.get<number>('rateLimit.calendarFundingPlan.byAccount.windowMs');

      expect(maxRequests).toBe(30);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for calendar follow by account', () => {
      const maxRequests = config.get<number>('rateLimit.calendarFollow.byAccount.max');
      const windowMs = config.get<number>('rateLimit.calendarFollow.byAccount.windowMs');

      expect(maxRequests).toBe(30);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for remote calendar lookup by account', () => {
      const maxRequests = config.get<number>('rateLimit.remoteCalendarLookup.byAccount.max');
      const windowMs = config.get<number>('rateLimit.remoteCalendarLookup.byAccount.windowMs');

      expect(maxRequests).toBe(60);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for editor grant by account', () => {
      expect(config.has('rateLimit.editorGrant.byAccount.max')).toBe(true);
      expect(config.has('rateLimit.editorGrant.byAccount.windowMs')).toBe(true);

      const maxRequests = config.get<number>('rateLimit.editorGrant.byAccount.max');
      const windowMs = config.get<number>('rateLimit.editorGrant.byAccount.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for checkout session by account', () => {
      const maxRequests = config.get<number>('rateLimit.checkoutSession.byAccount.max');
      const windowMs = config.get<number>('rateLimit.checkoutSession.byAccount.windowMs');

      expect(maxRequests).toBe(10);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for checkout session status by account', () => {
      const maxRequests = config.get<number>('rateLimit.checkoutSessionStatus.byAccount.max');
      const windowMs = config.get<number>('rateLimit.checkoutSessionStatus.byAccount.windowMs');

      expect(maxRequests).toBe(30);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for import source verify by source', () => {
      const maxRequests = config.get<number>('rateLimit.importSource.verifyBySource.max');
      const windowMs = config.get<number>('rateLimit.importSource.verifyBySource.windowMs');

      expect(maxRequests).toBe(3);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for import source sync by source', () => {
      const maxRequests = config.get<number>('rateLimit.importSource.syncBySource.max');
      const windowMs = config.get<number>('rateLimit.importSource.syncBySource.windowMs');

      expect(maxRequests).toBe(4);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for import source create by account', () => {
      const maxRequests = config.get<number>('rateLimit.importSource.createByAccount.max');
      const windowMs = config.get<number>('rateLimit.importSource.createByAccount.windowMs');

      expect(maxRequests).toBe(15);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for config site by IP', () => {
      const maxRequests = config.get<number>('rateLimit.configSite.byIp.max');
      const windowMs = config.get<number>('rateLimit.configSite.byIp.windowMs');

      expect(maxRequests).toBe(60);
      expect(windowMs).toBe(60000); // 1 minute
    });

    it('should use correct config values for application by IP', () => {
      const maxRequests = config.get<number>('rateLimit.application.byIp.max');
      const windowMs = config.get<number>('rateLimit.application.byIp.windowMs');

      expect(maxRequests).toBe(5);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for application by email', () => {
      const maxRequests = config.get<number>('rateLimit.application.byEmail.max');
      const windowMs = config.get<number>('rateLimit.application.byEmail.windowMs');

      expect(maxRequests).toBe(3);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for application confirm by IP', () => {
      const maxRequests = config.get<number>('rateLimit.application.confirm.byIp.max');
      const windowMs = config.get<number>('rateLimit.application.confirm.byIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for email change by destination', () => {
      const maxRequests = config.get<number>('rateLimit.emailChange.byDestination.max');
      const windowMs = config.get<number>('rateLimit.emailChange.byDestination.windowMs');

      expect(maxRequests).toBe(2);
      expect(windowMs).toBe(86400000); // 24 hours
    });

    it('should use correct config values for email change confirm by IP', () => {
      const maxRequests = config.get<number>('rateLimit.emailChange.confirm.byIp.max');
      const windowMs = config.get<number>('rateLimit.emailChange.confirm.byIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for funding webhook by IP', () => {
      const maxRequests = config.get<number>('rateLimit.fundingWebhook.byIp.max');
      const windowMs = config.get<number>('rateLimit.fundingWebhook.byIp.windowMs');

      expect(maxRequests).toBe(300);
      expect(windowMs).toBe(60000); // 1 minute
    });

    it('should use correct config values for register by IP', () => {
      const maxRequests = config.get<number>('rateLimit.register.byIp.max');
      const windowMs = config.get<number>('rateLimit.register.byIp.windowMs');

      expect(maxRequests).toBe(5);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for register by email', () => {
      const maxRequests = config.get<number>('rateLimit.register.byEmail.max');
      const windowMs = config.get<number>('rateLimit.register.byEmail.windowMs');

      expect(maxRequests).toBe(3);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should use correct config values for password reset confirm by IP', () => {
      const maxRequests = config.get<number>('rateLimit.passwordReset.confirm.byIp.max');
      const windowMs = config.get<number>('rateLimit.passwordReset.confirm.byIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for invitation check by IP', () => {
      const maxRequests = config.get<number>('rateLimit.invitation.check.byIp.max');
      const windowMs = config.get<number>('rateLimit.invitation.check.byIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for invitation accept by IP', () => {
      const maxRequests = config.get<number>('rateLimit.invitation.accept.byIp.max');
      const windowMs = config.get<number>('rateLimit.invitation.accept.byIp.windowMs');

      expect(maxRequests).toBe(20);
      expect(windowMs).toBe(900000); // 15 minutes
    });

    it('should use correct config values for email change by account', () => {
      const maxRequests = config.get<number>('rateLimit.emailChange.byAccount.max');
      const windowMs = config.get<number>('rateLimit.emailChange.byAccount.windowMs');

      expect(maxRequests).toBe(10);
      expect(windowMs).toBe(3600000); // 1 hour
    });

    it('should check if rate limiting is enabled in config', () => {
      const enabled = config.get<boolean>('rateLimit.enabled');
      // In test environment, rate limiting is disabled
      expect(enabled).toBe(false);
    });
  });

  describe('limiter exports', () => {
    it('should export limitPasswordResetByIp limiter', () => {
      expect(limitPasswordResetByIp).toBeDefined();
      expect(typeof limitPasswordResetByIp).toBe('function');
    });

    it('should export limitPasswordResetByEmail limiter', () => {
      expect(limitPasswordResetByEmail).toBeDefined();
      expect(typeof limitPasswordResetByEmail).toBe('function');
    });

    it('should export limitLoginByIp limiter', () => {
      expect(limitLoginByIp).toBeDefined();
      expect(typeof limitLoginByIp).toBe('function');
    });

    it('should export limitLoginByEmail limiter', () => {
      expect(limitLoginByEmail).toBeDefined();
      expect(typeof limitLoginByEmail).toBe('function');
    });

    it('should export limitReportSubmissionByIp limiter', () => {
      expect(limitReportSubmissionByIp).toBeDefined();
      expect(typeof limitReportSubmissionByIp).toBe('function');
    });

    it('should export limitReportSubmissionByEmail limiter', () => {
      expect(limitReportSubmissionByEmail).toBeDefined();
      expect(typeof limitReportSubmissionByEmail).toBe('function');
    });

    it('should export limitReportVerificationByIp limiter', () => {
      expect(limitReportVerificationByIp).toBeDefined();
      expect(typeof limitReportVerificationByIp).toBe('function');
    });

    it('should export limitReportSubmissionByAccount limiter', () => {
      expect(limitReportSubmissionByAccount).toBeDefined();
      expect(typeof limitReportSubmissionByAccount).toBe('function');
    });

    it('should export limitPublicWidgetByIp limiter', () => {
      expect(limitPublicWidgetByIp).toBeDefined();
      expect(typeof limitPublicWidgetByIp).toBe('function');
    });

    it('should export limitPublicEventInstanceByIp limiter', () => {
      expect(limitPublicEventInstanceByIp).toBeDefined();
      expect(typeof limitPublicEventInstanceByIp).toBe('function');
    });

    it('should export limitPublicCalendarListByIp limiter', () => {
      expect(limitPublicCalendarListByIp).toBeDefined();
      expect(typeof limitPublicCalendarListByIp).toBe('function');
    });

    it('should export limitWidgetConfigByAccount limiter', () => {
      expect(limitWidgetConfigByAccount).toBeDefined();
      expect(typeof limitWidgetConfigByAccount).toBe('function');
    });

    it('should export limitCalendarFundingPlanByAccount limiter', () => {
      expect(limitCalendarFundingPlanByAccount).toBeDefined();
      expect(typeof limitCalendarFundingPlanByAccount).toBe('function');
    });

    it('should export limitCheckoutSessionByAccount limiter', () => {
      expect(limitCheckoutSessionByAccount).toBeDefined();
      expect(typeof limitCheckoutSessionByAccount).toBe('function');
    });

    it('should export limitCheckoutSessionStatusByAccount limiter', () => {
      expect(limitCheckoutSessionStatusByAccount).toBeDefined();
      expect(typeof limitCheckoutSessionStatusByAccount).toBe('function');
    });

    it('should export limitCalendarFollowByAccount limiter', () => {
      expect(limitCalendarFollowByAccount).toBeDefined();
      expect(typeof limitCalendarFollowByAccount).toBe('function');
    });

    it('should export limitRemoteCalendarLookupByAccount limiter', () => {
      expect(limitRemoteCalendarLookupByAccount).toBeDefined();
      expect(typeof limitRemoteCalendarLookupByAccount).toBe('function');
    });

    it('should export limitEditorGrantByAccount limiter', () => {
      expect(limitEditorGrantByAccount).toBeDefined();
      expect(typeof limitEditorGrantByAccount).toBe('function');
    });

    it('should export limitFundingPlanChangeByAccount limiter', () => {
      expect(limitFundingPlanChangeByAccount).toBeDefined();
      expect(typeof limitFundingPlanChangeByAccount).toBe('function');
    });

    it('should export limitEventStatusChangeByAccount limiter', () => {
      expect(limitEventStatusChangeByAccount).toBeDefined();
      expect(typeof limitEventStatusChangeByAccount).toBe('function');
    });

    it('should export limitBillingPortalByAccount limiter', () => {
      expect(limitBillingPortalByAccount).toBeDefined();
      expect(typeof limitBillingPortalByAccount).toBe('function');
    });

    it('should export limitImportSourceVerifyBySource limiter', () => {
      expect(limitImportSourceVerifyBySource).toBeDefined();
      expect(typeof limitImportSourceVerifyBySource).toBe('function');
    });

    it('should export limitImportSourceSyncBySource limiter', () => {
      expect(limitImportSourceSyncBySource).toBeDefined();
      expect(typeof limitImportSourceSyncBySource).toBe('function');
    });

    it('should export limitImportSourceCreateByAccount limiter', () => {
      expect(limitImportSourceCreateByAccount).toBeDefined();
      expect(typeof limitImportSourceCreateByAccount).toBe('function');
    });

    it('should export limitConfigSiteByIp limiter', () => {
      expect(limitConfigSiteByIp).toBeDefined();
      expect(typeof limitConfigSiteByIp).toBe('function');
    });

    it('should export limitApplicationByIp limiter', () => {
      expect(limitApplicationByIp).toBeDefined();
      expect(typeof limitApplicationByIp).toBe('function');
    });

    it('should export limitApplicationByEmail limiter', () => {
      expect(limitApplicationByEmail).toBeDefined();
      expect(typeof limitApplicationByEmail).toBe('function');
    });

    it('should export limitConfirmApplicationByIp limiter', () => {
      expect(limitConfirmApplicationByIp).toBeDefined();
      expect(typeof limitConfirmApplicationByIp).toBe('function');
    });

    it('should export limitEmailChangeByDestination limiter', () => {
      expect(limitEmailChangeByDestination).toBeDefined();
      expect(typeof limitEmailChangeByDestination).toBe('function');
    });

    it('should export limitConfirmEmailChangeByIp limiter', () => {
      expect(limitConfirmEmailChangeByIp).toBeDefined();
      expect(typeof limitConfirmEmailChangeByIp).toBe('function');
    });

    it('should export limitFundingWebhookByIp limiter', () => {
      expect(limitFundingWebhookByIp).toBeDefined();
      expect(typeof limitFundingWebhookByIp).toBe('function');
    });

    it('should export limitRegisterByIp limiter', () => {
      expect(limitRegisterByIp).toBeDefined();
      expect(typeof limitRegisterByIp).toBe('function');
    });

    it('should export limitRegisterByEmail limiter', () => {
      expect(limitRegisterByEmail).toBeDefined();
      expect(typeof limitRegisterByEmail).toBe('function');
    });

    it('should export limitConfirmPasswordResetByIp limiter', () => {
      expect(limitConfirmPasswordResetByIp).toBeDefined();
      expect(typeof limitConfirmPasswordResetByIp).toBe('function');
    });

    it('should export limitAcceptInvitationByIp limiter', () => {
      expect(limitAcceptInvitationByIp).toBeDefined();
      expect(typeof limitAcceptInvitationByIp).toBe('function');
    });

    it('should export limitInvitationCheckByIp limiter', () => {
      expect(limitInvitationCheckByIp).toBeDefined();
      expect(typeof limitInvitationCheckByIp).toBe('function');
    });

    it('should export limitEmailChangeByAccount limiter', () => {
      expect(limitEmailChangeByAccount).toBeDefined();
      expect(typeof limitEmailChangeByAccount).toBe('function');
    });
  });

  describe('enabled/disabled behavior', () => {
    let app: Express;

    beforeEach(() => {
      app = express();
      app.use(express.json());
    });

    it('should return no-op middleware when disabled', async () => {
      // In test environment, rate limiting is disabled (test.yaml)
      expect(config.get<boolean>('rateLimit.enabled')).toBe(false);

      // When disabled, limiters should act as no-op middleware
      // Multiple requests should all succeed without rate limiting
      app.post('/test', limitPasswordResetByIp, (req, res) => {
        res.json({ success: true });
      });

      // Make many requests - all should succeed since rate limiting is disabled
      const responses = await Promise.all([
        request(app).post('/test'),
        request(app).post('/test'),
        request(app).post('/test'),
        request(app).post('/test'),
        request(app).post('/test'),
        request(app).post('/test'),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
      });
    });

    it('should not add rate limit headers when disabled', async () => {
      // When rate limiting is disabled, no rate limit headers should be added
      app.post('/test', limitPasswordResetByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/test');
      expect(response.status).toBe(200);

      // No rate limit headers when disabled
      expect(response.headers['ratelimit-limit']).toBeUndefined();
      expect(response.headers['ratelimit-remaining']).toBeUndefined();
    });

    it('should allow all limiter types to pass through when disabled', async () => {
      // Apply all four limiters - should all be no-ops
      app.post('/test',
        limitPasswordResetByIp,
        limitPasswordResetByEmail,
        limitLoginByIp,
        limitLoginByEmail,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const response = await request(app)
        .post('/test')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true });
    });

    it('should allow moderation limiters to pass through when disabled', async () => {
      app.post('/test',
        limitReportSubmissionByIp,
        limitReportSubmissionByEmail,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const responses = await Promise.all([
        request(app).post('/test').send({ email: 'test@example.com' }),
        request(app).post('/test').send({ email: 'test@example.com' }),
        request(app).post('/test').send({ email: 'test@example.com' }),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
      });
    });

    it('should allow account limiter to pass through when disabled', async () => {
      app.post('/test',
        addRequestUser,
        limitReportSubmissionByAccount,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const responses = await Promise.all([
        request(app).post('/test').send({ data: 'test' }),
        request(app).post('/test').send({ data: 'test' }),
        request(app).post('/test').send({ data: 'test' }),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
      });
    });

    it('should allow import source create limiter to pass through when disabled', async () => {
      app.post('/test',
        addRequestUser,
        limitImportSourceCreateByAccount,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const responses = await Promise.all([
        request(app).post('/test').send({ url: 'https://example.com/a.ics' }),
        request(app).post('/test').send({ url: 'https://example.com/b.ics' }),
        request(app).post('/test').send({ url: 'https://example.com/c.ics' }),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
      });
    });

    it('should allow register limiters to pass through when disabled', async () => {
      app.post('/register',
        limitRegisterByIp,
        limitRegisterByEmail,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const responses = await Promise.all([
        request(app).post('/register').send({ email: 'test@example.com' }),
        request(app).post('/register').send({ email: 'test@example.com' }),
        request(app).post('/register').send({ email: 'test@example.com' }),
        request(app).post('/register').send({ email: 'test@example.com' }),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      });
    });

    it('should allow token-redemption IP limiters to pass through when disabled', async () => {
      app.post('/reset-password/:code', limitConfirmPasswordResetByIp, (req, res) => {
        res.json({ success: true });
      });
      app.post('/invitations/:code', limitAcceptInvitationByIp, (req, res) => {
        res.json({ success: true });
      });
      app.get('/invitations/:code', limitInvitationCheckByIp, (req, res) => {
        res.json({ success: true });
      });

      const responses = await Promise.all([
        request(app).post('/reset-password/code-a'),
        request(app).post('/reset-password/code-b'),
        request(app).post('/invitations/code-a'),
        request(app).post('/invitations/code-b'),
        request(app).get('/invitations/code-a'),
        request(app).get('/invitations/code-b'),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      });
    });

    it('should allow email change account limiter to pass through when disabled', async () => {
      app.post('/email',
        addRequestUser,
        limitEmailChangeByAccount,
        (req, res) => {
          res.json({ success: true });
        },
      );

      const responses = await Promise.all([
        request(app).post('/email').send({ email: 'new-a@example.com', password: 'pw' }),
        request(app).post('/email').send({ email: 'new-b@example.com', password: 'pw' }),
        request(app).post('/email').send({ email: 'new-c@example.com', password: 'pw' }),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      });
    });

    it('should allow funding webhook limiter to pass through when disabled', async () => {
      app.post('/webhook', limitFundingWebhookByIp, (req, res) => {
        res.json({ success: true });
      });

      const responses = await Promise.all([
        request(app).post('/webhook'),
        request(app).post('/webhook'),
        request(app).post('/webhook'),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      });
    });

    it('should allow verification limiter to pass through when disabled', async () => {
      app.get('/test', limitReportVerificationByIp, (req, res) => {
        res.json({ success: true });
      });

      const responses = await Promise.all([
        request(app).get('/test'),
        request(app).get('/test'),
        request(app).get('/test'),
      ]);

      responses.forEach(response => {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ success: true });
      });
    });
  });

  describe('functional behavior', () => {
    let app: Express;

    beforeEach(() => {
      app = express();
      app.use(express.json());
    });

    it('should apply limitPasswordResetByIp limiter to endpoint', async () => {
      app.post('/reset', limitPasswordResetByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/reset');
      expect(response.status).toBe(200);

      // In test environment (disabled), no headers expected
      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitPasswordResetByEmail limiter to endpoint', async () => {
      app.post('/reset', limitPasswordResetByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/reset')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      // In test environment (disabled), no headers expected
      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitLoginByIp limiter to endpoint', async () => {
      app.post('/login', limitLoginByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/login');
      expect(response.status).toBe(200);

      // In test environment (disabled), no headers expected
      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitLoginByEmail limiter to endpoint', async () => {
      app.post('/login', limitLoginByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/login')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      // In test environment (disabled), no headers expected
      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitReportSubmissionByIp limiter to endpoint', async () => {
      app.post('/report', limitReportSubmissionByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/report');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitReportVerificationByIp limiter to endpoint', async () => {
      app.get('/verify', limitReportVerificationByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/verify');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitReportSubmissionByEmail limiter to endpoint', async () => {
      app.post('/report', limitReportSubmissionByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/report')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitReportSubmissionByAccount limiter to endpoint', async () => {
      app.post('/report', addRequestUser, limitReportSubmissionByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/report')
        .send({ data: 'test' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should allow combining IP and credential limiters', async () => {
      app.post('/reset', limitPasswordResetByIp, limitPasswordResetByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/reset')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      // In test environment (disabled), no headers expected
      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should allow combining report submission IP and email limiters', async () => {
      app.post('/report', limitReportSubmissionByIp, limitReportSubmissionByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/report')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitPublicEventInstanceByIp limiter to endpoint', async () => {
      app.get('/instance', limitPublicEventInstanceByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/instance');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitPublicCalendarListByIp limiter to endpoint', async () => {
      app.get('/calendars', limitPublicCalendarListByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/calendars');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitPublicWidgetByIp limiter to endpoint', async () => {
      app.get('/widget', limitPublicWidgetByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/widget');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitConfigSiteByIp limiter to endpoint', async () => {
      app.get('/site', limitConfigSiteByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/site');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitWidgetConfigByAccount limiter to endpoint', async () => {
      app.post('/widget-config', addRequestUser, limitWidgetConfigByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/widget-config')
        .send({ data: 'test' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitCalendarFundingPlanByAccount limiter to endpoint', async () => {
      app.post('/funding-plan', addRequestUser, limitCalendarFundingPlanByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/funding-plan')
        .send({ data: 'test' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitCheckoutSessionByAccount limiter to endpoint', async () => {
      app.post('/checkout', addRequestUser, limitCheckoutSessionByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/checkout')
        .send({ data: 'test' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitCheckoutSessionStatusByAccount limiter to endpoint', async () => {
      app.get('/checkout/:id/status', addRequestUser, limitCheckoutSessionStatusByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/checkout/abc/status');

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitImportSourceVerifyBySource limiter to endpoint', async () => {
      app.post('/sources/:id/verify', limitImportSourceVerifyBySource, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/sources/abc/verify');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitImportSourceSyncBySource limiter to endpoint', async () => {
      app.post('/sources/:id/sync', limitImportSourceSyncBySource, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/sources/abc/sync');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should allow combining report submission IP and account limiters', async () => {
      app.post('/report', addRequestUser, limitReportSubmissionByIp, limitReportSubmissionByAccount, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/report')
        .send({ data: 'test' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitApplicationByIp limiter to endpoint', async () => {
      app.post('/apply', limitApplicationByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/apply');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitApplicationByEmail limiter to endpoint', async () => {
      app.post('/apply', limitApplicationByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/apply')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitConfirmApplicationByIp limiter to endpoint', async () => {
      app.get('/confirm', limitConfirmApplicationByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).get('/confirm');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitEmailChangeByDestination limiter to endpoint', async () => {
      app.post('/email', limitEmailChangeByDestination, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/email')
        .send({ email: 'new@example.com', password: 'pw' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should apply limitConfirmEmailChangeByIp limiter to endpoint', async () => {
      app.post('/email/confirm', limitConfirmEmailChangeByIp, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app).post('/email/confirm');
      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });

    it('should allow combining application IP and email limiters', async () => {
      app.post('/apply', limitApplicationByIp, limitApplicationByEmail, (req, res) => {
        res.json({ success: true });
      });

      const response = await request(app)
        .post('/apply')
        .send({ email: 'test@example.com' });

      expect(response.status).toBe(200);

      if (config.get<boolean>('rateLimit.enabled')) {
        expect(response.headers['ratelimit-limit']).toBeDefined();
        expect(response.headers['ratelimit-remaining']).toBeDefined();
      }
      else {
        expect(response.headers['ratelimit-limit']).toBeUndefined();
      }
    });
  });

  // The pre-configured limitEmailChangeByDestination export is a no-op under the
  // test config (rateLimit.enabled: false), so real counting cannot be driven
  // through it. To prove the destination limiter keys on the NORMALIZED address,
  // build a limiter directly from the factory with the email-change endpoint name
  // and a small max, then drive real requests through it. The factory's
  // keyGenerator normalizes (trim + lowercase) unconditionally, and counting is
  // unconditional too — only the export gate is config-dependent — so requests
  // here are actually counted.
  //
  // This is the email-bombing regression guard for pv-91a3: if the limiter
  // keyed on the RAW body (the pre-fix defect), case-variant requests would
  // split into separate counters and both succeed, letting an attacker exceed
  // the per-mailbox cap. With normalized keying they share one counter, so the
  // second request is rejected.
  describe('limitEmailChangeByDestination normalization', () => {
    function appWithDestinationLimiter(max: number): Express {
      const app = express();
      app.use(express.json());
      const limiter = createCredentialRateLimiter(max, 60000, 'email-change', 'email');
      app.post('/email', limiter, (req, res) => res.json({ success: true }));
      return app;
    }

    it('shares one counter across case/whitespace variants of the same address', async () => {
      const app = appWithDestinationLimiter(1); // allow a single request per key

      const first = await request(app).post('/email').send({ email: 'Victim@Example.com' });
      const second = await request(app).post('/email').send({ email: '  victim@example.com  ' });

      // First request consumes the only allowed hit on the canonical key.
      expect(first.status).toBe(200);
      // Second request is a case/whitespace variant of the SAME mailbox, so it
      // hits the same counter and is rejected. Pre-fix (raw keying) it would be
      // a 200, splitting the counter and defeating the cap.
      expect(second.status).toBe(429);
      expect(second.body.errorName).toBe('RateLimitError');
    });

    it('keeps distinct addresses on separate counters', async () => {
      const app = appWithDestinationLimiter(1);

      const first = await request(app).post('/email').send({ email: 'victim@example.com' });
      const other = await request(app).post('/email').send({ email: 'someone-else@example.com' });

      // A genuinely different address must not be throttled by the first.
      expect(first.status).toBe(200);
      expect(other.status).toBe(200);
    });
  });
});
