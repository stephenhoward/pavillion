import express, { Request, Response, Application, RequestHandler } from 'express';
import config from 'config';

import ExpressHelper from '@/server/common/helper/express';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import FollowActivity from '@/server/activitypub/model/action/follow';
import AcceptActivity from '@/server/activitypub/model/action/accept';
import RejectActivity from '@/server/activitypub/model/action/reject';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import UndoActivity from '@/server/activitypub/model/action/undo';
import JoinActivity from '@/server/activitypub/model/action/join';
import IgnoreActivity from '@/server/activitypub/model/action/ignore';
import FlagActivity from '@/server/activitypub/model/action/flag';
import ActivityPubInterface from '@/server/activitypub/interface';
import { logError } from '@/server/common/helper/error-logger';
import CalendarInterface from '@/server/calendar/interface';
import { Calendar } from '@/common/model/calendar';
import { EventNotFoundError } from '@/common/exceptions/calendar';
import { isResolvableCalendarUrlName } from '@/common/validation/calendarUrlName';
import { createLogger } from '@/server/common/helper/logger';
import { AP_CONTEXT } from '@/server/activitypub/model/base';

const logger = createLogger('activitypub');
import { verifyHttpSignature, extractKeyIdOrigin } from '@/server/activitypub/helper/http_signature';
import { activityJsonBodyParser } from '@/server/activitypub/helper/inbox-body-parser';
import { logInboxActivityAccepted, logInboxActivityArrival } from '@/server/activitypub/helper/inbox-acceptance-log';
import { ActivityIdOriginMismatchError } from '@/server/activitypub/helper/activity-id-origin';
import { SenderInstanceBlockedError } from '@/server/activitypub/helper/sender-instance-blocked';
import type { InboxAuthContext } from '@/server/activitypub/interface';
import {
  createActorRateLimiter,
  createCalendarRateLimiter,
} from '@/server/activitypub/middleware/rate-limit';
import {
  actorUriSchema,
  createActivitySchema,
  updateActivitySchema,
  deleteActivitySchema,
  followActivitySchema,
  acceptActivitySchema,
  rejectActivitySchema,
  announceActivitySchema,
  undoActivitySchema,
  joinActivitySchema,
  ignoreActivitySchema,
  flagActivitySchema,
} from '@/server/activitypub/validation/schemas';

/**
 * Routes for the ActivityPub Server to Server API
 */
export default class ActivityPubServerRoutes {
  private service: ActivityPubInterface;
  private calendarService: CalendarInterface;

  constructor(internalAPI: ActivityPubInterface, calendarAPI: CalendarInterface) {
    this.calendarService = calendarAPI;
    this.service = internalAPI;
  }

  installHandlers(app: Application, routePrefix: string): void {
    const router = express.Router();

    // JSON body parsing for ActivityPub endpoints; also captures the raw
    // bytes the inbox's Digest check hashes.
    router.use(activityJsonBodyParser());

    // Public endpoints (no signature verification required)
    router.get('/.well-known/webfinger', this.lookupUser.bind(this));

    // Calendar (Group) actor endpoints
    router.get('/calendars/:urlname', this.getCalendarActor.bind(this));
    router.get('/calendars/:urlname/events/:eventid', this.getEvent.bind(this));
    router.get('/calendars/:urlname/events/:eventid/note', this.getNote.bind(this));
    router.get('/calendars/:urlname/series', this.getSeriesCollection.bind(this));
    router.get('/calendars/:urlname/series/:seriesid', this.getSeries.bind(this));
    router.get('/calendars/:urlname/outbox', this.readOutbox.bind(this));
    // The calendar limiter bounds signature work per inbox before verification;
    // the per-peer limiter runs after it so its key is the verified signer.
    router.post('/calendars/:urlname/inbox',
      createCalendarRateLimiter(),
      verifyHttpSignature as RequestHandler,
      createActorRateLimiter(),
      this.addToInbox.bind(this));

    app.use(routePrefix, router);
  }

