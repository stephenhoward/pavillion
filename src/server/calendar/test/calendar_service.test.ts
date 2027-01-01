import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { Op, UniqueConstraintError } from 'sequelize';

import { Account } from '@/common/model/account';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarEditor } from '@/common/model/calendar_editor';
import AccountInvitation from '@/common/model/invitation';
import { CalendarEntity, CalendarContentEntity } from '@/server/calendar/entity/calendar';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import { AccountEntity } from '@/server/common/entity/account';
import CalendarService from '@/server/calendar/service/calendar';
import { UrlNameAlreadyExistsError, InvalidUrlNameError, CalendarNotFoundError } from '@/common/exceptions/calendar';
import { ValidationError } from '@/common/exceptions/base';
import { MediaNotFoundError } from '@/common/exceptions/media';
import { CalendarEditorPermissionError, EditorAlreadyExistsError } from '@/common/exceptions/editor';
import { MediaEntity } from '@/server/media/entity/media';
import db from '@/server/common/entity/db';
import { initI18Next } from '@/server/common/test/lib/i18next';

// The send-failure case builds a real editor notification email before the stubbed send rejects.
initI18Next();

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type CalendarInternals = {
  sendEditorNotificationEmail: CalendarService['sendEditorNotificationEmail'];
  grantRemoteEditorAccess: CalendarService['grantRemoteEditorAccess'];
};
const calendarInternals = (s: CalendarService) => s as unknown as CalendarInternals;

describe('isValidUrlName', () => {

  let sandbox = sinon.createSandbox();
  let service: CalendarService;
  beforeEach(() => {
    service = new CalendarService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return false if urlName is invalid', async () => {
    const tests: [string,boolean][] = [
      ['_noleadunderscore', false],
      ['thisisamuchtoolongusername', false],
      ['no spaces allowed', false],
      ['illegal@character', false],
      ['legalusername', true],
      ['9alsolegal', true],
      ['alsolegal_', true],
      // Hyphen tests - allowed in middle but not at start or end
      ['my-calendar', true],
      ['test-calendar-name', true],
      ['my_test-calendar', true],
      ['-noleadhyphen', false],
      ['notrailinghyphen-', false],
      ['-bothinvalid-', false],
    ];
    for( let test of tests) {
      expect(service.isValidUrlName(test[0])).toBe(test[1]);
    }
  });
});

describe('setUrlName', () => {
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();
  let service: CalendarService;
  let editableCalendarsStub: sinon.SinonStub;
  let cal: Calendar;
  let acct: Account;

  beforeEach(() => {
    cal = new Calendar('testCalendarId', 'testme');
    acct = new Account('testAccountId', 'testme', 'testme');
    service = new CalendarService();
    editableCalendarsStub = sandbox.stub(service, 'userCanModifyCalendar');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should skip permission check if user is admin', async () => {
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    const calendarCheckExistingStub = sandbox.stub(CalendarEntity, 'findOne');
    const calendarUpdateStub = sandbox.stub(CalendarEntity.prototype, 'update');
    calendarFindStub.resolves(CalendarEntity.fromModel(cal));

    acct.roles = ['admin'];
    await service.setUrlName(acct, cal, 'validname');

    expect(editableCalendarsStub.called).toBe(false);
    expect(calendarCheckExistingStub.called).toBe(true);
    expect(calendarUpdateStub.called).toBe(true);
  });

  it('should fail if user not allowed to edit calendar', async () => {
    editableCalendarsStub.resolves(false);
    await expect( () => service.setUrlName(acct, cal, 'validname') ).rejects.toThrowError('Permission denied');
    expect(editableCalendarsStub.called).toBe(true);
  });

  it('should throw an error if urlName is invalid', async () => {
    editableCalendarsStub.resolves(true);
    await expect( () => service.setUrlName(acct, cal, '_noleadunderscore') ).rejects.toThrowError('Invalid Calendar URL name');
  });

  it('should throw an error if urlName already exists', async () => {
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    const calendarCheckStub = sandbox.stub(CalendarEntity, 'findOne');
    calendarFindStub.resolves(CalendarEntity.fromModel(cal));
    calendarCheckStub.resolves(CalendarEntity.build({ id: 'otherCalendarId', url_name: 'validname' }));
    editableCalendarsStub.resolves(true);

    await expect( () => service.setUrlName(acct, cal, 'validname') ).rejects.toThrowError('Calendar URL name already exists');
  });

  it('should throw an error if calendar not found', async () => {
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    calendarFindStub.resolves(null);
    editableCalendarsStub.resolves(true);

    await expect( () => service.setUrlName(acct, cal, 'validname') ).rejects.toThrowError(CalendarNotFoundError);
  });

  it('should return without work if name already matches', async () => {
    cal.urlName = 'validname';

    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    const calendarCheckStub = sandbox.stub(CalendarEntity, 'findOne');
    const calendarUpdateStub = sandbox.stub(CalendarEntity.prototype, 'update');
    calendarFindStub.resolves(CalendarEntity.fromModel(cal));
    calendarCheckStub.resolves(undefined);
    editableCalendarsStub.resolves(true);

    await service.setUrlName(acct, cal, 'validname');
    expect(calendarUpdateStub.called).toBe(false);
  });

  it('should update url name of calendar', async () => {
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    const calendarCheckStub = sandbox.stub(CalendarEntity, 'findOne');
    const calendarUpdateStub = sandbox.stub(CalendarEntity.prototype, 'update');
    calendarFindStub.resolves(CalendarEntity.fromModel(cal));
    calendarCheckStub.resolves(undefined);
    editableCalendarsStub.resolves(true);

    await service.setUrlName(acct, cal, 'validname');

    expect(calendarUpdateStub.calledWith({ url_name: 'validname' })).toBe(true);
    expect(cal.urlName).toBe('validname');
  });

});

describe('getCalendar', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return a Calendar model if found', async () => {
    const testId = '550e8400-e29b-41d4-a716-446655440000';
    const cal = new Calendar(testId, 'testme');
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    calendarFindStub.resolves(CalendarEntity.fromModel(cal));

    const result = await service.getCalendar(testId);

    expect(result).not.toBeNull();
    expect(result?.id).toBe(testId);
    expect(result?.urlName).toBe('testme');
    expect(calendarFindStub.calledWith(testId)).toBe(true);
  });

  it('should return null if calendar not found', async () => {
    const nonExistentId = '550e8400-e29b-41d4-a716-446655440001';
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');
    calendarFindStub.resolves(null);

    const result = await service.getCalendar(nonExistentId);

    expect(result).toBeNull();
    expect(calendarFindStub.calledWith(nonExistentId)).toBe(true);
  });

  it('should return null for non-UUID input without querying database', async () => {
    const calendarFindStub = sandbox.stub(CalendarEntity, 'findByPk');

    const result = await service.getCalendar('not-a-uuid');

    expect(result).toBeNull();
    expect(calendarFindStub.called).toBe(false);
  });
});

