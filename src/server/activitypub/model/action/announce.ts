import { v4 as uuidv4 } from 'uuid';
import { ActivityPubActivity } from '@/server/activitypub/model/base';
import { parsePublished } from '@/server/activitypub/helper/parse-published';

class AnnounceActivity extends ActivityPubActivity {

  constructor( actorUrl: string, accountIdentifier: string ) {
    super(actorUrl);
    this.type = 'Announce';
    this.object = accountIdentifier;
    this.id = actorUrl + '/shares/'+ uuidv4();
  }

  static fromObject(object: Record<string,any>): AnnounceActivity | null {
    if (!object || typeof object !== 'object') {
      return null;
    }

    if (!object.actor || typeof object.actor !== 'string') {
      return null;
    }

    if (!object.object || typeof object.object !== 'string') {
      return null;
    }

    let activity = new AnnounceActivity(object.actor, object.object);
    if ( object.id ) {
      activity.id = object.id;
    }
    if ( typeof object.to === 'string' || Array.isArray(object.to) ) {
      activity.to = object.to;
    }
    if ( typeof object.cc === 'string' || Array.isArray(object.cc) ) {
      activity.cc = object.cc;
    }
    activity.published = parsePublished(object.published);

    return activity;
  }
}

export default AnnounceActivity;
