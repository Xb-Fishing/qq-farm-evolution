'use strict';

const transient = new Set([
  'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const unreachable = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EAFNOSUPPORT', 'EADDRNOTAVAIL']);

function hasResponse(error) {
  return error?.response != null || error?.status != null || error?.statusCode != null || error?.httpStatus != null;
}

function hasResponseOrAbort(error) {
  return error?.name === 'AbortError' || error?.name === 'CanceledError' || hasResponse(error);
}

function isReadTimeout(error, signal) {
  return signal.aborted && !hasResponse(error) && !error?.cause && !error?.errors
    && (error === signal.reason || error?.code === 'ERR_CANCELED' || error?.code === 'ABORT_ERR'
      || (error?.name === 'AbortError' && error.code === 20));
}

// Node reports the first address's code on an AggregateError. An unreachable
// family can mask a timeout on another address, or vice versa. Only retry a
// read if there is a transient cause and every other attempt is understood.
function isTransientReadFailure(error, allowed = transient) {
  const cause = error?.cause;
  if (hasResponseOrAbort(error) || hasResponseOrAbort(cause) || cause?.cause != null
      || (error?.errors != null && cause?.errors != null && error.errors !== cause.errors)) return false;
  const codes = [error?.code, cause?.code].filter(code => code != null);
  const attempts = error?.errors ?? cause?.errors;
  if (attempts === undefined && cause != null && cause.code == null) return false;
  if (attempts === undefined) return codes.length > 0 && codes.every(code => allowed.has(code));
  if (!Array.isArray(attempts) || codes.some(code => !allowed.has(code) && !unreachable.has(code))) return false;
  let interrupted = false;
  for (const attempt of attempts) {
    if (hasResponseOrAbort(attempt) || attempt?.cause != null || attempt?.errors != null) return false;
    if (allowed.has(attempt?.code)) interrupted = true;
    else if (!unreachable.has(attempt?.code)) return false;
  }
  return interrupted;
}

function mayTryAnotherAddress(error) {
  return isTransientReadFailure(error)
    || (!hasResponseOrAbort(error) && !error?.cause && !error?.errors && unreachable.has(error?.code));
}

module.exports = { isTransientReadFailure, isReadTimeout, mayTryAnotherAddress };