describe('editableCalendarsForUser', () => {
  let sandbox: sinon.SinonSandbox;
  let acct: Account;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    acct = new Account('testAccountId', 'testme', 'testme');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return list of calendars for user', async () => {
    const cal1 = new Calendar('cal1', 'calendar1');
    const cal2 = new Calendar('cal2', 'calendar2');

    // Stub CalendarMemberEntity.findAll to return memberships with included calendar
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal1',
        account_id: 'testAccountId',
        role: 'owner',
        calendar: CalendarEntity.fromModel(cal1),
      } as any,
      {
        calendar_id: 'cal2',
        account_id: 'testAccountId',
        role: 'editor',
        calendar: CalendarEntity.fromModel(cal2),
      } as any,
    ]);

    const result = await service.editableCalendarsForUser(acct);

    expect(result).toHaveLength(2);
    expect(result[0].id).toBe('cal1');
    expect(result[1].id).toBe('cal2');
  });

  it('should return empty array if no calendars found', async () => {
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([]);

    const result = await service.editableCalendarsForUser(acct);

    expect(result).toHaveLength(0);
  });

  it('should combine owned calendars and editor relationships', async () => {
    const cal1 = new Calendar('cal1', 'calendar1');
    const cal2 = new Calendar('cal2', 'calendar2');

    // Stub CalendarMemberEntity.findAll to return both owner and editor memberships
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal1',
        account_id: 'testAccountId',
        role: 'owner',
        calendar: CalendarEntity.fromModel(cal1),
      } as any,
      {
        calendar_id: 'cal2',
        account_id: 'testAccountId',
        role: 'editor',
        calendar: CalendarEntity.fromModel(cal2),
      } as any,
    ]);

    const result = await service.editableCalendarsForUser(acct);

    expect(result).toHaveLength(2);
    expect(result.map(c => c.id)).toContain('cal1');
    expect(result.map(c => c.id)).toContain('cal2');
  });
});

describe('userCanModifyCalendar', () => {
  let sandbox: sinon.SinonSandbox;
  let acct: Account;
  let cal: Calendar;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    acct = new Account('testAccountId', 'testme', 'testme');
    cal = new Calendar('testCalendarId', 'testme');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return true if user is admin', async () => {
    acct.roles = ['admin'];
    const editableCalendarsStub = sandbox.stub(service, 'editableCalendarsForUser');

    const result = await service.userCanModifyCalendar(acct, cal);

    expect(result).toBe(true);
    expect(editableCalendarsStub.called).toBe(false);
  });

  it('should return true if user owns the calendar', async () => {
    const userCanEditCalendarStub = sandbox.stub(service, 'userCanEditCalendar');
    userCanEditCalendarStub.resolves(true);

    const result = await service.userCanModifyCalendar(acct, cal);

    expect(result).toBe(true);
    expect(userCanEditCalendarStub.calledWith(acct.id, cal.id)).toBe(true);
  });

  it('should return false if user has no calendars', async () => {
    const userCanEditCalendarStub = sandbox.stub(service, 'userCanEditCalendar');
    userCanEditCalendarStub.resolves(false);

    const result = await service.userCanModifyCalendar(acct, cal);

    expect(result).toBe(false);
    expect(userCanEditCalendarStub.calledWith(acct.id, cal.id)).toBe(true);
  });

  it('should return false if user does not own the calendar', async () => {
    const userCanEditCalendarStub = sandbox.stub(service, 'userCanEditCalendar');
    userCanEditCalendarStub.resolves(false);

    const result = await service.userCanModifyCalendar(acct, cal);

    expect(result).toBe(false);
    expect(userCanEditCalendarStub.calledWith(acct.id, cal.id)).toBe(true);
  });
});

describe('getCalendarByName', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return a Calendar model if found by name', async () => {
    const cal = new Calendar('testCalendarId', 'testme');
    const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne');
    calendarFindOneStub.resolves(CalendarEntity.fromModel(cal));

    const result = await service.getCalendarByName('testme');

    expect(result).not.toBeNull();
    expect(result?.id).toBe('testCalendarId');
    expect(result?.urlName).toBe('testme');
  });

  it('should return null if calendar not found by name', async () => {
    const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne');
    calendarFindOneStub.resolves(null);

    const result = await service.getCalendarByName('nonexistent');

    expect(result).toBeNull();
  });

  // getCalendarByName gates on isResolvableCalendarUrlName; createCalendar
  // claims through isClaimableCalendarUrlName. Swap either predicate for the
  // other and its half of the pair below fails.
  it.each(['admin', 'feed', 'discover', 'inbox'])(
    'should resolve a calendar stored under the reserved name %s',
    async (urlName) => {
      const cal = new Calendar('reservedCalendarId', urlName);
      const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne');
      calendarFindOneStub.resolves(CalendarEntity.fromModel(cal));

      const result = await service.getCalendarByName(urlName);

      expect(result).not.toBeNull();
      expect(result?.urlName).toBe(urlName);
      expect(calendarFindOneStub.firstCall.args[0]).toHaveProperty('where', { url_name: urlName });
    },
  );

  it.each(['admin', 'feed', 'discover', 'inbox'])(
    'should still refuse to create a new calendar named %s',
    async (urlName) => {
      // The other half of the pair above: lookup is loosened, claiming is not.
      const account = new Account('account-id');

      await expect(
        service.createCalendar(account, urlName, 'Test Calendar'),
      ).rejects.toThrow(InvalidUrlNameError);
    },
  );

  it('should return null without querying when the name is malformed', async () => {
    const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne');

    expect(await service.getCalendarByName('no spaces allowed')).toBeNull();
    expect(await service.getCalendarByName('-noleadhyphen')).toBeNull();
    expect(calendarFindOneStub.called).toBe(false);
  });

  it('should include CalendarContentEntity in the query to populate content', async () => {
    const cal = new Calendar('testCalendarId', 'testme');
    const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne');
    calendarFindOneStub.resolves(CalendarEntity.fromModel(cal));

    await service.getCalendarByName('testme');

    // Verify the query includes CalendarContentEntity so content is eagerly loaded
    const callArgs = calendarFindOneStub.firstCall.args[0];
    expect(callArgs).toHaveProperty('include');
    expect(callArgs.include).toContain(CalendarContentEntity);
  });
});

