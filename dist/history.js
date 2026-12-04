/**
 * Returns true when the event should be kept for the given date range.
 * Events without a parseable created_at are excluded.
 */
export function eventInRange(event, range = {}) {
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
export function shouldStopPagination(event, range = {}) {
    if (!range.from) {
        return false;
    }
    const created = new Date(event.created_at);
    if (Number.isNaN(created.getTime())) {
        return false;
    }
    return created < range.from;
}
export async function fetchCameraEvents(camera, options = {}) {
    const pageSize = options.pageSize ?? 50;
    const range = options.range ?? {};
    const collected = [];
    let paginationKey;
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
export async function fetchAllCameraEvents(cameras, options = {}) {
    const results = [];
    for (const camera of cameras) {
        const events = await fetchCameraEvents(camera, options);
        results.push({ camera, events });
    }
    return results;
}
//# sourceMappingURL=history.js.map