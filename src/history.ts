import type { CameraEvent, CameraEventResponse } from "ring-client-api";
import type { RingCamera } from "ring-client-api";

export interface DateRange {
  from?: Date;
  to?: Date;
}

export interface CameraLike {
  id: number;
  name: string;
  getEvents(options?: {
    limit?: number;
    pagination_key?: string;
  }): Promise<CameraEventResponse>;
}

export interface HistoryFetchOptions {
  pageSize?: number;
  range?: DateRange;
}

/**
 * Returns true when the event should be kept for the given date range.
 * Events without a parseable created_at are excluded.
 */
export function eventInRange(event: CameraEvent, range: DateRange = {}): boolean {
  const created = new Date(event.created_at);
  if (Number.isNaN(created.getTime())) {
    return false;
  }
  if (range.from && created < range.from) {
    return false;
  }
  if (range.to && created > range.to) {
    return false;
  }
  return true;
}

/**
 * True when pagination should stop because this event is older than --from.
 * Events are returned newest-first, so once we hit one older than from, later pages are older too.
 */
export function shouldStopPagination(
  event: CameraEvent,
  range: DateRange = {},
): boolean {
  if (!range.from) {
    return false;
  }
  const created = new Date(event.created_at);
  if (Number.isNaN(created.getTime())) {
    return false;
  }
  return created < range.from;
}

export async function fetchCameraEvents(
  camera: CameraLike,
  options: HistoryFetchOptions = {},
): Promise<CameraEvent[]> {
  const pageSize = options.pageSize ?? 50;
  const range = options.range ?? {};
  const collected: CameraEvent[] = [];
  let paginationKey: string | undefined;

  for (;;) {
    const response = await camera.getEvents({
      limit: pageSize,
      pagination_key: paginationKey,
    });

    const events = response.events ?? [];
    if (events.length === 0) {
      break;
    }

    let stop = false;
    for (const event of events) {
      if (shouldStopPagination(event, range)) {
        stop = true;
        break;
      }
      if (eventInRange(event, range)) {
        collected.push(event);
      }
    }

    if (stop) {
      break;
    }

    const nextKey = response.meta?.pagination_key;
    if (!nextKey || nextKey === paginationKey) {
      break;
    }
    paginationKey = nextKey;
  }

  return collected;
}

export async function fetchAllCameraEvents(
  cameras: RingCamera[],
  options: HistoryFetchOptions = {},
): Promise<Array<{ camera: RingCamera; events: CameraEvent[] }>> {
  const results: Array<{ camera: RingCamera; events: CameraEvent[] }> = [];

  for (const camera of cameras) {
    const events = await fetchCameraEvents(camera, options);
    results.push({ camera, events });
  }

  return results;
}
