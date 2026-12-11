const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function attemptStorageKey(pathname = window.location.pathname) {
  return `toursflow:pix-attempt:v1:${pathname}`;
}

export function parseAttempt(raw: string): { bookingId: string; idempotencyKey: string } | null {
  try {
    const data = JSON.parse(raw);
    if (typeof data?.bookingId !== 'string' || !UUID_PATTERN.test(data.bookingId)
      || typeof data.idempotencyKey !== 'string' || !UUID_PATTERN.test(data.idempotencyKey)) return null;
    return { bookingId: data.bookingId, idempotencyKey: data.idempotencyKey };
  } catch {
    return null;
  }
}

export function readRoutePixAttempt(pathname?: string) {
  try {
    return parseAttempt(window.sessionStorage.getItem(attemptStorageKey(pathname)) ?? '');
  } catch {
    return null;
  }
}