  /**
   * Find calendar or user profile location by webfinger resource
   *
   * Supports two handle formats:
   * - @user@domain - Person actor lookup
   * - calendar@domain - Group actor (calendar) lookup
   *
   * @params resource - acct:@user@domain or acct:calendar@domain
   * @returns a WebFingerResponse record
   * reference: https://www.w3.org/community/reports/socialcg/CG-FINAL-apwf-20240608/#forward-discovery
   */
  async lookupUser(req: Request, res: Response): Promise<void> {
    if (typeof req.query.resource === 'string') {
      logger.info({ resource: req.query.resource }, 'WebFinger resource lookup');
      const parsed = this.service.parseWebFingerResource(req.query.resource);
      logger.info({ parsed }, 'WebFinger parsed');

      if (parsed.type === 'unknown' || !parsed.name || !parsed.domain) {
        res.status(400).send('Invalid resource format');
        return;
      }

      const webfingerResponse = await this.service.lookupWebFinger(
        parsed.name,
        parsed.domain,
        parsed.type as 'user' | 'calendar',
      );

      if ( webfingerResponse === null ) {
        res.status(404).send(`${parsed.type === 'user' ? 'User' : 'Calendar'} not found`);
      }
      else {
        res.json(webfingerResponse.toObject());
      }
    }
    else {
      res.status(400).send('Invalid request');
    }
  }

  /**
   * Get calendar Group actor by URL name (NEW PATTERN)
   *
   * @params urlname - calendar URL name
   * @returns Group actor JSON-LD with editors collection
   * reference: https://www.w3.org/TR/activitypub/#actor-objects
   */
  async getCalendarActor(req: Request, res: Response): Promise<void> {
    const profileResponse = await this.service.lookupUserProfile(req.params.urlname);

    if ( profileResponse === null ) {
      res.status(404).send('Calendar not found');
    }
    else {
      const actor = profileResponse.toObject();

      // Update URLs to use /calendars/ pattern
      const domain = actor.id.split('/')[2];
      const urlname = req.params.urlname;
      actor.id = `https://${domain}/calendars/${urlname}`;
      actor.inbox = `https://${domain}/calendars/${urlname}/inbox`;
      actor.outbox = `https://${domain}/calendars/${urlname}/outbox`;

      // Add editors collection reference (Task 3.5)
      actor.editors = `https://${domain}/calendars/${urlname}/editors`;

      // Update publicKey id to match new actor URI
      actor.publicKey.id = `${actor.id}#main-key`;
      actor.publicKey.owner = actor.id;

      // Add security context for publicKey support (Task 3.5)
      actor['@context'] = [
        'https://www.w3.org/ns/activitystreams',
        'https://w3id.org/security/v1',
      ];

      res.setHeader('Content-Type', 'application/activity+json');
      res.json(actor);
    }
  }

