import { Model, Column, Table, BelongsTo, ForeignKey, DataType, PrimaryKey, HasMany } from 'sequelize-typescript';

import { Calendar, CalendarContent, DefaultDateRange } from '@/common/model/calendar';
import { isEventAudience } from '@/common/model/events';
import db from '@/server/common/entity/db';

@Table({ tableName: 'calendar' })
class CalendarEntity extends Model {

  @PrimaryKey
  @Column({ type: DataType.UUID })
  declare id: string;

  @Column({ type: DataType.STRING })
  declare url_name: string;

  @Column({ type: DataType.STRING })
  declare languages: string;

  @Column({ type: DataType.STRING })
  declare default_date_range: string;

  @Column({ type: DataType.STRING, allowNull: true })
  declare widget_allowed_domain: string | null;

  @Column({ type: DataType.UUID, allowNull: true })
  declare default_event_image_id: string | null;

  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: true })
  declare listed: boolean;

  /** Audience for the calendar's new events, one of EVENT_AUDIENCE_VALUES. */
  @Column({ type: DataType.STRING(16), allowNull: false, defaultValue: 'open' })
  declare default_event_audience: string;

  @HasMany(() => CalendarContentEntity)
  declare contentEntities: CalendarContentEntity[];

  /**
   * Association with MediaEntity defined programmatically in media.ts
   * to avoid circular dependency.
   */
  declare defaultEventImage: any;

  /**
   * Association with EventEntity defined programmatically in event.ts
   * to avoid circular dependency.
   */
  declare events: any[];

  toModel(): Calendar {
    let calendar = new Calendar( this.id, this.url_name );
    if ( ! this.languages ) {
      calendar.languages = [];
    }
    else {
      calendar.languages = this.languages.split(',');
    }
    calendar.defaultDateRange = this.default_date_range as DefaultDateRange || null;
    calendar.widgetAllowedDomain = this.widget_allowed_domain || null;
    calendar.defaultEventImageId = this.default_event_image_id || null;
    calendar.listed = this.listed;
    calendar.defaultEventAudience = isEventAudience(this.default_event_audience) ? this.default_event_audience : 'open';

    if (this.defaultEventImage) {
      calendar.defaultEventImage = this.defaultEventImage.toModel();
    }

    // Load content from associated content entities if available
    if (this.contentEntities && this.contentEntities.length > 0) {
      for (const contentEntity of this.contentEntities) {
        calendar.addContent(contentEntity.toModel());
      }
    }

    return calendar;
  };

  static fromModel(calendar: Calendar): CalendarEntity {
    return CalendarEntity.build({
      id: calendar.id,
      url_name: calendar.urlName,
      languages: calendar.languages.join(','),
      default_date_range: calendar.defaultDateRange,
      widget_allowed_domain: calendar.widgetAllowedDomain,
      default_event_image_id: calendar.defaultEventImageId,
      listed: calendar.listed,
      default_event_audience: calendar.defaultEventAudience,
    });
  }
};

@Table({ tableName: 'calendar_content' })
class CalendarContentEntity extends Model {
  @PrimaryKey
  @Column({ type: DataType.UUID })
  declare id: string;

  @ForeignKey(() => CalendarEntity)
  @Column({ type: DataType.UUID })
  declare calendar_id: string;

  @Column({ type: DataType.STRING })
  declare language: string;

  /**
   * name, description and image_alt are all nullable at the database level.
   * Null and empty string both mean "no value in this language", so the model
   * normalizes null to '' rather than carrying the distinction upward.
   */
  @Column({ type: DataType.STRING })
  declare name: string | null;

  @Column({ type: DataType.TEXT })
  declare description: string | null;

  @Column({ type: DataType.TEXT })
  declare image_alt: string | null;

  @BelongsTo(() => CalendarEntity)
  declare calendar: CalendarEntity;

  toModel(): CalendarContent {
    let content = new CalendarContent( this.language );
    content.name = this.name ?? '';
    content.description = this.description ?? '';
    content.imageAlt = this.image_alt ?? '';

    return content;
  }

  static fromModel(content: CalendarContent): CalendarContentEntity {
    return CalendarContentEntity.build({
      language: content.language as string,
      name: content.name,
      description: content.description,
      image_alt: content.imageAlt,
    });
  }
};

db.addModels([CalendarEntity, CalendarContentEntity]);

export {
  CalendarEntity,
  CalendarContentEntity,
};
