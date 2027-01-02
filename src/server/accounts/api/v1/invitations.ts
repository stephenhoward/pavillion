import express, { NextFunction, Request, Response } from 'express';
import { Account } from '@/common/model/account';
import { validatePassword } from '@/common/validation/password';
import { ValidationError } from '@/common/exceptions/base';
import { EmailNotSentError } from '@/common/exceptions/email';
import AccountsInterface from '@/server/accounts/interface';
import ExpressHelper from '@/server/common/helper/express';
import { logError } from '@/server/common/helper/error-logger';
import { noAccountInviteExistsError } from '@/server/accounts/exceptions';
import { limitAcceptInvitationByIp, limitInvitationCheckByIp } from '@/server/common/middleware/rate-limiters';
import { validateStringFields } from '@/server/common/middleware/validation';

/**
 * Marks the response uncacheable. Mounted ahead of the rate limiter on
 * routes keyed by an invitation code, so a 429 carries the header too.
 */
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

export default class AccountInvitationRouteHandlers {
  private service: AccountsInterface;

  constructor(service: AccountsInterface) {
    this.service = service;
  }

  installHandlers(app: express.Application, routePrefix: string): void {
    var router = express.Router();
    router.get('/invitations', ExpressHelper.loggedInOnly, this.listInvitations.bind(this));
    router.post('/invitations', ExpressHelper.loggedInOnly, validateStringFields(['email']), this.inviteToRegister.bind(this));
    router.get('/invitations/:code', noStore, limitInvitationCheckByIp, this.checkInviteCode.bind(this));
    router.post('/invitations/:code', noStore, limitAcceptInvitationByIp, validateStringFields(['password']), this.acceptInvite.bind(this));
    router.delete('/invitations/:id', ExpressHelper.adminOnly, this.cancelInvite.bind(this));
    router.post('/invitations/:id/resend', ExpressHelper.adminOnly, this.resendInvite.bind(this));
    app.use(routePrefix, router);
  }

  async listInvitations(req: Request, res: Response) {
    const account = req.user as Account;

    if (!account) {
      res.status(400).json({ error: 'User not authenticated', errorName: 'AuthenticationError' });
      return;
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 50));

    // Admins see all invitations, regular users see only their own
    const inviterId = account.hasRole('admin') ? undefined : account.id;
    const result = await this.service.listInvitations(page, limit, inviterId);

    res.json({
      invitations: result.invitations.map(inv => inv.toObject()),
      pagination: result.pagination,
    });
  }

  async inviteToRegister(req: Request, res: Response) {
    try {
      const invitation = await this.service.inviteNewAccount(req.user! as Account, req.body.email, req.body.message);
      if( invitation ) {
        res.json(invitation);
      }
      else {
        res.status(400);
        res.json({ error: 'Failed to create invitation', errorName: 'InvitationCreationError' });
      }
    }
    catch (error) {
      if (error instanceof ValidationError) {
        ExpressHelper.sendValidationError(res, error);
        return;
      }
      if (error instanceof EmailNotSentError) {
        res.status(502).json({ error: 'The email could not be sent', errorName: 'EmailNotSentError' });
        return;
      }
      logError(error, 'Error creating invitation');
      res.status(400);
      res.json({ error: 'Failed to create invitation', errorName: 'InvitationCreationError' });
    }
  }

  /**
   * Reports whether an invitation code is usable and, if so, the address it
   * was sent to. The code is a bearer credential emailed to that address, so
   * the address is the only detail disclosed. A code that can no longer
   * create an account (unknown, expired, consumed, or one whose address
   * already has an account) shares one 404 body; such an invitation is
   * settled by the inviter resending it. Any other failure is a server
   * fault, logged without the code or address and answered with a 500, so
   * it never reads as a refused invitation.
   */
  async checkInviteCode(req: Request, res: Response) {
    try {
      const invitation = await this.service.validateInviteCode(req.params.code);
      if ( await this.service.getAccountByEmail(invitation.email) ) {
        res.status(404);
        res.json({ error: 'Invalid or expired invitation code', errorName: 'InvalidInviteCodeError' });
        return;
      }
      res.json({ valid: true, email: invitation.email });
    }
    catch (error) {
      if (error instanceof noAccountInviteExistsError) {
        res.status(404);
        res.json({ error: 'Invalid or expired invitation code', errorName: 'InvalidInviteCodeError' });
        return;
      }
      logError(error, 'Error checking invitation code');
      res.status(500);
      res.json({ error: 'Could not check invitation code', errorName: 'InvitationCheckError' });
    }
  }

  /**
   * Creates the invited account and signs the person in. Every kind of
   * invitation answers with the same body, { jwt }, issued as by sign-in.
   * Only the password is read from the body. A replayed code or an email
   * that already has an account gets the same 400, with no token.
   */
  async acceptInvite(req: Request, res: Response) {
    // Validate password before processing
    const passwordValidation = validatePassword(req.body.password || '');
    if (!passwordValidation.valid) {
      res.status(400).json({
        error: passwordValidation.errors[0],
        errorName: passwordValidation.errors[0],
      });
      return;
    }

    try {
      const result = await this.service.acceptAccountInvite(req.params.code, req.body.password);

      if (result && result.account) {
        res.json({ jwt: ExpressHelper.generateJWT(result.account) });
      }
      else {
        res.status(400);
        res.json({ error: 'Failed to accept invitation', errorName: 'InvitationAcceptanceError' });
      }
    }
    catch (error) {
      logError(error, 'Error accepting invitation');
      res.status(400);
      res.json({ error: 'Failed to accept invitation', errorName: 'InvitationAcceptanceError' });
    }
  }

  async cancelInvite (req: Request, res: Response) {
    const result = await this.service.cancelInvite(req.params.id);
    if (result) {
      res.status(200);
      res.json({ success: true });
    }
    else {
      res.status(404);
      res.json({ error: 'Invitation not found', errorName: 'InvitationNotFoundError' });
    }
  }

  async resendInvite(req: Request, res: Response) {
    try {
      const invitation = await this.service.resendInvite(req.params.id);
      if (invitation) {
        res.status(200);
        res.json(invitation);
      }
      else {
        res.status(404);
        res.json({ error: 'Invitation not found', errorName: 'InvitationNotFoundError' });
      }
    }
    catch (error) {
      if (error instanceof EmailNotSentError) {
        res.status(502).json({ error: 'The email could not be sent', errorName: 'EmailNotSentError' });
        return;
      }
      logError(error, 'Error resending invitation');
      res.status(500);
      res.json({ error: 'Failed to resend invitation', errorName: 'InvitationResendError' });
    }
  }
}