describe('getPrimaryCalendarForUser', () => {
  let sandbox: sinon.SinonSandbox;
  let acct: Account;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    acct = new Account('testAccountId', 'testme', 'testme');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return primary calendar for user if found', async () => {
    const cal = new Calendar('testCalendarId', 'testme');

    // The `order: [['created_at', 'ASC']]` assertion below guarantees a
    // deterministic pick when an account owns multiple owner memberships,
    // which the federation Flag courier in ModerationService.forwardReport
    // depends on for stable signing identity.
    const memberFindOneStub = sandbox.stub(CalendarMemberEntity, 'findOne');
    memberFindOneStub.resolves({
      calendar_id: 'testCalendarId',
      account_id: 'testAccountId',
      role: 'owner',
      calendar: CalendarEntity.fromModel(cal),
    } as any);

    const result = await service.getPrimaryCalendarForUser(acct);

    expect(result).not.toBeNull();
    expect(result?.id).toBe('testCalendarId');
    expect(memberFindOneStub.calledWith({
      where: { account_id: 'testAccountId', role: 'owner' },
      include: [{
        model: CalendarEntity,
        as: 'calendar',
        include: [CalendarContentEntity, { model: MediaEntity, as: 'defaultEventImage', required: false, where: { status: 'approved' } }],
      }],
      order: [['created_at', 'ASC']],
    })).toBe(true);
  });

  it('should return null if no calendar found for user', async () => {
    const memberFindOneStub = sandbox.stub(CalendarMemberEntity, 'findOne');
    memberFindOneStub.resolves(null);

    const result = await service.getPrimaryCalendarForUser(acct);

    expect(result).toBeNull();
    expect(memberFindOneStub.calledWith({
      where: { account_id: 'testAccountId', role: 'owner' },
      include: [{
        model: CalendarEntity,
        as: 'calendar',
        include: [CalendarContentEntity, { model: MediaEntity, as: 'defaultEventImage', required: false, where: { status: 'approved' } }],
      }],
      order: [['created_at', 'ASC']],
    })).toBe(true);
  });

});

describe('createCalendar', () => {
  let sandbox: sinon.SinonSandbox;
  let acct: Account;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    acct = new Account('testAccountId', 'testme', 'testme');

    // Stub db.sequelize.transaction to execute the callback directly
    sandbox.stub(db, 'transaction').callsFake(async (callback: any) => {
      const fakeTransaction = {};
      return callback(fakeTransaction);
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should throw error if URL name is invalid', async () => {
    const isValidUrlNameStub = sandbox.stub(service, 'isValidUrlName').returns(false);

    await expect(() => service.createCalendar(acct, '_invalid')).rejects.toThrow(InvalidUrlNameError);
    expect(isValidUrlNameStub.calledWith('_invalid')).toBe(true);
  });

  it('should throw error if URL name already exists', async () => {
    sandbox.stub(service, 'isValidUrlName').returns(true);
    const existingCalendar = CalendarEntity.build({ id: 'existingId', url_name: 'existingname' });
    const calendarFindOneStub = sandbox.stub(CalendarEntity, 'findOne').resolves(existingCalendar);

    await expect(() => service.createCalendar(acct, 'existingname')).rejects.toThrow(UrlNameAlreadyExistsError);
    expect(calendarFindOneStub.calledWith({ where: { url_name: 'existingname' } })).toBe(true);
  });

  it('should create calendar with specified URL name in a transaction', async () => {
    sandbox.stub(service, 'isValidUrlName').returns(true);
    sandbox.stub(CalendarEntity, 'findOne').resolves(null);
    const calendarCreateStub = sandbox.stub(CalendarEntity, 'create');
    const memberCreateStub = sandbox.stub(CalendarMemberEntity, 'create');
    const createdCalendarEntity = CalendarEntity.build({
      id: 'newCalendarId',
      url_name: 'newcal',
      languages: 'en',
    });
    calendarCreateStub.resolves(createdCalendarEntity);
    memberCreateStub.resolves({} as any);

    const result = await service.createCalendar(acct, 'newcal');

    expect(result).not.toBeNull();
    expect(result.id).toBe('newCalendarId');
    expect(result.urlName).toBe('newcal');
    expect(calendarCreateStub.calledOnce).toBe(true);
    const createArgs = calendarCreateStub.firstCall.args[0];
    // CalendarEntity no longer has account_id - ownership is tracked in CalendarMemberEntity
    expect(createArgs).not.toHaveProperty('account_id');
    expect(createArgs).toHaveProperty('url_name', 'newcal');
    // Verify CalendarMemberEntity.create was called for the owner row
    expect(memberCreateStub.calledOnce).toBe(true);
    const memberArgs = memberCreateStub.firstCall.args[0];
    expect(memberArgs).toHaveProperty('account_id', 'testAccountId');
    expect(memberArgs).toHaveProperty('role', 'owner');
  });

  it('should create calendar with name if provided', async () => {
    sandbox.stub(service, 'isValidUrlName').returns(true);
    sandbox.stub(CalendarEntity, 'findOne').resolves(null);
    const calendarCreateStub = sandbox.stub(CalendarEntity, 'create');
    const memberCreateStub = sandbox.stub(CalendarMemberEntity, 'create');
    const createdCalendarEntity = CalendarEntity.build({
      id: 'newCalendarId',
      url_name: 'newcal',
      languages: 'en',
    });
    calendarCreateStub.resolves(createdCalendarEntity);
    memberCreateStub.resolves({} as any);
    const createCalendarContentStub = sandbox.stub(service, 'createCalendarContent').resolves({} as any);

    const result = await service.createCalendar(acct, 'newcal', 'My Calendar');

    expect(result).not.toBeNull();
    expect(result.id).toBe('newCalendarId');
    expect(createCalendarContentStub.calledOnce).toBe(true);
    const contentArg = createCalendarContentStub.firstCall.args[1];
    expect(contentArg.name).toBe('My Calendar');
  });
});

