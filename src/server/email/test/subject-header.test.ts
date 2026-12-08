import { describe, it, expect } from 'vitest';
import nodemailer from 'nodemailer';

describe('subject header encoding', () => {
  it('never lets a subject inject a header or displace the body', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });

    const info = await transport.sendMail({
      from: 'from@example.com',
      to: 'to@example.com',
      subject: 'Report\r\nBcc: x\r\n\r\nbody',
      text: 'real body',
    });

    const raw = (info as unknown as { message: Buffer }).message.toString();
    const [headers, body] = raw.split('\n\n');

    expect(headers.split('\n').some(line => /^Bcc:/i.test(line))).toBe(false);
    expect(body).toContain('real body');
    expect(body).not.toMatch(/^body$/m);
  });
});
