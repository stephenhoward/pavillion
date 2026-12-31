import config from 'config';
import express, { Request, Response } from 'express';
import ExpressHelper from '../../../common/helper/express';
import ConfigurationInterface from '@/server/configuration/interface';
import { createLogger } from '@/server/common/helper/logger';
import { limitConfigSiteByIp } from '@/server/common/middleware/rate-limiters';

const logger = createLogger('configuration');

// Settings keys whose values are serialized as JSON strings for storage
const JSON_SETTINGS = new Set(['enabledLanguages']);

// Allowlist of keys that may be updated via the API (key-value settings only)
const ALLOWED_SETTINGS = new Set(['registrationMode', 'defaultLanguage', 'enabledLanguages', 'forceLanguage', 'siteTitle', 'defaultDateRange']);

export default class SiteRouteHandlers {
  private service: ConfigurationInterface;
  constructor(service: ConfigurationInterface) {
    this.service = service;
  }
  installHandlers(app: express.Application, routePrefix: string): void {
    const router = express.Router();
    router.get('/site', limitConfigSiteByIp, this.getSettings.bind(this));
    router.post('/site', ExpressHelper.adminOnly, this.updateSettings.bind(this));
    app.use(routePrefix, router);
  }

  async getSettings(req: Request, res: Response): Promise<void> {
    res.json({
      registrationMode: await this.service.getSetting('registrationMode'),
      siteTitle: await this.service.getSetting('siteTitle'),
      defaultDateRange: await this.service.getSetting('defaultDateRange'),
      defaultLanguage: await this.service.getSetting('defaultLanguage'),
      domain: config.get('domain'),
      enabledLanguages: await this.service.getEnabledLanguages(),
      forceLanguage: await this.service.getForceLanguage(),
      instanceDescription: await this.service.getInstanceDescription(),
      instancePolicy: await this.service.getInstancePolicy(),
    });
  }

  async updateSettings(req: Request, res: Response): Promise<void> {
    try {
      // Check every value before writing any, so a rejected request changes nothing
      const invalidKey = this.findInvalidSetting(req.body);
      if (invalidKey) {
        res.status(400).json({ error: 'Invalid value for setting: "' + invalidKey + '"' });
        return;
      }

      // Handle instanceDescription separately via its dedicated content table
      if (req.body.instanceDescription !== undefined) {
        const success = await this.service.setInstanceDescription(req.body.instanceDescription);
        if (!success) {
          res.status(400).json({ error: 'Invalid value for setting: "instanceDescription"' });
          return;
        }
      }

      // Handle instancePolicy separately via its dedicated content table
      if (req.body.instancePolicy !== undefined) {
        const success = await this.service.setInstancePolicy(req.body.instancePolicy);
        if (!success) {
          res.status(400).json({ error: 'Invalid value for setting: "instancePolicy"' });
          return;
        }
      }

      // Handle key-value settings
      for ( const key in req.body ) {
        // Defense-in-depth: only process known, allowed setting keys
        if (!ALLOWED_SETTINGS.has(key)) {
          continue;
        }
        const value = this.toStoredValue(key, req.body[key]);
        const success = await this.service.setSetting(key, value);
        if (!success) {
          res.status(400).json({ error: 'Invalid value for setting: "' + key + '"' });
          return;
        }
      }

      res.status(200).json({ success: true });
      return;
    }
    catch (error) {
      logger.error({ err: error }, 'Error updating service settings');
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
  }

  /**
   * Returns the name of the first invalid setting in the request body, if any.
   */
  private findInvalidSetting(body: Request['body']): string | undefined {
    if (body.instanceDescription !== undefined && !this.service.isValidInstanceDescription(body.instanceDescription)) {
      return 'instanceDescription';
    }
    if (body.instancePolicy !== undefined && !this.service.isValidInstancePolicy(body.instancePolicy)) {
      return 'instancePolicy';
    }
    for (const key in body) {
      if (ALLOWED_SETTINGS.has(key) && !this.service.isValidSetting(key, this.toStoredValue(key, body[key]))) {
        return key;
      }
    }
    return undefined;
  }

  // Serialize complex values (arrays) to JSON strings for storage
  private toStoredValue(key: string, rawValue: any) {
    return JSON_SETTINGS.has(key) ? JSON.stringify(rawValue) : rawValue;
  }
}