describe('createCalendarContent', () => {
  let sandbox: sinon.SinonSandbox;
  let calendarContent: CalendarContent;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    calendarContent = new CalendarContent('en', 'Test Calendar', 'A test calendar');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should update existing content if found for language', async () => {
    const existingContent = CalendarContentEntity.build({
      id: 'existingContentId',
      calendar_id: 'calendarId',
      language: 'en',
      name: 'Old Name',
      description: 'Old description',
    });

    const contentFindOneStub = sandbox.stub(CalendarContentEntity, 'findOne').resolves(existingContent);
    const contentUpdateStub = sandbox.stub(existingContent, 'update').resolves(existingContent);

    const result = await service.createCalendarContent('calendarId', calendarContent);

    expect(contentFindOneStub.calledWith({
      where: {
        calendar_id: 'calendarId',
        language: 'en',
      },
    })).toBe(true);

    expect(contentUpdateStub.calledWith({
      name: 'Test Calendar',
      description: 'A test calendar',
      image_alt: '',
    })).toBe(true);

    expect(result).toBe(existingContent);
  });

  it('should create new content if none exists for language', async () => {
    const contentFindOneStub = sandbox.stub(CalendarContentEntity, 'findOne').resolves(null);
    const contentCreateStub = sandbox.stub(CalendarContentEntity, 'create');
    const newContent = CalendarContentEntity.build({
      id: 'newContentId',
      calendar_id: 'calendarId',
      language: 'en',
      name: 'Test Calendar',
      description: 'A test calendar',
    });
    contentCreateStub.resolves(newContent);

    await service.createCalendarContent('calendarId', calendarContent);

    expect(contentFindOneStub.calledWith({
      where: {
        calendar_id: 'calendarId',
        language: 'en',
      },
    })).toBe(true);

    expect(contentCreateStub.calledOnce).toBe(true);
    const createArg = contentCreateStub.firstCall.args[0];
    expect(createArg).toHaveProperty('calendar_id', 'calendarId');
    expect(createArg).toHaveProperty('language', 'en');
    expect(createArg).toHaveProperty('name', 'Test Calendar');
    expect(createArg).toHaveProperty('description', 'A test calendar');
  });
});
describe('Calendar Ownership and Editor Permissions', () => {
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();
  let service: CalendarService;
  let calendar: Calendar;
  let owner: Account;
  let nonOwner: Account;
  let admin: Account;
  let mockAccountsInterface: any;

  beforeEach(() => {
    // Create mock AccountsInterface
    mockAccountsInterface = {
      getAccountById: sandbox.stub(),
    };

    service = new CalendarService(mockAccountsInterface);
    calendar = new Calendar('cal-id', 'test-calendar');
    owner = new Account('owner-id', 'owner', 'owner@test.com');
    nonOwner = new Account('user-id', 'user', 'user@test.com');
    admin = new Account('admin-id', 'admin', 'admin@test.com');
    admin.roles = ['admin'];

    // Set up default account lookups
    mockAccountsInterface.getAccountById.withArgs('owner-id').resolves(owner);
    mockAccountsInterface.getAccountById.withArgs('user-id').resolves(nonOwner);
    mockAccountsInterface.getAccountById.withArgs('admin-id').resolves(admin);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('isCalendarOwner', () => {
    it('should return true for calendar owner', async () => {
      // Stub CalendarMemberEntity.findOne to return an owner membership
      const memberFindOneStub = sandbox.stub(CalendarMemberEntity, 'findOne');
      memberFindOneStub.resolves({
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
      } as any);

      const result = await service.isCalendarOwner(owner, calendar);
      expect(result).toBe(true);
      expect(memberFindOneStub.calledWith({
        where: {
          calendar_id: 'cal-id',
          account_id: 'owner-id',
          role: 'owner',
        },
      })).toBe(true);
    });

    it('should return false for non-owner', async () => {
      const memberFindOneStub = sandbox.stub(CalendarMemberEntity, 'findOne');
      memberFindOneStub.resolves(null);

      const result = await service.isCalendarOwner(nonOwner, calendar);
      expect(result).toBe(false);
    });

    it('should return false when calendar not found', async () => {
      const memberFindOneStub = sandbox.stub(CalendarMemberEntity, 'findOne');
      memberFindOneStub.resolves(null);

      const result = await service.isCalendarOwner(owner, calendar);
      expect(result).toBe(false);
    });
  });

  describe('canViewCalendarEditors', () => {
    it('should return true for admin', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      getCalendarStub.resolves(calendar);

      const result = await service.canViewCalendarEditors(admin, calendar.id);
      expect(result).toBe(true);
    });

    it('should return true for calendar owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');
      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);

      const result = await service.canViewCalendarEditors(owner, calendar.id);
      expect(result).toBe(true);
      expect(isOwnerStub.calledWith(owner, calendar)).toBe(true);
    });

    it('should return false for non-owner non-admin', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');
      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(false);

      const result = await service.canViewCalendarEditors(nonOwner, calendar.id);
      expect(result).toBe(false);
    });
  });

  describe('grantEditAccess', () => {
    it('should succeed for calendar owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');
      const memberCreateStub = sandbox.stub(CalendarMemberEntity, 'create');
      const mockSendEmailStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);
      memberCreateStub.resolves({} as any);

      const result = await service.grantEditAccess(owner, 'cal-id', new Account('user-id'), { notify: 'email' });
      expect(result).toBeInstanceOf(CalendarEditor);
      expect(memberCreateStub.called).toBe(true);
      expect(mockSendEmailStub.called).toBe(true);
    });

    it('should fail for non-owner non-admin', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(false);

      await expect(service.grantEditAccess(nonOwner, 'cal-id', new Account('owner-id'), { notify: 'email' }))
        .rejects.toThrow('Only calendar owner can grant editor access');
    });

    it('should succeed for admin even if not owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const memberCreateStub = sandbox.stub(CalendarMemberEntity, 'create');
      const mockSendEmailStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail');

      getCalendarStub.resolves(calendar);
      memberCreateStub.resolves({} as any);

      const result = await service.grantEditAccess(admin, 'cal-id', new Account('user-id'), { notify: 'email' });
      expect(result).toBeInstanceOf(CalendarEditor);
      expect(memberCreateStub.called).toBe(true);
      expect(mockSendEmailStub.called).toBe(true);
    });
  });

  describe('grantEditAccessByEmail', () => {
    let editor: Account;

    beforeEach(() => {
      editor = new Account('editor-id', 'editor', 'editor@test.com');
      mockAccountsInterface.getAccountByEmail = sandbox.stub().resolves(null);
      mockAccountsInterface.getAccountByEmail.withArgs('editor@test.com').resolves(editor);
      mockAccountsInterface.inviteNewAccount = sandbox.stub().resolves(new AccountInvitation('invitation-id', 'new@test.com', owner));
    });

    it.each([
      ['a registered address', 'editor@test.com'],
      ['an unregistered address', 'new@test.com'],
      ['a federated address', 'Admin@beta.federation.local'],
    ])('should refuse a non-owner before any account lookup for %s', async (_label, email) => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(false);
      const remoteStub = sandbox.stub(calendarInternals(service), 'grantRemoteEditorAccess');

      await expect(service.grantEditAccessByEmail(nonOwner, 'cal-id', email))
        .rejects.toThrow(CalendarEditorPermissionError);
      expect((mockAccountsInterface.getAccountByEmail as sinon.SinonStub).called).toBe(false);
      expect((mockAccountsInterface.inviteNewAccount as sinon.SinonStub).called).toBe(false);
      expect(remoteStub.called).toBe(false);
    });

    it('should report an unknown calendar before any account lookup', async () => {
      sandbox.stub(service, 'getCalendar').resolves(null);

      await expect(service.grantEditAccessByEmail(nonOwner, 'cal-id', 'editor@test.com'))
        .rejects.toThrow(CalendarNotFoundError);
      expect((mockAccountsInterface.getAccountByEmail as sinon.SinonStub).called).toBe(false);
    });

    it.each([
      ['grant an existing account', 'editor@test.com', 'editor'],
      ['invite a new person', 'new@test.com', 'invitation'],
    ])('should let an administrator who is not the owner %s', async (_label, email, type) => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(false);
      sandbox.stub(CalendarMemberEntity, 'create').resolves({} as any);
      sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      const result = await service.grantEditAccessByEmail(admin, 'cal-id', email);

      expect(result.type).toBe(type);
    });

    it('should send one notification email to an existing account it grants', async () => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(true);
      sandbox.stub(CalendarMemberEntity, 'create').resolves({} as any);
      const sendStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      const result = await service.grantEditAccessByEmail(owner, 'cal-id', 'editor@test.com', 'Welcome aboard');

      expect(result.type).toBe('editor');
      expect(sendStub.calledOnce).toBe(true);
      expect(sendStub.firstCall.args).toEqual([calendar, owner, editor, 'Welcome aboard']);
    });

    it('should send no notification email when the account is already an editor', async () => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(true);
      sandbox.stub(CalendarMemberEntity, 'create').rejects(new UniqueConstraintError({}));
      const sendStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      await expect(service.grantEditAccessByEmail(owner, 'cal-id', 'editor@test.com'))
        .rejects.toThrow(EditorAlreadyExistsError);
      expect(sendStub.called).toBe(false);
    });

    it('should send no notification email when the grant is refused', async () => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(false);
      const createStub = sandbox.stub(CalendarMemberEntity, 'create');
      const sendStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      await expect(service.grantEditAccessByEmail(nonOwner, 'cal-id', 'editor@test.com'))
        .rejects.toThrow(CalendarEditorPermissionError);
      expect(createStub.called).toBe(false);
      expect(sendStub.called).toBe(false);
    });

    it('should send no notification email when it invites a new person', async () => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(true);
      const sendStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      const result = await service.grantEditAccessByEmail(owner, 'cal-id', 'new@test.com');

      expect(result.type).toBe('invitation');
      expect(sendStub.called).toBe(false);
    });

    it('should send no notification email when it grants a remote editor', async () => {
      sandbox.stub(service, 'getCalendar').resolves(calendar);
      sandbox.stub(service, 'isCalendarOwner').resolves(true);
      const remoteStub = sandbox.stub(calendarInternals(service), 'grantRemoteEditorAccess')
        .resolves({ type: 'remote_editor', data: {} } as any);
      const sendStub = sandbox.stub(calendarInternals(service), 'sendEditorNotificationEmail').resolves();

      const result = await service.grantEditAccessByEmail(owner, 'cal-id', 'Admin@beta.federation.local');

      expect(result.type).toBe('remote_editor');
      expect(remoteStub.calledOnce).toBe(true);
      expect(sendStub.called).toBe(false);
    });

    it('should still grant when the notification email fails to send', async () => {
      const sendEmail = sandbox.stub().rejects(new Error('mail server unavailable'));
      const mailingService = new CalendarService(mockAccountsInterface, { sendEmail } as any);
      sandbox.stub(mailingService, 'getCalendar').resolves(calendar);
      sandbox.stub(mailingService, 'isCalendarOwner').resolves(true);
      const createStub = sandbox.stub(CalendarMemberEntity, 'create').resolves({} as any);

      const result = await mailingService.grantEditAccessByEmail(owner, 'cal-id', 'editor@test.com');

      expect(result.type).toBe('editor');
      expect(createStub.calledOnce).toBe(true);
      expect(sendEmail.calledOnce).toBe(true);
      expect(sendEmail.firstCall.args[0].emailAddress).toBe('editor@test.com');
    });
  });

  describe('removeEditAccess', () => {
    it('should succeed for calendar owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');
      const memberDestroyStub = sandbox.stub(CalendarMemberEntity, 'destroy');

      getCalendarStub.resolves(calendar);
      isOwnerStub.withArgs(owner, calendar).resolves(true);
      isOwnerStub.withArgs(nonOwner, calendar).resolves(false);
      memberDestroyStub.resolves(1); // One record deleted

      const result = await service.removeEditAccess(owner, 'cal-id', 'user-id');
      expect(result).toBe(true);
      expect(memberDestroyStub.called).toBe(true);
    });

    it('should fail for non-owner non-admin attempting to revoke another user', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(false);

      await expect(service.removeEditAccess(nonOwner, 'cal-id', 'owner-id'))
        .rejects.toThrow('Permission denied: only calendar owner or the editor themselves can revoke edit access');
    });

    it('should allow self-revocation for non-owner editors', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');
      const memberDestroyStub = sandbox.stub(CalendarMemberEntity, 'destroy');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(false); // User is not the calendar owner
      memberDestroyStub.resolves(1); // One record deleted

      // User removing themselves (same account ID)
      const result = await service.removeEditAccess(nonOwner, 'cal-id', nonOwner.id);

      expect(result).toBe(true);
      expect(memberDestroyStub.called).toBe(true);
    });

    it('should prevent self-revocation for calendar owners', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.withArgs(owner, calendar).resolves(true); // User is owner trying to remove themselves

      // Owner trying to remove themselves
      await expect(service.removeEditAccess(owner, 'cal-id', owner.id))
        .rejects.toThrow('Calendar owners cannot remove themselves from their own calendar');
    });

    it('should succeed for admin even if not owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const memberDestroyStub = sandbox.stub(CalendarMemberEntity, 'destroy');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      isOwnerStub.resolves(false); // Admin is not the owner
      getCalendarStub.resolves(calendar);
      memberDestroyStub.resolves(1); // One record deleted

      const result = await service.removeEditAccess(admin, 'cal-id', 'user-id');
      expect(result).toBe(true);
      expect(memberDestroyStub.called).toBe(true);
    });
  });

  describe('listCalendarEditors', () => {
    it('should return active editors and pending invitations for calendar owner', async () => {
      // Mock the calendar and permission checks
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const canViewEditorsStub = sandbox.stub(service, 'canViewCalendarEditors');

      getCalendarStub.resolves(calendar);
      canViewEditorsStub.resolves(true);

      // Mock CalendarMemberEntity.findAll returning editor members with account info
      const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
      memberFindAllStub.resolves([
        {
          id: 'member-1',
          calendar_id: 'cal-id',
          account_id: 'user-id',
          role: 'editor',
          account: {
            id: 'user-id',
            email: 'user@test.com',
          },
        } as any,
      ]);

      mockAccountsInterface.getAccountById.withArgs('owner-id').resolves(owner);

      const result = await service.listCalendarEditors(owner, 'cal-id');

      expect(result).toHaveLength(1);
      expect(result[0]).toBeInstanceOf(CalendarEditor);
      expect(getCalendarStub.calledWith('cal-id')).toBe(true);
      expect(canViewEditorsStub.calledWith(owner, 'cal-id')).toBe(true);
    });

    it('should throw CalendarNotFoundError when calendar does not exist', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      getCalendarStub.resolves(null);

      await expect(service.listCalendarEditors(owner, 'non-existent-id'))
        .rejects.toThrow('Calendar not found');
    });

    it('should throw CalendarEditorPermissionError for non-owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const canViewEditorsStub = sandbox.stub(service, 'canViewCalendarEditors');

      getCalendarStub.resolves(calendar);
      canViewEditorsStub.resolves(false);

      await expect(service.listCalendarEditors(nonOwner, 'cal-id'))
        .rejects.toThrow('Permission denied: only calendar owner can view editors');
    });
  });

  describe('listCalendarEditorsWithInvitations', () => {
    it('should call listInvitations with undefined inviterId and defined calendarId', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const canViewEditorsStub = sandbox.stub(service, 'canViewCalendarEditors');

      getCalendarStub.resolves(calendar);
      canViewEditorsStub.resolves(true);

      // Mock CalendarMemberEntity.findAll returning empty editors
      const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
      memberFindAllStub.resolves([]);

      // Spy on the unified listInvitations method
      const listInvitationsStub = mockAccountsInterface.listInvitations = sandbox.stub();
      listInvitationsStub.resolves({ invitations: [], pagination: { currentPage: 1, totalPages: 1, totalCount: 0, limit: 100 } });

      await service.listCalendarEditorsWithInvitations(owner, 'cal-id');

      // Verify the unified method was called with correct parameters
      expect(listInvitationsStub.calledWith(1, 100, undefined, 'cal-id')).toBe(true);
    });

    it('should return both active editors and pending invitations', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const canViewEditorsStub = sandbox.stub(service, 'canViewCalendarEditors');

      getCalendarStub.resolves(calendar);
      canViewEditorsStub.resolves(true);

      // Mock CalendarMemberEntity.findAll returning local editor members
      const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
      memberFindAllStub.resolves([
        {
          id: 'member-1',
          calendar_id: 'cal-id',
          account_id: 'user-id',
          user_actor_id: null,
          role: 'editor',
          account: {
            id: 'user-id',
            email: 'user@test.com',
          },
          userActor: null,
        } as any,
      ]);

      // Mock pending invitations using unified method
      const mockInvitation = new AccountInvitation(
        'invite-id',
        'invitee@example.com',
        owner,
        '',
        new Date('2025-10-01'),
        'cal-id',
      );

      mockAccountsInterface.listInvitations = sandbox.stub();
      mockAccountsInterface.listInvitations.resolves({ invitations: [mockInvitation], pagination: { currentPage: 1, totalPages: 1, totalCount: 1, limit: 100 } });

      const result = await service.listCalendarEditorsWithInvitations(owner, 'cal-id');

      expect(result.activeEditors).toHaveLength(1);
      expect(result.activeEditors[0]).toBeInstanceOf(CalendarEditor);
      expect(result.pendingInvitations).toHaveLength(1);
      expect(result.pendingInvitations[0]).toBeInstanceOf(AccountInvitation);
      expect(result.pendingInvitations[0].id).toBe('invite-id');
    });

    it('should throw CalendarNotFoundError when calendar does not exist', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      getCalendarStub.resolves(null);

      await expect(service.listCalendarEditorsWithInvitations(owner, 'non-existent-id'))
        .rejects.toThrow('Calendar not found');
    });

    it('should throw CalendarEditorPermissionError for non-owner', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const canViewEditorsStub = sandbox.stub(service, 'canViewCalendarEditors');

      getCalendarStub.resolves(calendar);
      canViewEditorsStub.resolves(false);

      await expect(service.listCalendarEditorsWithInvitations(nonOwner, 'cal-id'))
        .rejects.toThrow('Permission denied: only calendar owner can view editors');
    });
  });

  describe('cancelCalendarInvitation', () => {
    it('should use unified listInvitations to verify invitation belongs to calendar', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);

      // Mock invitation retrieval using unified method
      const mockInvitation = new AccountInvitation(
        'invite-id',
        'invitee@example.com',
        owner,
        '',
        new Date('2025-10-01'),
        'cal-id',
      );

      const listInvitationsStub = mockAccountsInterface.listInvitations = sandbox.stub();
      listInvitationsStub.resolves({ invitations: [mockInvitation], pagination: { currentPage: 1, totalPages: 1, totalCount: 1, limit: 100 } });

      const cancelStub = mockAccountsInterface.cancelInvite = sandbox.stub();
      cancelStub.resolves(true);

      await service.cancelCalendarInvitation(owner, 'cal-id', 'invite-id');

      // Verify unified method was called with correct parameters
      expect(listInvitationsStub.calledWith(1, 100, undefined, 'cal-id')).toBe(true);
      expect(cancelStub.calledWith('invite-id')).toBe(true);
    });

    it('should throw error if invitation not found for calendar', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);

      // Mock empty invitations list
      const listInvitationsStub = mockAccountsInterface.listInvitations = sandbox.stub();
      listInvitationsStub.resolves({ invitations: [], pagination: { currentPage: 1, totalPages: 1, totalCount: 0, limit: 100 } });

      await expect(service.cancelCalendarInvitation(owner, 'cal-id', 'wrong-invite-id'))
        .rejects.toThrow('Invitation not found or not associated with this calendar');
    });
  });

  describe('resendCalendarInvitation', () => {
    it('should use unified listInvitations to verify invitation belongs to calendar', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);

      // Mock invitation retrieval using unified method
      const mockInvitation = new AccountInvitation(
        'invite-id',
        'invitee@example.com',
        owner,
        '',
        new Date('2025-10-01'),
        'cal-id',
      );

      const listInvitationsStub = mockAccountsInterface.listInvitations = sandbox.stub();
      listInvitationsStub.resolves({ invitations: [mockInvitation], pagination: { currentPage: 1, totalPages: 1, totalCount: 1, limit: 100 } });

      const resendStub = mockAccountsInterface.resendInvite = sandbox.stub();
      resendStub.resolves(mockInvitation);

      await service.resendCalendarInvitation(owner, 'cal-id', 'invite-id');

      // Verify unified method was called with correct parameters
      expect(listInvitationsStub.calledWith(1, 100, undefined, 'cal-id')).toBe(true);
      expect(resendStub.calledWith('invite-id')).toBe(true);
    });

    it('should throw error if invitation not found for calendar', async () => {
      const getCalendarStub = sandbox.stub(service, 'getCalendar');
      const isOwnerStub = sandbox.stub(service, 'isCalendarOwner');

      getCalendarStub.resolves(calendar);
      isOwnerStub.resolves(true);

      // Mock empty invitations list
      const listInvitationsStub = mockAccountsInterface.listInvitations = sandbox.stub();
      listInvitationsStub.resolves({ invitations: [], pagination: { currentPage: 1, totalPages: 1, totalCount: 0, limit: 100 } });

      await expect(service.resendCalendarInvitation(owner, 'cal-id', 'wrong-invite-id'))
        .rejects.toThrow('Invitation not found or not associated with this calendar');
    });
  });
});

