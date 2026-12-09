import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { MailData } from '@/server/common/email/types';
import { EmailMessage, compileTemplate } from '@/server/common/email/message';
import { publicUrl } from '@/server/common/helper/public-url';
import { calendarPath } from '@/common/routing/public-paths';

const textTemplate = compileTemplate('src/server/calendar', 'editor_notification_email.text.hbs');
const htmlTemplate = compileTemplate('src/server/calendar', 'editor_notification_email.html.hbs');

/**
 * Email message for notifying existing users they've been granted calendar editor access.
 * Used when the invited user already has an account.
 */
class EditorNotificationEmail extends EmailMessage {
  calendar: Calendar;
  inviter: Account;
  recipient: Account;
  message?: string;

  constructor(
    calendar: Calendar,
    inviter: Account,
    recipient: Account,
    message?: string,
  ) {
    super('editor_notification_email', textTemplate, htmlTemplate);
    this.calendar = calendar;
    this.inviter = inviter;
    this.recipient = recipient;
    this.message = message;
  }

  buildMessage(language: string): MailData {
    const calendarUrl = publicUrl(calendarPath(this.calendar.urlName));
    const calendarName = this.calendar.content(language).name;
    // Collaborator display name, never the email address; empty selects the no-inviter wording.
    const inviterName = this.inviter.displayName?.trim() || this.inviter.username || '';

    return {
      emailAddress: this.recipient.email,
      subject: this.renderSubject(language, {
        calendarName,
      }),
      textMessage: this.renderPlaintext(language, {
        calendarName,
        inviterName,
        message: this.message,
        calendarUrl,
      }, { multiline: ['message'] }),
      htmlMessage: this.renderHtml(language, {
        calendarName,
        inviterName,
        message: this.message,
        calendarUrl,
      }),
    };
  }
}

export default EditorNotificationEmail;
