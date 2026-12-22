import { BaseError, ConnectionError } from 'sequelize';

/**
 * Allowlisting error serializers for the shared pino logger.
 *
 * Sequelize and driver errors carry SQL text, bind parameters, row values and
 * driver detail strings (e.g. "Key (email)=(...) already exists"). pino's
 * default serializer copies all of it. These serializers emit only
 * diagnostic fields for database errors.
 */

type ErrorLike = Error & Record<string, any>;

// SQLSTATE classes whose messages describe the connection or the schema, not data.
const SAFE_SQLSTATE_CLASSES = ['08', '40', '42', '53', '57'];

function isErrorLike(value: unknown): value is ErrorLike {
  return typeof value === 'object' && value !== null && typeof (value as any).message === 'string';
}

// A raw pg driver error (or pg-boss's plain-object re-emit of one) has no
// Sequelize wrapper, so it is recognised by shape: a string severity plus a
// five-character SQLSTATE. Node system errors (EPIPE, EPERM) carry no severity.
function isRawPgError(err: ErrorLike): boolean {
  return typeof err.severity === 'string'
    && typeof err.code === 'string'
    && /^[0-9A-Z]{5}$/.test(err.code);
}

export function isDatabaseError(err: unknown): boolean {
  if (!isErrorLike(err)) {
    return false;
  }
  return err instanceof BaseError
    || (typeof err.name === 'string' && err.name.startsWith('Sequelize'))
    || Object.prototype.hasOwnProperty.call(err, 'sql')
    || Object.prototype.hasOwnProperty.call(err, 'parameters')
    || isRawPgError(err);
}

function driverString(err: ErrorLike, key: string): string | undefined {
  const value = err.original?.[key] ?? err.parent?.[key] ?? err[key];
  return typeof value === 'string' ? value : undefined;
}

export function safeErrorMessage(err: Error): string {
  if (!isDatabaseError(err)) {
    return err.message;
  }
  const e = err as ErrorLike;
  const code = driverString(e, 'code');
  if (err instanceof ConnectionError
    || (typeof code === 'string' && code.length === 5 && SAFE_SQLSTATE_CLASSES.includes(code.slice(0, 2)))) {
    return err.message;
  }
  let out = String(e.name);
  if (code) {
    out += ` [${code}]`;
  }
  const constraint = driverString(e, 'constraint');
  if (constraint) {
    out += ` constraint=${constraint}`;
  }
  const table = driverString(e, 'table');
  if (table) {
    out += ` table=${table}`;
  }
  return out;
}

function serializeDatabaseError(err: ErrorLike): Record<string, unknown> {
  const message = safeErrorMessage(err);
  const frames = String(err.stack ?? '').split('\n').filter(line => /^\s+at /.test(line));
  const out: Record<string, unknown> = {
    type: err.constructor?.name,
    name: err.name,
    message,
    stack: [`${err.name}: ${message}`, ...frames].join('\n'),
  };
  for (const key of ['code', 'constraint', 'table', 'column', 'schema', 'routine']) {
    const value = driverString(err, key);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  const fields = err.fields;
  if (Array.isArray(fields)) {
    out.fields = fields.filter(f => typeof f === 'string');
  }
  else if (fields && typeof fields === 'object') {
    out.fields = Object.keys(fields);
  }
  if (Array.isArray(err.errors)) {
    out.validation = err.errors.map((item: any) => ({
      path: item?.path,
      type: item?.type,
      validatorKey: item?.validatorKey,
    }));
  }
  return out;
}

const SCALAR_KEYS = ['code', 'errno', 'syscall', 'status', 'statusCode'];

// Allowlist for every non-database error. Body-parser errors carry the raw
// request text, axios errors carry request and response objects; anything
// not named here is dropped rather than copied.
export function serializeError(err: unknown): unknown {
  if (!isErrorLike(err)) {
    return err;
  }
  if (isDatabaseError(err)) {
    return serializeDatabaseError(err);
  }
  const out: Record<string, unknown> = {
    type: typeof err.type === 'string' ? err.type : err.constructor?.name,
    message: err.message,
    stack: err.stack,
  };
  for (const key of SCALAR_KEYS) {
    const value = err[key];
    if (typeof value === 'string' || typeof value === 'number') {
      out[key] = value;
    }
  }
  if (isErrorLike(err.cause)) {
    out.cause = serializeError(err.cause);
  }
  // An AggregateError keeps its inner errors in `errors`; they are logged under
  // pino's `aggregateErrors` key. Entries that are not errors are dropped.
  if (Array.isArray(err.errors)) {
    out.aggregateErrors = err.errors.filter(isErrorLike).map(serializeError);
  }
  return out;
}

export const logSerializers = { err: serializeError, error: serializeError };