describe('getEditorsForCalendar', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return the owner account when there are no editors', async () => {
    const ownerAccountEntity = AccountEntity.fromModel(new Account('owner-id', 'owneruser', 'owner@example.com'));
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
        account: ownerAccountEntity,
      } as any,
    ]);

    const result = await service.getEditorsForCalendar('cal-id');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('owner-id');
  });

  it('should return owner and all local editor accounts', async () => {
    const ownerAccountEntity = AccountEntity.fromModel(new Account('owner-id', 'owneruser', 'owner@example.com'));
    const editor1AccountEntity = AccountEntity.fromModel(new Account('editor1-id', 'editor1', 'editor1@example.com'));
    const editor2AccountEntity = AccountEntity.fromModel(new Account('editor2-id', 'editor2', 'editor2@example.com'));

    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
        account: ownerAccountEntity,
      } as any,
      {
        calendar_id: 'cal-id',
        account_id: 'editor1-id',
        role: 'editor',
        account: editor1AccountEntity,
      } as any,
      {
        calendar_id: 'cal-id',
        account_id: 'editor2-id',
        role: 'editor',
        account: editor2AccountEntity,
      } as any,
    ]);

    const result = await service.getEditorsForCalendar('cal-id');

    expect(result).toHaveLength(3);
    const ids = result.map(a => a.id);
    expect(ids).toContain('owner-id');
    expect(ids).toContain('editor1-id');
    expect(ids).toContain('editor2-id');
  });

  it('should return empty array for a non-existent calendar', async () => {
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([]);

    const result = await service.getEditorsForCalendar('nonexistent-cal-id');

    expect(result).toHaveLength(0);
  });

  it('should exclude remote editors (members without a local account)', async () => {
    const ownerAccountEntity = AccountEntity.fromModel(new Account('owner-id', 'owneruser', 'owner@example.com'));

    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
        account: ownerAccountEntity,
      } as any,
    ]);

    const result = await service.getEditorsForCalendar('cal-id');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('owner-id');
  });
});

