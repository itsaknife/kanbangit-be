/** Only categorical diagnostics may leave this function: provider errors can contain prompts/keys. */
const PROVIDER_STATUSES = new Set([
  'INVALID_ARGUMENT',
  'FAILED_PRECONDITION',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'RESOURCE_EXHAUSTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
]);
const NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
export function geminiErrorDiagnostic(error: unknown) {
  const root = record(error);
  const message = typeof root.message === 'string' ? root.message.slice(0, 16000) : '';
  let payload: Record<string, unknown> = {};
  try {
    const parsed = record(JSON.parse(message));
    payload = record(parsed.error ?? parsed);
  } catch {
    /* Non-JSON network error. */
  }
  const rawStatus = root.status ?? payload.code;
  const httpStatus =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const providerStatus =
    typeof payload.status === 'string' && PROVIDER_STATUSES.has(payload.status)
      ? payload.status
      : undefined;
  const codes: string[] = [];
  const names: string[] = [];
  let item: unknown = error;
  for (let depth = 0; depth < 5 && item; depth++) {
    const current = record(item);
    if (typeof current.code === 'string' && NETWORK_CODES.has(current.code))
      codes.push(current.code);
    if (current.name === 'TimeoutError' || current.name === 'AbortError') names.push(current.name);
    item = current.cause;
  }
  let reason = 'UNKNOWN';
  if (httpStatus === 429 || providerStatus === 'RESOURCE_EXHAUSTED') reason = 'QUOTA_EXCEEDED';
  else if (
    /user location.*not supported|location is not supported|not available in your (country|region)/i.test(
      message,
    )
  )
    reason = 'REGION_UNSUPPORTED';
  else if (
    /API_KEY_(IP_ADDRESS_BLOCKED|HTTP_REFERRER_BLOCKED|SERVICE_BLOCKED)|requests from.*blocked/i.test(
      message,
    )
  )
    reason = 'KEY_RESTRICTED';
  else if (httpStatus === 401 || /API_KEY_INVALID|api key not valid|invalid api key/i.test(message))
    reason = 'INVALID_CREDENTIALS';
  else if (httpStatus === 403) reason = 'ACCESS_DENIED';
  else if (httpStatus === 404) reason = 'MODEL_UNAVAILABLE';
  else if (/billing.*(enabled|required)|free tier.*not available/i.test(message))
    reason = 'BILLING_REQUIRED';
  else if (
    names.length ||
    codes.some((code) => code.includes('TIMEOUT') || code === 'ETIMEDOUT') ||
    httpStatus === 504
  )
    reason = 'TIMEOUT';
  else if (codes.length || /fetch failed/i.test(message)) reason = 'NETWORK_ERROR';
  else if (httpStatus && httpStatus >= 500) reason = 'PROVIDER_UNAVAILABLE';
  else if (httpStatus === 400) reason = 'INVALID_REQUEST';
  return { reason, httpStatus, providerStatus, networkCode: codes[0] };
}

export function geminiErrorLog(error: unknown, operation: string, model: string) {
  const diagnostic = geminiErrorDiagnostic(error);
  const safeModel = /^[a-zA-Z0-9_./-]{1,120}$/.test(model) ? model : 'invalid';
  const safeOperation = ['text', 'json', 'embedding'].includes(operation) ? operation : 'unknown';
  return `Gọi Gemini thất bại [operation=${safeOperation} model=${safeModel} reason=${diagnostic.reason} httpStatus=${diagnostic.httpStatus ?? 'none'} providerStatus=${diagnostic.providerStatus ?? 'none'} networkCode=${diagnostic.networkCode ?? 'none'}]`;
}
