import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import sinon from 'sinon';

import AdminCalendarService from '@/client/service/admin-calendar';

describe('AdminCalendarService', () => {
  let sandbox: sinon.SinonSandbox;
  let service: AdminCalendarService;
  let axiosGetStub: sinon.SinonStub;

  const pagination = { currentPage: 1, totalPages: 0, totalCount: 0, limit: 20 };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new AdminCalendarService();
    axiosGetStub = sandbox.stub(axios, 'get');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('sends the embedded without cover filter only when it is on', async () => {
    axiosGetStub.resolves({ data: { items: [], pagination, embeddedWithoutCoverCount: 0 } });

    await service.listCalendars({ embeddedWithoutCover: true });
    await service.listCalendars({ embeddedWithoutCover: false });

    expect(axiosGetStub.firstCall.args[0]).toBe('/api/v1/admin/calendars?embeddedWithoutCover=true');
    expect(axiosGetStub.secondCall.args[0]).toBe('/api/v1/admin/calendars');
  });

  it.each([5, 0, null])('returns an embedded without cover count of %s from the response', async (count) => {
    axiosGetStub.resolves({ data: { items: [], pagination, embeddedWithoutCoverCount: count } });

    const result = await service.listCalendars();

    expect(result).toEqual({ items: [], pagination, embeddedWithoutCoverCount: count });
  });
});
