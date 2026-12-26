import config from 'config';
import express, { Application } from 'express';
import passport from 'passport';
import passportJWT from 'passport-jwt';
import { Strategy as LocalStrategy } from 'passport-local';

import { Account } from '@/common/model/account';
import AuthenticationRoutes from '@/server/authentication/api/v1/auth';
import AccountsInterface from '@/server/accounts/interface';
import AuthenticationInterface from '@/server/authentication/interface';
import { JWT_ALGORITHM } from '@/server/common/helper/express';

const jwtSecret = config.get<string>('jwt.secret');

export default class AuthenticationAPI {

  static install(app: Application, internalAPI: AuthenticationInterface, accountAPI: AccountsInterface): void {
    passport.use(new LocalStrategy({
      usernameField: 'email',
      passwordField: 'password',
    },
    async function(email: string, password: string, done: (error: any, user?: Account | boolean, info?: any) => void) {
      let account: Account | undefined;
      let passwordMatch = false;

      // passport ignores a rejected promise from this callback, which would
      // leave the request unanswered.
      try {
        account = await accountAPI.getAccountByEmail(email);
        if ( account ) {
          passwordMatch = await internalAPI.checkPassword(account, password);
        }
      }
      catch (error) {
        return done(error);
      }

      if ( account && passwordMatch ) {
        return done(null, account);
      }

      return done(null, false, { message: 'Incorrect email or password.' });
    }));

    passport.use(new passportJWT.Strategy({
      jwtFromRequest: passportJWT.ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: jwtSecret,
      algorithms: [JWT_ALGORITHM],
    }, async (jwtPayload, done) => {

      let account: Account | undefined;

      try {
        account = await accountAPI.getAccountById(jwtPayload.id);
      }
      catch (error) {
        return done(error);
      }

      if ( !account ) {
        return done(null, false, { message: 'Incorrect email or password.' });
      }

      return done(null, account);
    }));

    // Scoped, not global: a bare app.use(express.json()) would also consume
    // raw-body routes like the Stripe webhook (/api/funding/webhooks) and break
    // signature verification (pv-ufag).
    app.use('/api/auth/v1', express.json());

    const authenticationRoutes = new AuthenticationRoutes(internalAPI, accountAPI);
    authenticationRoutes.installHandlers(app, '/api/auth/v1');
  }
}
