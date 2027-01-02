import express, { Request, Response, Application } from 'express';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('calendar');

import { Account } from '@/common/model/account';
import ExpressHelper from '@/server/common/helper/express';
import { limitEditorGrantByAccount } from '@/server/common/middleware/rate-limiters';
import CalendarInterface from '../../interface';
import { CalendarEditorPermissionError, EditorAlreadyExistsError, EditorNotFoundError } from '@/common/exceptions/editor';
import { CalendarNotFoundError } from '@/common/exceptions/calendar';
import { ValidationError } from '@/common/exceptions/base';
import { EmailNotSentError } from '@/common/exceptions/email';
import { MAX_INVITATION_MESSAGE_LENGTH, isValidInvitationMessage } from '@/common/validation/invitationMessage';
import { noAccountExistsError, AccountInviteAlreadyExistsError, AccountInvitationPermissionError } from '@/server/accounts/exceptions';

class EditorRoutes {
  private service: CalendarInterface;

  constructor(internalAPI: CalendarInterface) {
    this.service = internalAPI;
  }

  installHandlers(app: Application, routePrefix: string): void {
    const router = express.Router();

    // Editor management routes
    router.get('/calendars/:calendarId/editors', ExpressHelper.loggedInOnly, this.listEditors.bind(this));
    router.post('/calendars/:calendarId/editors', ExpressHelper.loggedInOnly, limitEditorGrantByAccount, this.grantEditAccess.bind(this));
    router.delete('/calendars/:calendarId/editors/remote', ExpressHelper.loggedInOnly, this.removeRemoteEditor.bind(this));
    router.delete('/calendars/:calendarId/editors/:editorId', ExpressHelper.loggedInOnly, this.removeEditAccess.bind(this));

    // Invitation management routes
    router.delete('/calendars/:calendarId/invitations/:invitationId', ExpressHelper.loggedInOnly, this.cancelInvitation.bind(this));
    router.post('/calendars/:calendarId/invitations/:invitationId/resend', ExpressHelper.loggedInOnly, limitEditorGrantByAccount, this.resendInvitation.bind(this));

    app.use(routePrefix, router);
  }

  /**
   * List all editors for a calendar
   * GET /api/v1/calendars/:calendarId/editors
   */
  async listEditors(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    try {
      const result = await this.service.listCalendarEditorsWithInvitations(account, req.params.calendarId);
      res.json({
        activeEditors: result.activeEditors.map((editor) => {
          // Remote editors are plain objects with actorUri, others have toObject()
          if ('toObject' in editor && typeof editor.toObject === 'function') {
            return editor.toObject();
          }
          return editor;
        }),
        pendingInvitations: result.pendingInvitations.map((invitation) => invitation.toObject()),
      });
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else {
        logger.error({ err: error }, 'Error listing calendar editors');
        res.status(500).json({
          "error": "An error occurred while listing calendar editors",
        });
      }
    }
  }

