/** Delay the next new inquiry; never retries a provider request. */
export function parkingDiagnosticDelay(
  starts: readonly number[],
  now: number,
  minimumIntervalMs: number,
  maximumRequestsPerMinute: number,
): number {
  let earliest = now;
  if (starts.length)
    earliest = Math.max(
      earliest,
      starts[starts.length - 1] + minimumIntervalMs,
    );
  if (starts.length >= maximumRequestsPerMinute)
    earliest = Math.max(
      earliest,
      starts[starts.length - maximumRequestsPerMinute] + 60250,
    );
  return Math.max(0, earliest - now);
}