describe('getOwnersForCalendar', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should query CalendarMemberEntity with a role="owner" filter', async () => {
    const ownerAccountEntity = AccountEntity.fromModel(new Account('owner-id', 'owneruser', 'owner@example.com'));

    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    // The DB-level role filter is the contract: only owner rows come back.
    // The stub simulates what Sequelize would return given the documented
    // where clause — only the owner row, not the editor row that exists in
    // the (hypothetical) underlying table.
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
        account: ownerAccountEntity,
      } as any,
    ]);

    const result = await service.getOwnersForCalendar('cal-id');

    // Argument-level assertion: query must filter to role='owner'
    expect(memberFindAllStub.calledOnce).toBe(true);
    const whereClause = memberFindAllStub.firstCall.args[0]?.where as Record<string, any>;
    expect(whereClause.calendar_id).toBe('cal-id');
    expect(whereClause.role).toBe('owner');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('owner-id');
  });

  it('should return an empty array for a calendar with no owner', async () => {
    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    memberFindAllStub.resolves([]);

    const result = await service.getOwnersForCalendar('nonexistent-cal-id');

    expect(result).toHaveLength(0);
  });

  it('should exclude memberships without a local account (remote-only)', async () => {
    const ownerAccountEntity = AccountEntity.fromModel(new Account('owner-id', 'owneruser', 'owner@example.com'));

    const memberFindAllStub = sandbox.stub(CalendarMemberEntity, 'findAll');
    // The DB-level filter `account_id != null` should keep remote-only rows
    // out, but the post-filter guard exists for defense-in-depth. Simulate a
    // row that slipped through with no associated account (e.g. include
    // returned null) — the service should still drop it from the result.
    memberFindAllStub.resolves([
      {
        calendar_id: 'cal-id',
        account_id: 'owner-id',
        role: 'owner',
        account: ownerAccountEntity,
      } as any,
      {
        calendar_id: 'cal-id',
        account_id: null,
        role: 'owner',
        account: null,
      } as any,
    ]);

    const result = await service.getOwnersForCalendar('cal-id');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('owner-id');
  });
});