  /**
   * Grant edit access to a user for a calendar
   * POST /api/v1/calendars/:calendarId/editors
   * Body: { accountId: string } OR { email: string }
   */
  async grantEditAccess(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    // Accept either accountId or email, and optional message
    const { email, message } = req.body;

    if (!email) {
      res.status(400).json({
        "error": "Missing email in request body",
        errorName: 'ValidationError',
      });
      return;
    }

    if (typeof email !== 'string') {
      ExpressHelper.sendValidationError(res, new ValidationError(
        'Email must be a string',
        { email: ['invalid_email'] },
      ));
      return;
    }

    if (message !== undefined && !isValidInvitationMessage(message)) {
      ExpressHelper.sendValidationError(res, new ValidationError(
        `Message must be a string of at most ${MAX_INVITATION_MESSAGE_LENGTH} characters`,
        { message: ['invalid_message'] },
      ));
      return;
    }

    try {
      // New behavior - grant access by email (handles both existing and new users)
      const result = await this.service.grantEditAccessByEmail(account, req.params.calendarId, email, message);
      res.status(201).json(result);
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": "Permission denied: cannot grant edit access",
          errorName: error.name,
        });
      }
      else if (error instanceof EditorAlreadyExistsError) {
        res.status(409).json({
          "error": error.message,
          errorName: 'EditorAlreadyExistsError',
        });
      }
      else if (error instanceof AccountInviteAlreadyExistsError) {
        res.status(409).json({
          "error": "An invitation has already been sent to this email address",
          errorName: 'AccountInviteAlreadyExistsError',
        });
      }
      else if (error instanceof AccountInvitationPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: 'AccountInvitationPermissionError',
        });
      }
      else if (error instanceof ValidationError) {
        ExpressHelper.sendValidationError(res, error);
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof noAccountExistsError) {
        res.status(404).json({
          "error": error.message,
          errorName: 'NotFoundError',
        });
      }
      else if (error instanceof EmailNotSentError) {
        res.status(502).json({
          "error": "The email could not be sent",
          errorName: 'EmailNotSentError',
        });
      }
      else {
        logger.error({ err: error }, 'Error granting edit access');
        res.status(500).json({
          "error": "An error occurred while granting edit access",
        });
      }
    }
  }

  /**
   * Revoke edit access from a user for a calendar
   * Supports both owner-initiated revocation and self-revocation
   * (so invited editors can leave the calendar)
   * DELETE /api/v1/calendars/:calendarId/editors/:editorId
   */
  async removeEditAccess(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    try {
      await this.service.removeEditAccess(account, req.params.calendarId, req.params.editorId);
      res.status(204).send();
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof EditorNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof noAccountExistsError) {
        res.status(404).json({
          "error": error.message,
          errorName: 'NotFoundError',
        });
      }
      else {
        logger.error({ err: error }, 'Error revoking edit access');
        res.status(500).json({
          "error": "An error occurred while revoking edit access",
        });
      }
    }
  }

  /**
   * Remove a remote (federated) editor from a calendar
   * DELETE /api/v1/calendars/:calendarId/editors/remote
   * Body: { actorUri: string }
   */
  async removeRemoteEditor(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    const { actorUri } = req.body;

    if (!actorUri) {
      res.status(400).json({
        "error": "Missing actorUri in request body",
        errorName: 'ValidationError',
      });
      return;
    }

    try {
      await this.service.removeRemoteEditor(account, req.params.calendarId, actorUri);
      res.status(204).send();
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof EditorNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else {
        logger.error({ err: error }, 'Error removing remote editor');
        res.status(500).json({
          "error": "An error occurred while removing the remote editor",
        });
      }
    }
  }

  /**
   * Cancel a pending invitation for a calendar
   * DELETE /api/v1/calendars/:calendarId/invitations/:invitationId
   */
  async cancelInvitation(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    try {
      const success = await this.service.cancelCalendarInvitation(account, req.params.calendarId, req.params.invitationId);
      if (success) {
        res.status(204).send();
      }
      else {
        res.status(500).json({
          "error": "Failed to cancel invitation",
        });
      }
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error.message === 'Invitation not found or not associated with this calendar') {
        res.status(404).json({
          "error": "Invitation not found",
          errorName: 'NotFoundError',
        });
      }
      else {
        logger.error({ err: error }, 'Error canceling invitation');
        res.status(500).json({
          "error": "An error occurred while canceling the invitation",
        });
      }
    }
  }

  /**
   * Resend a pending invitation for a calendar
   * POST /api/v1/calendars/:calendarId/invitations/:invitationId/resend
   */
  async resendInvitation(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(401).json({
        "error": "Authentication required",
      });
      return;
    }

    try {
      const invitation = await this.service.resendCalendarInvitation(account, req.params.calendarId, req.params.invitationId);
      if (invitation) {
        res.json({
          message: "Invitation resent successfully",
          invitation: {
            id: invitation.id,
            email: invitation.email,
            expiresAt: invitation.expirationTime?.toISOString() || null,
          },
        });
      }
      else {
        res.status(500).json({
          "error": "Failed to resend invitation",
        });
      }
    }
    catch (error) {
      if (error instanceof CalendarEditorPermissionError) {
        res.status(403).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error instanceof CalendarNotFoundError) {
        res.status(404).json({
          "error": error.message,
          errorName: error.name,
        });
      }
      else if (error.message === 'Invitation not found or not associated with this calendar') {
        res.status(404).json({
          "error": "Invitation not found",
          errorName: 'NotFoundError',
        });
      }
      else if (error instanceof EmailNotSentError) {
        res.status(502).json({
          "error": "The email could not be sent",
          errorName: 'EmailNotSentError',
        });
      }
      else {
        logger.error({ err: error }, 'Error resending invitation');
        res.status(500).json({
          "error": "An error occurred while resending the invitation",
        });
      }
    }
  }
}

export default EditorRoutes;