  /**
   * Answers a request for an event or Note IRI whose live lookup found nothing.
   *
   * 410 Gone with a bare Tombstone when this calendar published a public
   * Delete for the IRI (ActivityPub 6.4; Mobilizon 5.1.x removes its copy only
   * on 410), 404 otherwise. Called only after the live lookup has failed.
   *
   * @param res - The response to write
   * @param calendar - The calendar named in the request path
   * @param eventid - The event id from the request path
   * @param kind - Which IRI was requested
   */
  private async respondEventMissing(res: Response, calendar: Calendar, eventid: string, kind: 'event' | 'note'): Promise<void> {
    const objectUrl = kind === 'event'
      ? (await import('@/server/activitypub/model/object/event')).EventObject.eventUrl(calendar, eventid)
      : (await import('@/server/activitypub/model/object/note')).NoteObject.noteUrl(calendar, eventid);

    if (await this.service.isObjectDeleted(calendar, objectUrl)) {
      res.setHeader('Content-Type', 'application/activity+json');
      res.status(410).json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: objectUrl,
        type: 'Tombstone',
      });
      return;
    }
    res.status(404).send('Event not found');
  }

  /**
   * Get an event object as ActivityPub JSON
   *
   * @param urlname - calendar URL name
   * @param eventid - event UUID
   * @returns Event object as ActivityPub JSON-LD
   */
  async getEvent(req: Request, res: Response): Promise<void> {
    const { urlname, eventid } = req.params;

    try {
      // Get the calendar to construct the full event URL
      const calendar = await this.calendarService.getCalendarByName(urlname);
      if (!calendar) {
        res.status(404).send('Calendar not found');
        return;
      }

      // Get the event by ID
      let event;
      try {
        event = await this.calendarService.getEventById(eventid);
      }
      catch (error) {
        if (error instanceof EventNotFoundError) {
          await this.respondEventMissing(res, calendar, eventid, 'event');
          return;
        }
        throw error;
      }
      if (!event) {
        await this.respondEventMissing(res, calendar, eventid, 'event');
        return;
      }

      // Convert the event to ActivityPub EventObject format
      const EventObject = (await import('@/server/activitypub/model/object/event')).EventObject;
      const eventObject = new EventObject(calendar, event);

      // Standalone object responses (unlike activity-wrapped objects) carry no
      // enclosing envelope, so they must declare their own JSON-LD @context —
      // including the pavillion namespace so the pavillion:* extension terms
      // expand for strict processors rather than being dropped.
      res.setHeader('Content-Type', 'application/activity+json');
      res.json({ '@context': AP_CONTEXT, ...eventObject.toActivityPubObject() });
    }
    catch (error) {
      logError(error, `Error fetching event ${req.params.eventid}`);
      res.status(500).send('Internal server error');
    }
  }

  /**
   * Get a calendar event rendered as an ActivityStreams Note for Mastodon-class
   * consumers. Mirrors `getEvent`'s posture: unauthenticated, 404 on missing
   * calendar or missing event. The `:eventid` path param is UUID-validated to
   * avoid wasting a DB query (and to satisfy security-playbook path-param
   * validation).
   *
   * @param urlname - calendar URL name
   * @param eventid - event UUID
   * @returns Note object as ActivityPub JSON-LD
   */
  async getNote(req: Request, res: Response): Promise<void> {
    const { urlname, eventid } = req.params;

    if (!ExpressHelper.isValidUUID(eventid)) {
      res.status(400).send('Invalid event id');
      return;
    }

    try {
      const calendar = await this.calendarService.getCalendarByName(urlname);
      if (!calendar) {
        res.status(404).send('Calendar not found');
        return;
      }

      let event;
      try {
        event = await this.calendarService.getEventById(eventid);
      }
      catch (error) {
        if (error instanceof EventNotFoundError) {
          await this.respondEventMissing(res, calendar, eventid, 'note');
          return;
        }
        throw error;
      }
      if (!event) {
        await this.respondEventMissing(res, calendar, eventid, 'note');
        return;
      }

      const { NoteObject } = await import('@/server/activitypub/model/object/note');
      const noteObject = new NoteObject(calendar, event);

      // Standalone object response — declare its own JSON-LD @context. The Note
      // emits no pavillion:* terms today, but it shares the standalone-object
      // context so the endpoint is AS2-conformant and uniform with getEvent.
      res.setHeader('Content-Type', 'application/activity+json');
      res.json({ '@context': AP_CONTEXT, ...noteObject.toActivityPubObject() });
    }
    catch (error) {
      logError(error, `Error fetching note for event ${req.params.eventid}`);
      res.status(500).send('Internal server error');
    }
  }

  /**
   * Get an OrderedCollection of series AP Objects for a calendar
   *
   * @param urlname - calendar URL name
   * @returns OrderedCollection of series AP Objects as ActivityPub JSON-LD
   */
  async getSeriesCollection(req: Request, res: Response): Promise<void> {
    const { urlname } = req.params;

    try {
      const calendar = await this.calendarService.getCalendarByName(urlname);
      if (!calendar) {
        res.status(404).send('Calendar not found');
        return;
      }

      const seriesList = await this.calendarService.getSeriesForCalendar(calendar.id);
      const { SeriesObject } = await import('@/server/activitypub/model/object/series');

      const items = seriesList.map(series => new SeriesObject(calendar, series).toActivityPubObject());
      // The collection is the top-level JSON-LD document; its @context governs
      // the pavillion:content term carried by each nested series item, so it
      // must include the pavillion namespace.
      const collection = {
        '@context': AP_CONTEXT,
        type: 'OrderedCollection',
        totalItems: items.length,
        orderedItems: items,
      };

      res.setHeader('Content-Type', 'application/activity+json');
      res.json(collection);
    }
    catch (error) {
      logError(error, `Error fetching series collection for ${req.params.urlname}`);
      res.status(500).send('Internal server error');
    }
  }

  /**
   * Get an individual series Object as ActivityPub JSON-LD
   *
   * @param urlname - calendar URL name
   * @param seriesid - series UUID
   * @returns Series AP Object as ActivityPub JSON-LD
   */
  async getSeries(req: Request, res: Response): Promise<void> {
    const { urlname, seriesid } = req.params;

    try {
      const calendar = await this.calendarService.getCalendarByName(urlname);
      if (!calendar) {
        res.status(404).send('Calendar not found');
        return;
      }

      const series = await this.calendarService.getSeries(seriesid, calendar.id);
      if (!series) {
        res.status(404).send('Series not found');
        return;
      }

      const { SeriesObject } = await import('@/server/activitypub/model/object/series');
      const seriesObject = new SeriesObject(calendar, series);

      // Standalone object response — declare its own JSON-LD @context including
      // the pavillion namespace so the pavillion:content term expands.
      res.setHeader('Content-Type', 'application/activity+json');
      res.json({ '@context': AP_CONTEXT, ...seriesObject.toActivityPubObject() });
    }
    catch (error) {
      logError(error, `Error fetching series ${req.params.seriesid}`);
      res.status(500).send('Internal server error');
    }
  }

  /**
   * Add an activity message to a calendar's inbox
   *
   * @param urlname - the URL name of the calendar inbox owner
   * @param req.body - the message to add to the inbox
   * reference: https://www.w3.org/TR/activitypub/#server-to-server-interactions
   */
  async addToInbox(req: Request, res: Response): Promise<void> {
    // Express 4 does not await handlers: a rejection that escapes here is an
    // unhandled rejection and terminates the process. Every failure path in
    // the inbox flow (calendar lookup, persistence) must end in a response.
    try {
      await this.handleInboxRequest(req, res);
    }
    catch (error) {
      // The activity body is deliberately not logged here: a Flag carries the
      // reporter's identity and report text (see inbox-acceptance-log).
      logError(error, `Error adding activity to inbox for calendar ${req.params.urlname}`);
      res.status(500).send('Internal server error');
    }
  }

  private async handleInboxRequest(req: Request, res: Response): Promise<void> {
    const calendarName = req.params.urlname;
    let calendar = await this.calendarService.getCalendarByName(calendarName);

    if ( calendar === null ) {
      res.status(404).send('Calendar not found');
      return;
    }

    // Arrival, NOT acceptance: everything below can still reject with 400.
    // Acceptance is recorded separately by logInboxActivityAccepted once the
    // activity has been validated and written to the inbox. The helper is
    // shared with the user inbox and withholds a Flag body — see its docstring.
    logInboxActivityArrival('calendar', calendarName, req.body);

    // Validate actor URI
    const actorUri = req.body.actor;
    const actorValidation = actorUriSchema.safeParse(actorUri);
    if (!actorValidation.success) {
      logger.error({ issues: actorValidation.error.issues }, 'Invalid actor URI');
      res.status(400).json({
        error: 'Invalid actor URI',
        details: actorValidation.error.issues,
        errorName: 'ValidationError',
      });
      return;
    }

    // Validate activity based on type
    let activityValidation;
    switch (req.body.type) {
      case 'Create':
        activityValidation = createActivitySchema.safeParse(req.body);
        break;
      case 'Update':
        activityValidation = updateActivitySchema.safeParse(req.body);
        break;
      case 'Delete':
        activityValidation = deleteActivitySchema.safeParse(req.body);
        break;
      case 'Follow':
        activityValidation = followActivitySchema.safeParse(req.body);
        break;
      case 'Accept':
        activityValidation = acceptActivitySchema.safeParse(req.body);
        break;
      case 'Reject':
        activityValidation = rejectActivitySchema.safeParse(req.body);
        break;
      case 'Announce':
        activityValidation = announceActivitySchema.safeParse(req.body);
        break;
      case 'Undo':
        activityValidation = undoActivitySchema.safeParse(req.body);
        break;
      case 'Join':
        // FEP-8a8e: validate the inbound Join so it can be enqueued and
        // answered with an Ignore. Pavillion never acts on the Join itself.
        activityValidation = joinActivitySchema.safeParse(req.body);
        break;
      case 'Ignore':
        // FEP-8a8e's reply to an unhandled Join. Pavillion emits one itself,
        // so it must accept one: an Ignore is informational and is recorded
        // rather than acted on (see dispatchByType).
        activityValidation = ignoreActivitySchema.safeParse(req.body);
        break;
      case 'Flag':
        // Cross-instance moderation report. Accepted from any instance this
        // one has not blocked — see the sender-policy note on FILTERED_TYPES
        // in ProcessInboxService.processInboxMessage.
        activityValidation = flagActivitySchema.safeParse(req.body);
        break;
      default:
        res.status(400).json({
          error: 'Unsupported activity type',
          details: `Activity type '${req.body.type}' is not supported`,
          errorName: 'ValidationError',
        });
        return;
    }

    if (!activityValidation.success) {
      logger.error({ activityType: req.body.type, issues: activityValidation.error.issues }, 'Invalid activity');
      res.status(400).json({
        error: `Invalid ${req.body.type} activity`,
        details: activityValidation.error.issues,
        errorName: 'ValidationError',
      });
      return;
    }

    const auth: InboxAuthContext = {
      source: 'http_signature',
      origin: extractKeyIdOrigin(req),
    };

    // Check if this is from a Person actor (for synchronous processing)
    const isPersonActor = actorUri && this.service.isPersonActorUri(actorUri);

    // Person actor Create/Update/Delete activities are processed synchronously
    if (isPersonActor && ['Create', 'Update', 'Delete'].includes(req.body.type)) {
      try {
        let activity;
        switch (req.body.type) {
          case 'Create':
            activity = CreateActivity.fromObject(req.body);
            break;
          case 'Update':
            activity = UpdateActivity.fromObject(req.body);
            break;
          case 'Delete':
            activity = DeleteActivity.fromObject(req.body);
            break;
        }

        if (activity) {
          const result = await this.service.processPersonActorActivity(calendar, activity, auth);
          logInboxActivityAccepted('calendar', calendarName, req.body);
          if (result) {
            res.status(200).json(result.toObject());
          }
          else {
            res.status(200).json({});
          }
          return;
        }
      }
      catch (error: any) {
        // Already logged by the service. The body is deliberately the one a
        // revoked editor grant gets, so the response does not disclose the
        // block; and it is a 403 rather than the async path's 200 because the
        // sending instance reads a 200 here as "the edit landed".
        if (error instanceof SenderInstanceBlockedError) {
          res.status(403).send('Forbidden: Not an authorized editor');
          return;
        }
        logError(error, 'Error processing Person actor activity');
        if (error.message === 'Actor is not an authorized editor of this calendar') {
          res.status(403).send('Forbidden: Not an authorized editor');
        }
        else {
          res.status(500).send('Error processing activity');
        }
        return;
      }
    }

    // Traditional async processing for calendar actor activities and other types
    let message;

    switch(req.body.type) {
      case 'Create':
        message = CreateActivity.fromObject(req.body);
        break;
      case 'Update':
        message = UpdateActivity.fromObject(req.body);
        break;
      case 'Delete':
        message = DeleteActivity.fromObject(req.body);
        break;
      case 'Follow':
        message = FollowActivity.fromObject(req.body);
        break;
      case 'Accept':
        message = AcceptActivity.fromObject(req.body);
        break;
      case 'Reject':
        message = RejectActivity.fromObject(req.body);
        break;
      case 'Announce':
        message = AnnounceActivity.fromObject(req.body);
        break;
      case 'Undo':
        message = UndoActivity.fromObject(req.body);
        break;
      case 'Join':
        message = JoinActivity.fromObject(req.body);
        break;
      case 'Ignore':
        message = IgnoreActivity.fromObject(req.body);
        break;
      case 'Flag':
        message = FlagActivity.fromObject(req.body);
        break;
    }

    if ( message ) {
      try {
        await this.service.addToInbox(calendar, message, auth);
      }
      catch (error) {
        // The id is not on the origin that signed it (or the origin is
        // unknown): refused before any row was written, and already logged
        // by the rejection logger. Answered like the other ingest refusals.
        if (error instanceof ActivityIdOriginMismatchError) {
          res.status(400).json({ error: error.message, errorName: error.name });
          return;
        }
        throw error;
      }
      logInboxActivityAccepted('calendar', calendarName, req.body);
      res.status(200).json({});
    }
    else {
      res.status(400).send('Invalid message');
    }
  }

  /**
   * Read the outbox of a calendar as a paginated OrderedCollection.
   *
   * Without a `page` query param, returns an OrderedCollection summary
   * with totalItems and a link to the first page.
   * With `page=true`, returns an OrderedCollectionPage with activity items.
   * Supports cursor-based paging via `max_time` query param (ISO 8601).
   *
   * @param urlname - the URL name of the outbox owner
   * @returns OrderedCollection or OrderedCollectionPage
   * reference: https://www.w3.org/TR/activitypub/#outbox
   */
  async readOutbox(req: Request, res: Response): Promise<void> {
    const { urlname } = req.params;
    if (!isResolvableCalendarUrlName(urlname)) {
      res.status(400).send('Invalid calendar name');
      return;
    }

    try {
      const calendar = await this.calendarService.getCalendarByName(urlname);
      if (!calendar) {
        res.status(404).send('Calendar not found');
        return;
      }

      const domain: string = config.get('domain');
      const outboxUrl = `https://${domain}/calendars/${calendar.urlName}/outbox`;

      // If no page param, return the collection summary
      if (req.query.page !== 'true') {
        const { totalItems } = await this.service.readOutbox(calendar.id);

        res.setHeader('Content-Type', 'application/activity+json');
        res.json({
          '@context': 'https://www.w3.org/ns/activitystreams',
          type: 'OrderedCollection',
          id: outboxUrl,
          totalItems,
          first: `${outboxUrl}?page=true`,
        });
        return;
      }

      // Parse and validate cursor
      let cursor: Date | undefined;
      if (req.query.max_time && typeof req.query.max_time === 'string') {
        const parsed = new Date(req.query.max_time);
        if (isNaN(parsed.getTime())) {
          res.status(400).send('Invalid cursor: max_time must be a valid ISO 8601 timestamp');
          return;
        }
        cursor = parsed;
      }

      const { items, totalItems } = await this.service.readOutbox(calendar.id, cursor);

      // Build page URL
      const pageId = cursor
        ? `${outboxUrl}?page=true&max_time=${cursor.toISOString()}`
        : `${outboxUrl}?page=true`;

      // Serialize activities from the stored message JSON
      const orderedItems = items.map(item => {
        const message = { ...(item.message as Record<string, any>) };
        // Strip bcc/bto per AP spec
        delete message.bcc;
        delete message.bto;
        return message;
      });

      // Build next link if we have a full page
      const PAGE_SIZE = 20;
      const page: Record<string, any> = {
        '@context': 'https://www.w3.org/ns/activitystreams',
        type: 'OrderedCollectionPage',
        id: pageId,
        partOf: outboxUrl,
        totalItems,
        orderedItems,
      };

      if (items.length === PAGE_SIZE) {
        const lastItem = items[items.length - 1];
        const nextCursor = lastItem.message_time.toISOString();
        page.next = `${outboxUrl}?page=true&max_time=${nextCursor}`;
      }

      res.setHeader('Content-Type', 'application/activity+json');
      res.json(page);
    }
    catch (error) {
      logError(error, `Error reading outbox for calendar ${urlname}`);
      res.status(500).send('Internal server error');
    }
  }
}
