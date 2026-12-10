/**
 * formatExpiry.ts — Human-readable expiry of a listing or mission, shared by
 * every view that shows one: the absolute date plus how long is left, e.g.
 * "Dec 3, 2026, 4:30 PM · in 4 days".
 *
 * The current time is never read here: the caller passes the validated time
 * from `getNow()` (unix seconds), or null if there is none. Without it only
 * the date is shown.
 */

function span(secs: number): string {
  const minutes = Math.round(secs / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;

  const hours = Math.round(secs / 3600);
  if (hours < 48) return `${hours} h`;

  const days = Math.round(secs / 86400);
  return `${days} days`;
}

/** "in 3 h" / "2 days ago" for a moment relative to `nowSecs` (both unix seconds). */
export function formatRelative(targetSecs: number, nowSecs: number): string {
  const diff = targetSecs - nowSecs;

  if (Math.abs(diff) < 60) return 'now';

  return diff > 0 ? `in ${span(diff)}` : `${span(-diff)} ago`;
}

/** `expiresAt` is unix seconds (the event's NIP-40 `expiration`). */
export function formatExpiry(expiresAt: number, nowSecs: number | null): string {
  const date = new Date(expiresAt * 1000).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  if (nowSecs === null) return date;

  return `${date} · ${expiresAt <= nowSecs ? 'expired' : formatRelative(expiresAt, nowSecs)}`;
}
