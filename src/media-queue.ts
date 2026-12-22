/** Turns for conversions with the browser's codecs, which only have room for a few at a time. */

const isPhone = (() => {
  const nav = navigator as Navigator & { userAgentData?: { mobile: boolean } };
  return nav.userAgentData?.mobile
    ?? (/Mobi|Android|iPhone|iPad/.test(nav.userAgent) || (/Mac/.test(nav.userAgent) && nav.maxTouchPoints > 1));
})();
const PLACES = isPhone ? 1 : 2;

let free = PLACES;
const waiting: { places: number, start: () => void }[] = [];
/** Running tasks, and whether another one ran at the same time */
const running = new Set<{ hadCompany: boolean }>();

function startNext() {
  // In order, so that a task that has to run alone gets its turn too
  while (waiting.length > 0 && waiting[0].places <= free) {
    const { places, start } = waiting.shift()!;
    free -= places;
    start();
  }
}

/**
 * Runs a task when there is room for it.
 * @param alone Whether nothing else may run at the same time.
 * @returns Its result, and whether another task ran at the same time.
 */
export async function inTurn<T>(task: () => Promise<T>, alone = false): Promise<{ result: T, hadCompany: boolean }> {
  const places = alone ? PLACES : 1;
  await new Promise<void>(start => {
    waiting.push({ places, start });
    startNext();
  });
  const me = { hadCompany: running.size > 0 };
  for (const other of running) other.hadCompany = true;
  running.add(me);
  try {
    const result = await task();
    return { result, hadCompany: me.hadCompany };
  } finally {
    running.delete(me);
    free += places;
    startNext();
  }
}
