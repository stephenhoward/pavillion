import { MailData } from '@/server/common/email/types';
import { EmailMessage, compileTemplate } from '@/server/common/email/message';
import { alertInstanceDomain } from '@/server/housekeeping/model/alert-instance-domain';
import { DISK_ALERT_GUIDE_URL } from '@/server/housekeeping/model/disk-alert-guide-url';

const textTemplate = compileTemplate('src/server/housekeeping', 'disk-warning.text.hbs');
const htmlTemplate = compileTemplate('src/server/housekeeping', 'disk-warning.html.hbs');

/**
 * Email message for disk space warning alerts.
 *
 * Sent when disk usage reaches the warning threshold (typically 80%).
 * Provides administrators with current usage statistics and recommended actions.
 */
export default class DiskWarningEmail extends EmailMessage {
  usagePercent: string;
  threshold: number;
  criticalThreshold: number;
  usedSpace: string;
  totalSpace: string;
  recipientEmail: string;

  constructor(
    usagePercent: number,
    threshold: number,
    criticalThreshold: number,
    usedSpace: string,
    totalSpace: string,
    recipientEmail: string,
  ) {
    super('disk_warning_email', textTemplate, htmlTemplate);
    this.usagePercent = usagePercent.toFixed(1);
    this.threshold = threshold;
    this.criticalThreshold = criticalThreshold;
    this.usedSpace = usedSpace;
    this.totalSpace = totalSpace;
    this.recipientEmail = recipientEmail;
  }

  buildMessage(language: string): MailData {
    const templateData = {
      domain: alertInstanceDomain(),
      usagePercent: this.usagePercent,
      threshold: this.threshold,
      criticalThreshold: this.criticalThreshold,
      usedSpace: this.usedSpace,
      totalSpace: this.totalSpace,
      guideUrl: DISK_ALERT_GUIDE_URL,
      // Read by the templates' `t` helper; without it every body renders in English.
      language,
    };

    return {
      emailAddress: this.recipientEmail,
      subject: this.renderSubject(language, templateData),
      textMessage: this.renderPlaintext(language, templateData),
      htmlMessage: this.renderHtml(language, templateData),
    };
  }
}
