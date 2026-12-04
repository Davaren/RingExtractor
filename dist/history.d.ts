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
export declare function eventInRange(event: CameraEvent, range?: DateRange): boolean;
/**
 * True when pagination should stop because this event is older than --from.
 * Events are returned newest-first, so once we hit one older than from, later pages are older too.
 */
export declare function shouldStopPagination(event: CameraEvent, range?: DateRange): boolean;
export declare function fetchCameraEvents(camera: CameraLike, options?: HistoryFetchOptions): Promise<CameraEvent[]>;
export declare function fetchAllCameraEvents(cameras: RingCamera[], options?: HistoryFetchOptions): Promise<Array<{
    camera: RingCamera;
    events: CameraEvent[];
}>>;
