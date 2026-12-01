// Moved to common so domains outside ActivityPub (the calendar's remote-editor
// lookup and category proxy) can bound their federation requests too.
export { federationRequestBounds } from '@/server/common/helper/request-bounds';
