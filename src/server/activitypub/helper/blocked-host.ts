/**
 * The one check for whether a host is covered by the instance block list.
 */

import config from 'config';

import { instanceHostFromOrigin } from '@/server/common/helper/instance-host';
import ModerationInterface from '@/server/moderation/interface';

/**
 * Returns true when a host is covered by the instance block list.
 *
 * This instance's own host is never blocked, and the list is not asked: a
 * legacy block row naming a parent of our domain would otherwise match through
 * the parent walk and block this instance's own traffic. A host with an empty
 * label (`evil.example..`, which normalizes to `evil.example.`, or `a..b`) is
 * always blocked, because the block lookup cannot key it and would fail open.
 * An empty string, meaning no host could be read, is not blocked.
 *
 * A lookup that throws propagates; each caller decides what that means.
 *
 * @param moderation - The moderation interface holding the block list
 * @param host - A host already normalized with `normalizeInstanceHost` or
 *   `instanceHostFromOrigin`
 * @returns True when the host is blocked
 */
export async function isHostBlocked(moderation: ModerationInterface, host: string): Promise<boolean> {
  if (!host || host === instanceHostFromOrigin(`https://${config.get<string>('domain')}`)) {
    return false;
  }
  if (host.split('.').includes('')) {
    return true;
  }
  return moderation.isInstanceBlocked(host);
}