// --- updateCalendarSettings: defaultEventImageId tests ---
describe('updateCalendarSettings - defaultEventImageId', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;
  let ownerAccount: Account;
  const calendarId = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    ownerAccount = new Account('owner-id');
    ownerAccount.email = 'owner@example.com';

    // Stub getCalendar to return a valid calendar
    const cal = new Calendar(calendarId, 'test-calendar');
    sandbox.stub(service, 'getCalendar').resolves(cal);

    // Stub isCalendarOwner (private, but accessed via prototype)
    sandbox.stub(service, 'isCalendarOwner').resolves(true);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should set defaultEventImageId when media is valid and approved', async () => {
    const mediaId = '660e8400-e29b-41d4-a716-446655440001';
    const calendarEntityStub = {
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    };

    sandbox.stub(CalendarEntity, 'findByPk')
      .onFirstCall().resolves(calendarEntityStub as any)
      .onSecondCall().resolves(calendarEntityStub as any);

    sandbox.stub(MediaEntity, 'findByPk').resolves({
      id: mediaId,
      calendar_id: calendarId,
      status: 'approved',
    } as any);

    await service.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: mediaId });

    expect(calendarEntityStub.update.calledWith({ default_event_image_id: mediaId })).toBe(true);
  });

  it('should clear defaultEventImageId when null is passed', async () => {
    const calendarEntityStub = {
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    };

    sandbox.stub(CalendarEntity, 'findByPk')
      .onFirstCall().resolves(calendarEntityStub as any)
      .onSecondCall().resolves(calendarEntityStub as any);

    await service.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: null });

    expect(calendarEntityStub.update.calledWith({ default_event_image_id: null })).toBe(true);
  });

  it('should throw MediaNotFoundError when media does not exist', async () => {
    const mediaId = '660e8400-e29b-41d4-a716-446655440001';

    sandbox.stub(CalendarEntity, 'findByPk').resolves({
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    } as any);

    sandbox.stub(MediaEntity, 'findByPk').resolves(null);

    await expect(
      service.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: mediaId }),
    ).rejects.toThrow(MediaNotFoundError);
  });

  it('should throw ValidationError when media belongs to a different calendar', async () => {
    const mediaId = '660e8400-e29b-41d4-a716-446655440001';
    const otherCalendarId = '770e8400-e29b-41d4-a716-446655440002';

    sandbox.stub(CalendarEntity, 'findByPk').resolves({
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    } as any);

    sandbox.stub(MediaEntity, 'findByPk').resolves({
      id: mediaId,
      calendar_id: otherCalendarId,
      status: 'approved',
    } as any);

    await expect(
      service.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: mediaId }),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: mediaId }),
    ).rejects.toThrow('Media does not belong to this calendar');
  });

  it('should accept pending media and emit mediaAttachedToCalendar event', async () => {
    const mediaId = '660e8400-e29b-41d4-a716-446655440001';
    const eventBus = new EventEmitter();
    const emitSpy = sandbox.spy(eventBus, 'emit');
    const serviceWithBus = new CalendarService(undefined, undefined, eventBus);

    const cal = new Calendar(calendarId, 'test-calendar');
    sandbox.stub(serviceWithBus, 'getCalendar').resolves(cal);
    sandbox.stub(serviceWithBus, 'isCalendarOwner').resolves(true);

    const calendarEntityStub = {
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    };

    sandbox.stub(CalendarEntity, 'findByPk')
      .onFirstCall().resolves(calendarEntityStub as any)
      .onSecondCall().resolves(calendarEntityStub as any);

    sandbox.stub(MediaEntity, 'findByPk').resolves({
      id: mediaId,
      calendar_id: calendarId,
      status: 'pending',
    } as any);

    await serviceWithBus.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: mediaId });

    expect(calendarEntityStub.update.calledWith({ default_event_image_id: mediaId })).toBe(true);
    expect(emitSpy.calledWith('mediaAttachedToCalendar', { mediaId, calendarId })).toBe(true);
  });

  it('should not emit mediaAttachedToCalendar when clearing default image', async () => {
    const eventBus = new EventEmitter();
    const emitSpy = sandbox.spy(eventBus, 'emit');
    const serviceWithBus = new CalendarService(undefined, undefined, eventBus);

    const cal = new Calendar(calendarId, 'test-calendar');
    sandbox.stub(serviceWithBus, 'getCalendar').resolves(cal);
    sandbox.stub(serviceWithBus, 'isCalendarOwner').resolves(true);

    const calendarEntityStub = {
      update: sandbox.stub().resolves(),
      toModel: () => new Calendar(calendarId, 'test-calendar'),
    };

    sandbox.stub(CalendarEntity, 'findByPk')
      .onFirstCall().resolves(calendarEntityStub as any)
      .onSecondCall().resolves(calendarEntityStub as any);

    await serviceWithBus.updateCalendarSettings(ownerAccount, calendarId, { defaultEventImageId: null });

    expect(calendarEntityStub.update.calledWith({ default_event_image_id: null })).toBe(true);
    expect(emitSpy.calledWith('mediaAttachedToCalendar')).toBe(false);
  });
});

