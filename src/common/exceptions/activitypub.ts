// Validation Errors

class InvalidRemoteCalendarIdentifierError extends Error {
  constructor(message?: string) {
    super(message || 'Invalid remote calendar identifier format. Expected username@domain');
  }
}

class InvalidRepostPolicyError extends Error {
  constructor(message?: string) {
    super(message || 'Invalid auto-repost policy value');
  }
}

class InvalidRepostPolicySettingsError extends Error {
  constructor(message?: string) {
    super(message || 'Invalid auto-repost policy settings: auto-repost reposts cannot be enabled without enabling auto-repost originals');
  }
}

class InvalidSharedEventUrlError extends Error {
  constructor(message?: string) {
    super(message || 'Invalid event URL for sharing');
  }
}

// Not Found Errors

class FollowRelationshipNotFoundError extends Error {
  constructor(message?: string) {
    super(message || 'Follow relationship not found');
  }
}

class RemoteCalendarNotFoundError extends Error {
  constructor(message?: string) {
    super(message || 'Remote calendar not found');
  }
}

class BlockedActorNotFoundError extends Error {
  constructor(message?: string) {
    super(message || 'Blocked actor not found');
    this.name = 'BlockedActorNotFoundError';
    Object.setPrototypeOf(this, BlockedActorNotFoundError.prototype);
  }
}

// WebFinger/Federation Errors

class RemoteDomainUnreachableError extends Error {
  constructor(message?: string) {
    super(message || 'Cannot connect to remote domain');
  }
}

class ActivityPubNotSupportedError extends Error {
  constructor(message?: string) {
    super(message || 'Remote server does not support ActivityPub');
  }
}

class RemoteProfileFetchError extends Error {
  constructor(message?: string) {
    super(message || 'Failed to fetch remote actor profile');
  }
}

// Operation Errors

class SelfFollowError extends Error {
  constructor(message?: string) {
    super(message || 'Calendar cannot follow itself');
  }
}

class AlreadyFollowingError extends Error {
  constructor(message?: string) {
    super(message || 'Already following this calendar');
  }
}

/**
 * Thrown when synchronous signed federation delivery fails before a
 * meaningful HTTP response is received from the remote server. Covers:
 *   - signing failures (no key, missing actor)
 *   - network/TLS/timeout errors
 *   - SSRF block (private IP rejected by validateUrlNotPrivate)
 *
 * Non-2xx HTTP responses do NOT throw this error; the caller receives
 * `{ status, data: null }` instead so it can decide how to react to a
 * legitimate remote rejection (403, 404, etc.).
 */
class FederationDeliveryError extends Error {
  constructor(message?: string) {
    super(message || 'Federation delivery failed');
    this.name = 'FederationDeliveryError';
    Object.setPrototypeOf(this, FederationDeliveryError.prototype);
  }
}

export {
  InvalidRemoteCalendarIdentifierError,
  InvalidRepostPolicyError,
  InvalidRepostPolicySettingsError,
  InvalidSharedEventUrlError,
  FollowRelationshipNotFoundError,
  RemoteCalendarNotFoundError,
  BlockedActorNotFoundError,
  RemoteDomainUnreachableError,
  ActivityPubNotSupportedError,
  RemoteProfileFetchError,
  SelfFollowError,
  AlreadyFollowingError,
  FederationDeliveryError,
};
