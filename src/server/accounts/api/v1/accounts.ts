import express, { Request, Response, Application } from 'express';
import ExpressHelper from '@/server/common/helper/express';
import AccountsInterface from '@/server/accounts/interface';
import { AccountAlreadyExistsError, AccountRegistrationClosedError } from '@/server/accounts/exceptions';
import { Account } from '@/common/model/account';
import { logError } from '@/server/common/helper/error-logger';
import { ValidationError } from '@/common/exceptions/base';
import { EmailNotSentError } from '@/common/exceptions/email';
import { createLogger } from '@/server/common/helper/logger';
import { limitRegisterByIp, limitRegisterByEmail } from '@/server/common/middleware/rate-limiters';
import { validateStringFields } from '@/server/common/middleware/validation';

const logger = createLogger('accounts');

export default class AccountRouteHandlers {
  private service: AccountsInterface;

  constructor(internalAPI: AccountsInterface) {
    this.service = internalAPI;
  }

  installHandlers(app: Application, routePrefix: string): void {
    const router = express.Router();
    // Rate limit POST /register by IP (anti-spam) and by email (anti-
    // enumeration probing). Both limiters are pre-configured singletons in
    // rate-limiters.ts; they fall back to no-op middleware when rate limiting
    // is disabled in config. The email limiter increments uniformly on every
    // attempt regardless of account existence, so it cannot leak which emails
    // are registered (DEC-004).
    router.post('/register', limitRegisterByIp, limitRegisterByEmail, validateStringFields(['email']), this.registerHandler.bind(this));
    router.get('/accounts/me', ...ExpressHelper.loggedInOnly, this.getCurrentUser.bind(this));
    router.patch('/accounts/me/profile', ...ExpressHelper.loggedInOnly, this.updateProfile.bind(this));
    app.use(routePrefix, router);
  }

  async registerHandler(req: Request, res: Response): Promise<void> {
    try {
      let account = await this.service.registerNewAccount(req.body.email);
      if ( !account ) {
        res.status(400).json({ error: 'error_creating_account', errorName: 'AccountCreationError' });
        return;
      }
    }
    catch (error) {
      if ( error instanceof ValidationError ) {
        // Safe to reveal: format errors don't indicate account existence (validation runs before DB queries)
        ExpressHelper.sendValidationError(res, error);
        return;
      }
      else if ( error instanceof AccountAlreadyExistsError ) {
        logger.info('Registration attempt for existing account');
      }
      else if ( error instanceof AccountRegistrationClosedError ) {
        res.status(400).json({ error: 'registration_closed', errorName: 'AccountRegistrationClosedError' });
        return;
      }
      else if ( error instanceof EmailNotSentError ) {
        // Safe to reveal: the service throws this whether or not the address has an account.
        // It can show that the mail server refused the address, which is accepted.
        res.status(502).json({ error: 'The email could not be sent', errorName: 'EmailNotSentError' });
        return;
      }
      else {
        logError(error, 'Error creating account');
        res.status(500).json({ error: 'error_creating_account', errorName: 'AccountCreationError' });
        return;
      }
    }
    res.json({ success: true, message: 'registration_submitted' });
  }

  async getCurrentUser(req: Request, res: Response): Promise<void> {
    const account = req.user as Account;

    if (!account) {
      res.status(400).json({
        error: 'User not authenticated',
        errorName: 'AuthenticationError',
      });
      return;
    }

    res.json(account.toObject());
  }

  async updateProfile(req: Request, res: Response): Promise<void> {
    const account = req.user as Account;

    if (!account) {
      res.status(400).json({
        error: 'User not authenticated',
        errorName: 'AuthenticationError',
      });
      return;
    }

    const { language } = req.body;

    if (language !== undefined && typeof language !== 'string') {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }

    const displayName = req.body.displayName !== undefined ? req.body.displayName : account.displayName;

    try {
      const updatedAccount = await this.service.updateProfile(account, displayName, language);
      res.json(updatedAccount.toObject());
    }
    catch (error) {
      if (error instanceof ValidationError) {
        ExpressHelper.sendValidationError(res, error);
        return;
      }
      logError(error, 'Error updating profile');
      res.status(500).json({
        error: 'An error occurred while updating the profile',
        errorName: 'ProfileUpdateError',
      });
    }
  }
}
