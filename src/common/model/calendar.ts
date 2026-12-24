import { Model, TranslatedContentModel, TranslatedModel } from '@/common/model/model';
import { EventAudience, isEventAudience } from '@/common/model/events';
import { Media } from '@/common/model/media';

/**
 * Valid options for default date range on public calendar views, in the order
 * they are offered to the user. This is the single source of truth: server
 * validation, the date-range calculation and the settings dropdowns all derive
 * from it.
 */
export const DEFAULT_DATE_RANGES = [
  '1week',
  '2weeks',
  '1month',
  '3months',
  '6months',
  '9months',
  '12months',
] as const;

export type DefaultDateRange = typeof DEFAULT_DATE_RANGES[number];

/**
 * Type guard for values arriving from the API, the database or a form.
 */
export function isDefaultDateRange(value: unknown): value is DefaultDateRange {
  return DEFAULT_DATE_RANGES.includes(value as DefaultDateRange);
}

/**
 * Represents a calendar with multilingual content support.
 * Extends TranslatedModel to manage calendar content in different languages.
 */
class Calendar extends TranslatedModel<CalendarContent> {
  urlName: string = '';
  publicUrl: string = '';
  languages: string[] = ['en'];
  description: string = '';
  defaultDateRange: DefaultDateRange | null = null;
  widgetAllowedDomain: string | null = null;
  defaultEventImageId: string | null = null;
  defaultEventImage: Media | null = null;
  listed: boolean = true;
  /** The audience this calendar's new events start with. */
  defaultEventAudience: EventAudience = 'open';

  /**
   * Creates new content for a specified language.
   *
   * @param {string} language - The language code to create content for
   * @returns {CalendarContent} New content instance for the specified language
   * @protected
   */
  protected createContent(language: string): CalendarContent {
    return new CalendarContent(language);
  }

  /**
   * Constructor for Calendar.
   *
   * @param {string} [id] - Unique identifier for the calendar
   * @param {string} [urlName] - URL-friendly name for the calendar
   */
  constructor (id?: string, urlName?: string) {
    super(id);
    this.urlName = urlName ?? '';
  };

  /**
   * Converts the calendar to a plain JavaScript object.
   *
   * @returns {Record<string,any>} Plain object representation of the calendar
   */
  toObject(): Record<string,any> {
    return {
      id: this.id,
      urlName: this.urlName,
      publicUrl: this.publicUrl,
      description: this.description,
      languages: this.languages,
      defaultDateRange: this.defaultDateRange,
      widgetAllowedDomain: this.widgetAllowedDomain,
      defaultEventImageId: this.defaultEventImageId,
      defaultEventImage: this.defaultEventImage?.toObject() ?? null,
      // Owner/admin-tier field: public endpoints must strip via toPublicCalendarObject (or omit from allow-list projection).
      listed: this.listed,
      // Owner/admin-tier field, like `listed`.
      defaultEventAudience: this.defaultEventAudience,
      content: {
        ...this.droppedContentTombstones(),
        ...Object.fromEntries(
          Object.entries(this._content)
            .map(([language, strings]: [string, CalendarContent]) => [language, strings.toObject()]),
        ),
      },
    };
  };

  /**
   * Creates a Calendar instance from a plain object.
   *
   * @param {Record<string,any>} obj - Plain object containing calendar data
   * @returns {Calendar} A new Calendar instance
   */
  static fromObject(obj: Record<string,any>): Calendar {
    let calendar = new Calendar(obj.id, obj.urlName);
    calendar.publicUrl = obj.publicUrl || '';
    calendar.languages = obj.languages;
    calendar.description = obj.description;
    calendar.defaultDateRange = obj.defaultDateRange || null;
    calendar.widgetAllowedDomain = obj.widgetAllowedDomain || null;
    calendar.defaultEventImageId = obj.defaultEventImageId || null;
    calendar.defaultEventImage = obj.defaultEventImage ? Media.fromObject(obj.defaultEventImage) : null;
    // Default to true when the key is absent (backward compatibility with
    // serialized calendars from before the `listed` flag existed).
    calendar.listed = obj.listed === undefined ? true : Boolean(obj.listed);
    calendar.defaultEventAudience = isEventAudience(obj.defaultEventAudience) ? obj.defaultEventAudience : 'open';

    // Deserialize content if present
    if (obj.content && typeof obj.content === 'object') {
      for (const [language, contentObj] of Object.entries(obj.content)) {
        if (contentObj && typeof contentObj === 'object') {
          const content = CalendarContent.fromObject(
            { ...(contentObj as Record<string, any>), language },
          );
          calendar.addContent(content);
        }
      }
    }

    return calendar;
  }

  /**
   * Creates a deep copy of this calendar.
   *
   * @returns {Calendar} A new Calendar instance with the same properties
   */
  clone(): Calendar { return Calendar.fromObject(this.toObject()); }
};

/**
 * Content for a calendar in a specific language.
 * Implements TranslatedContentModel to support the translated model framework.
 */
class CalendarContent extends Model implements TranslatedContentModel {
  language: string = 'en';
  name: string = '';
  description: string = '';
  imageAlt: string = '';

  /**
   * Creates new content for a calendar in a specific language.
   *
   * @param {string} language - The language code for this content
   * @param {string} [name] - Optional name/title of the calendar
   * @param {string} [description] - Optional description of the calendar
   * @param {string} [imageAlt] - Optional alt text for the calendar's default event image
   */
  constructor( language: string, name?: string, description?: string, imageAlt?: string) {
    super();
    this.name = name ?? '';
    this.description = description ?? '';
    this.imageAlt = imageAlt ?? '';
    this.language = language;
  }

  /**
   * Creates a CalendarContent instance from a plain object.
   *
   * @param {Record<string, any>} obj - Plain object containing content data
   * @returns {CalendarContent} A new CalendarContent instance
   */
  static fromObject(obj: Record<string, any>): CalendarContent {
    return new CalendarContent(obj.language, obj.name, obj.description, obj.imageAlt);
  }

  /**
   * Converts the content to a plain JavaScript object.
   *
   * @returns {Record<string, any>} Plain object representation of the content
   */
  toObject(): Record<string, any> {
    return {
      language: this.language,
      name: this.name,
      description: this.description,
      imageAlt: this.imageAlt,
    };
  }

  /**
   * Determines if the content has any meaningful data.
   *
   * @returns {boolean} True if name, description, and imageAlt are all empty
   */
  isEmpty(): boolean {
    return this.name === '' && this.description === '' && this.imageAlt === '';
  }

  /**
   * The name and the description are what a consumer reads off a calendar's
   * selected content row. `imageAlt` is excluded: it describes the default
   * event image, is resolved per field at the render boundary, and a row
   * carrying only alt text would otherwise be chosen as this locale's content
   * and render a calendar with no description. See
   * {@link TranslatedContentModel.hasDisplayContent}.
   *
   * @returns {boolean} True if a name or a description is present
   */
  hasDisplayContent(): boolean {
    return this.name !== '' || this.description !== '';
  }
}

export { Calendar, CalendarContent };
