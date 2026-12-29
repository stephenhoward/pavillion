import express, { Request, Response, Application } from 'express';

import {
  ActivityPubNotSupportedError,
  BlockedActorNotFoundError,
  InvalidRemoteCalendarIdentifierError,
  RemoteCalendarNotFoundError,
  RemoteDomainUnreachableError,
  RemoteProfileFetchError,
} from '@/common/exceptions/activitypub';
import ExpressHelper from '@/server/common/helper/express';
import { logError } from '@/server/common/helper/error-logger';
import { limitCalendarFollowByAccount } from '@/server/common/middleware/rate-limiters';
import ModerationInterface from '@/server/moderation/interface';

/**
 * What each error means to the caller. The names are spelled out because most
 * of these classes leave `error.name` as 'Error'. A handle that does not
 * resolve is a 400: it is the input that is wrong, not the URL requested.
 */
const ERROR_RESPONSES: [new (message?: string) => Error, number, string][] = [
  [InvalidRemoteCalendarIdentifierError, 400, 'InvalidRemoteCalendarIdentifierError'],
  [RemoteCalendarNotFoundError, 400, 'RemoteCalendarNotFoundError'],
  [RemoteDomainUnreachableError, 400, 'RemoteDomainUnreachableError'],
  [ActivityPubNotSupportedError, 400, 'ActivityPubNotSupportedError'],
  [RemoteProfileFetchError, 400, 'RemoteProfileFetchError'],
  [BlockedActorNotFoundError, 404, 'BlockedActorNotFoundError'],
];

/**
 * Admin routes to block an actor from following any calendar on this
 * instance, list those blocks and lift one.
 */
export default class AdminFollowBlockRoutes {
  private moderationInterface: ModerationInterface;

  constructor(moderationInterface: ModerationInterface) {
    this.moderationInterface = moderationInterface;
  }

  /**
   * Registers route handlers on the given Express application.
   *
   * @param app - Express application instance
   * @param routePrefix - URL prefix for all routes (e.g. '/api/v1')
   */
  installHandlers(app: Application, routePrefix: string): void {
    const router = express.Router();

    // The limiter keys on the account, which adminOnly sets.
    router.post(
      '/admin/moderation/follow-blocks',
      ...ExpressHelper.adminOnly,
      limitCalendarFollowByAccount,
      this.blockActor.bind(this),
    );

    router.get(
      '/admin/moderation/follow-blocks',
      ...ExpressHelper.adminOnly,
      this.listBlockedActors.bind(this),
    );

    router.delete(
      '/admin/moderation/follow-blocks/:id',
      ...ExpressHelper.adminOnly,
      limitCalendarFollowByAccount,
      this.unblockActor.bind(this),
    );

    app.use(routePrefix, router);
  }

  /**
   * Blocks the actor named by the body's `actor`: its URI, or a name@domain
   * handle. Answers 201 with the new block, or 200 with the existing one.
   *
   * POST /api/v1/admin/moderation/follow-blocks
   */
  async blockActor(req: Request, res: Response): Promise<void> {
    const { actor } = req.body ?? {};

    try {
      if (typeof actor !== 'string' || actor.trim() === '') {
        throw new InvalidRemoteCalendarIdentifierError('An actor URI or a name@domain handle is required');
      }
      const { blockedActor, created } = await this.moderationInterface.blockActorInstanceWide(actor);
      res.status(created ? 201 : 200).json(blockedActor.toObject());
    }
    catch (error) {
      this.sendError(res, error, 'Failed to block an actor from following');
    }
  }

  /**
   * Lists one page of the instance-wide blocks, newest first.
   *
   * GET /api/v1/admin/moderation/follow-blocks?page=&pageSize=
   */
  async listBlockedActors(req: Request, res: Response): Promise<void> {
    // A missing or non-numeric value parses to NaN, which the service reads
    // as its default; the service also caps the page size.
    const page = parseInt(req.query.page as string, 10);
    const pageSize = parseInt(req.query.pageSize as string, 10);

    try {
      const { blockedActors, pagination } = await this.moderationInterface.listInstanceBlockedActors(page, pageSize);
      res.json({
        blockedActors: blockedActors.map(blockedActor => blockedActor.toObject()),
        pagination,
      });
    }
    catch (error) {
      this.sendError(res, error, 'Failed to list actors blocked from following');
    }
  }

  /**
   * Lifts an instance-wide block. The actor has to follow again.
   *
   * DELETE /api/v1/admin/moderation/follow-blocks/:id
   */
  async unblockActor(req: Request, res: Response): Promise<void> {
    const blockId = req.params.id;
    if (!ExpressHelper.isValidUUID(blockId)) {
      res.status(400).json({
        error: 'Invalid block ID format',
        errorName: 'ValidationError',
      });
      return;
    }

    try {
      await this.moderationInterface.unblockActorInstanceWide(blockId);
      res.status(204).send();
    }
    catch (error) {
      this.sendError(res, error, 'Failed to unblock an actor from following');
    }
  }

  private sendError(res: Response, error: unknown, context: string): void {
    const known = ERROR_RESPONSES.find(([type]) => error instanceof type);
    if (known) {
      const [, status, errorName] = known;
      res.status(status).json({ error: (error as Error).message, errorName });
      return;
    }

    logError(error, context);
    res.status(500).json({
      error: 'An unexpected error occurred',
      errorName: 'UnknownError',
    });
  }
}
