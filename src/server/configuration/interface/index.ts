import SettingsService, { type SettingValue } from '@/server/configuration/service/settings';
import ServiceSettingEntity from '@/server/configuration/entity/settings';
import { DEFAULT_LANGUAGE_CODE, getDefaultEnabledLanguageCodes } from '@/common/i18n/languages';

/**
 * Implementation of the Configuration Internal API.
 * Aggregates functionality from ServiceSettings.
 */
export default class ConfigurationInterface {

  constructor() {}

  /**
   * Retrieves a setting value by key.
   *
   * First checks the in-memory typed config via SettingsService.
   * If not found there (e.g. for extension keys like moderation.*),
   * falls back to a direct database lookup.
   *
   * @param key - Setting key to look up
   * @returns The setting value as a string, or undefined if not found
   */
  async getSetting(key: string): Promise<string | undefined> {
    const value = (await SettingsService.getInstance()).get(key);
    if (value !== undefined) {
      return value.toString();
    }

    // Fall back to direct database lookup for extension keys
    // not tracked in the in-memory Config type (e.g. moderation.*)
    const entity = await ServiceSettingEntity.findByPk(key);
    return entity?.value ?? undefined;
  }

  /**
   * Checks a known setting's value without writing it.
   */
  isValidSetting(parameter: string, value: SettingValue): boolean {
    return SettingsService.isValidKnownSetting(parameter, value);
  }

  /**
   * Checks an instance description object without writing it.
   */
  isValidInstanceDescription(descriptions: Record<string, string>): boolean {
    return SettingsService.isValidInstanceDescription(descriptions);
  }

  /**
   * Checks an instance policy object without writing it.
   */
  isValidInstancePolicy(policies: Record<string, string>): boolean {
    return SettingsService.isValidInstancePolicy(policies);
  }

  async setSetting(parameter: string, value: SettingValue): Promise<boolean> {
    return (await SettingsService.getInstance()).set(parameter, value);
  }

  async getAllSettings(): Promise<Record<string, string>> {
    const settings = await SettingsService.getInstance();
    // Return commonly accessed settings
    return {
      registrationMode: settings.get('registrationMode')?.toString() || 'closed',
      siteTitle: settings.get('siteTitle')?.toString() || '',
    };
  }

  /**
   * Returns the instance default language code.
   *
   * @returns Promise resolving to the default language code
   */
  async getDefaultLanguage(): Promise<string> {
    try {
      const settings = await SettingsService.getInstance();
      const value = settings.get('defaultLanguage');
      if (value && typeof value === 'string') {
        return value;
      }
    }
    catch {
      // Settings unavailable — fall through
    }
    return DEFAULT_LANGUAGE_CODE;
  }

  /**
   * Returns the list of enabled language codes for this instance.
   *
   * @returns Promise resolving to array of enabled language codes
   */
  async getEnabledLanguages(): Promise<string[]> {
    try {
      const settings = await SettingsService.getInstance();
      return settings.getEnabledLanguages();
    }
    catch {
      return getDefaultEnabledLanguageCodes();
    }
  }

  /**
   * Returns the forced language override for all users, or null if not set.
   *
   * @returns Promise resolving to a language code or null
   */
  async getForceLanguage(): Promise<string | null> {
    try {
      const settings = await SettingsService.getInstance();
      return settings.getForceLanguage();
    }
    catch {
      return null;
    }
  }

  /**
   * Returns the instance description as a language-keyed object.
   *
   * @returns Promise resolving to a Record mapping language codes to description strings
   */
  async getInstanceDescription(): Promise<Record<string, string>> {
    try {
      const settings = await SettingsService.getInstance();
      return await settings.getInstanceDescription();
    }
    catch {
      return {};
    }
  }

  /**
   * Updates the instance description for all provided languages.
   *
   * @param descriptions - Language-keyed object of description strings
   * @returns Promise resolving to true if update succeeded
   */
  async setInstanceDescription(descriptions: Record<string, string>): Promise<boolean> {
    const settings = await SettingsService.getInstance();
    return settings.setInstanceDescription(descriptions);
  }

  /**
   * Returns the instance policy as a language-keyed object.
   *
   * @returns Promise resolving to a Record mapping language codes to policy strings
   */
  async getInstancePolicy(): Promise<Record<string, string>> {
    try {
      const settings = await SettingsService.getInstance();
      return await settings.getInstancePolicy();
    }
    catch {
      return {};
    }
  }

  /**
   * Updates the instance policy for all provided languages.
   *
   * @param policies - Language-keyed object of policy strings
   * @returns Promise resolving to true if update succeeded
   */
  async setInstancePolicy(policies: Record<string, string>): Promise<boolean> {
    const settings = await SettingsService.getInstance();
    return settings.setInstancePolicy(policies);
  }

}