describe('getCalendarUrlNames', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;
  let findAllStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new CalendarService();
    findAllStub = sandbox.stub(CalendarEntity, 'findAll');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return an empty map without issuing a query for an empty set', async () => {
    const result = await service.getCalendarUrlNames(new Set());

    expect(result.size).toBe(0);
    expect(findAllStub.called).toBe(false);
  });

  it('should resolve a single calendar id to its url name', async () => {
    findAllStub.resolves([
      { id: 'cal-1', url_name: 'first-calendar' },
    ] as any);

    const result = await service.getCalendarUrlNames(new Set(['cal-1']));

    expect(result.size).toBe(1);
    expect(result.get('cal-1')).toBe('first-calendar');
  });

  it('should resolve many calendar ids with exactly one query', async () => {
    findAllStub.resolves([
      { id: 'cal-1', url_name: 'first-calendar' },
      { id: 'cal-2', url_name: 'second-calendar' },
      { id: 'cal-3', url_name: 'third-calendar' },
    ] as any);

    const result = await service.getCalendarUrlNames(new Set(['cal-1', 'cal-2', 'cal-3']));

    expect(findAllStub.calledOnce).toBe(true);
    expect(result.size).toBe(3);
    expect(result.get('cal-1')).toBe('first-calendar');
    expect(result.get('cal-2')).toBe('second-calendar');
    expect(result.get('cal-3')).toBe('third-calendar');
  });

  it('should query with an IN clause over the ids, narrowed attributes, and no include', async () => {
    findAllStub.resolves([] as any);

    await service.getCalendarUrlNames(new Set(['cal-1', 'cal-2']));

    const options = findAllStub.firstCall.args[0];
    expect(options.where.id[Op.in]).toEqual(['cal-1', 'cal-2']);
    expect(options.attributes).toEqual(['id', 'url_name']);
    expect(options.include).toBeUndefined();
  });

  it('should omit unknown calendar ids from the map', async () => {
    findAllStub.resolves([
      { id: 'cal-1', url_name: 'first-calendar' },
    ] as any);

    const result = await service.getCalendarUrlNames(new Set(['cal-1', 'missing-calendar']));

    expect(result.size).toBe(1);
    expect(result.has('missing-calendar')).toBe(false);
    expect(result.get('missing-calendar')).toBeUndefined();
  });
});

/**
 * Direct coverage for the ownership predicate the cross-domain interface
 * publishes.
 *
 * Everything else in the repository reaches isCalendarOwnerById through a
 * sinon stub of CalendarInterface, so no other test can observe what the real
 * predicate matches on. That matters because it is load-bearing for more than
 * routing: the funding endpoint treats "owner" as the whole of its
 * authorisation, so an editor must be refused here, and the calendar's own
 * funding summary — its plan period, its access expiry — turns on that refusal.
 * Deleting `role: 'owner'` from the query is a one-token change that widens
 * ownership to every membership row, and until this existed the whole suite
 * stayed green under it.
 *
 * Real rows rather than a stubbed findOne: an assertion about which where
 * clause was passed would restate the implementation, while an editor row that
 * the database itself declines to match states the boundary.
 */
describe('CalendarService.isCalendarOwnerById', () => {
  let service: CalendarService;
  let calendarId: string;
  let ownerId: string;
  let editorId: string;

  beforeEach(async () => {
    await db.sync({ force: true });

    service = new CalendarService({ getAccountById: async () => null } as any);

    calendarId = crypto.randomUUID();
    ownerId = crypto.randomUUID();
    editorId = crypto.randomUUID();

    await AccountEntity.create({ id: ownerId, email: 'owner@pavillion.dev', is_activated: true });
    await AccountEntity.create({ id: editorId, email: 'editor@pavillion.dev', is_activated: true });
    await CalendarEntity.create({
      id: calendarId,
      account_id: ownerId,
      url_name: 'ownership_predicate',
      languages: 'en',
    });

    await CalendarMemberEntity.create({
      id: crypto.randomUUID(),
      calendar_id: calendarId,
      account_id: ownerId,
      role: 'owner',
      granted_by: null,
    });

    await CalendarMemberEntity.create({
      id: crypto.randomUUID(),
      calendar_id: calendarId,
      account_id: editorId,
      role: 'editor',
      granted_by: ownerId,
    });
  });

  afterEach(async () => {
    await CalendarMemberEntity.destroy({ where: {}, force: true });
    await CalendarEntity.destroy({ where: {}, force: true });
    await AccountEntity.destroy({ where: {}, force: true });
  });

  it('should recognise the account holding the owner membership', async () => {
    expect(await service.isCalendarOwnerById(ownerId, calendarId)).toBe(true);
  });

  it('should refuse an editor of the same calendar', async () => {
    // An editor holds a membership row on this calendar and may change its
    // events. Ownership is a strictly narrower thing, and the funding endpoint
    // spends this distinction: an editor asking for the owner's funding
    // summary is refused outright.
    expect(await service.isCalendarOwnerById(editorId, calendarId)).toBe(false);
  });

  it('should refuse an account with no membership on the calendar', async () => {
    expect(await service.isCalendarOwnerById(crypto.randomUUID(), calendarId)).toBe(false);
  });

  it('should not let ownership of one calendar carry to another', async () => {
    const otherCalendarId = crypto.randomUUID();
    await CalendarEntity.create({
      id: otherCalendarId,
      account_id: editorId,
      url_name: 'other_calendar',
      languages: 'en',
    });

    expect(await service.isCalendarOwnerById(ownerId, otherCalendarId)).toBe(false);
  });
});
