/**
 * Phones and low-memory machines. Running out of memory there can kill the
 * whole tab instead of raising an error, so they get the smaller models.
 */
export function isSmallDevice(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const mobile = /Android|iPhone|iPad|Mobile/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
  return mobile || (nav.deviceMemory ?? 8) < 8;
}
