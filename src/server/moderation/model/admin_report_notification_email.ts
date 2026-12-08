import { MailData } from '@/server/common/email/types';
import { EmailMessage, compileTemplate } from '@/server/common/email/message';
import { publicUrl } from '@/server/common/helper/public-url';
import { calendarReportsPath } from '@/server/common/helper/settings-links';

const textTemplate = compileTemplate('src/server/moderation', 'admin-report-notification.text.hbs');
const htmlTemplate = compileTemplate('src/server/moderation', 'admin-report-notification.html.hbs');

/**
 * Email message notifying a calendar owner that an administrator
 * has created a report about an event on their calendar.
 *
 * Includes priority indicator in the subject line, deadline display,
 * and a link to the calendar's Reports settings page.
 */
class AdminReportNotificationEmail extends EmailMessage {
  recipientEmail: string;
  eventName: string;
  calendarName: string;
  reportCategory: string;
  reportDescription: string;
  priority: string;
  deadline: string | null;
  calendarUrlName: string;
  instanceName: string;

  constructor(
    recipientEmail: string,
    eventName: string,
    calendarName: string,
    reportCategory: string,
    reportDescription: string,
    priority: string,
    deadline: string | null,
    calendarUrlName: string,
    instanceName: string,
  ) {
    super('admin_report_notification_email', textTemplate, htmlTemplate);
    this.recipientEmail = recipientEmail;
    this.eventName = eventName;
    this.calendarName = calendarName;
    this.reportCategory = reportCategory;
    this.reportDescription = reportDescription;
    this.priority = priority;
    this.deadline = deadline;
    this.calendarUrlName = calendarUrlName;
    this.instanceName = instanceName;
  }

  /**
   * Builds the complete email message with admin report details.
   *
   * @param language - Language code for translations
   * @returns Complete mail data ready for sending
   */
  buildMessage(language: string): MailData {
    const truncatedName = this.eventName.length > 100
      ? this.eventName.substring(0, 100) + '...'
      : this.eventName;

    const truncatedDescription = this.reportDescription.length > 200
      ? this.reportDescription.substring(0, 200) + '...'
      : this.reportDescription;

    const reviewUrl = publicUrl(calendarReportsPath(this.calendarUrlName));
    const priorityLabel = this.priority.toUpperCase();

    const templateData = {
      eventName: truncatedName,
      calendarName: this.calendarName,
      reportCategory: this.reportCategory,
      reportDescription: truncatedDescription,
      priority: this.priority,
      deadline: this.deadline,
      reviewUrl,
      language,
      instanceName: this.instanceName,
    };

    return {
      emailAddress: this.recipientEmail,
      subject: this.renderSubject(language, { priority: priorityLabel }),
      textMessage: this.renderPlaintext(language, templateData, { multiline: ['reportDescription'] }),
      htmlMessage: this.renderHtml(language, templateData),
    };
  }
}

export default AdminReportNotificationEmail;
