import type { RingRestClient } from "ring-client-api/rest-client";

export interface RingDeleteResult {
  dingId: string;
  status: "deleted" | "already_gone" | "failed";
  error?: string;
}

/**
 * Permanently delete a ding/event from Ring cloud history.
 * Uses the app API surface: DELETE /evm/v2/dings/{event_id}
 */
export async function deleteRingDing(
  restClient: RingRestClient,
  dingId: string,
): Promise<RingDeleteResult> {
  const id = dingId.trim();
  if (!id) {
    return { dingId, status: "failed", error: "Empty ding id" };
  }

  try {
    await restClient.request({
      method: "DELETE",
      url: `https://api.ring.com/evm/v2/dings/${encodeURIComponent(id)}`,
      allowNoResponse: true,
    });
    return { dingId: id, status: "deleted" };
  } catch (error) {
    const status = extractHttpStatus(error);
    if (status === 404) {
      return { dingId: id, status: "already_gone" };
    }
    // Fallback older clients_api path used by some Ring clients.
    try {
      await restClient.request({
        method: "DELETE",
        url: `https://api.ring.com/clients_api/dings/${encodeURIComponent(id)}`,
        allowNoResponse: true,
      });
      return { dingId: id, status: "deleted" };
    } catch (fallbackError) {
      const fallbackStatus = extractHttpStatus(fallbackError);
      if (fallbackStatus === 404) {
        return { dingId: id, status: "already_gone" };
      }
      const message =
        fallbackError instanceof Error
          ? fallbackError.message
          : error instanceof Error
            ? error.message
            : String(fallbackError);
      return {
        dingId: id,
        status: "failed",
        error: status
          ? `Ring delete failed (HTTP ${status}): ${message}`
          : message,
      };
    }
  }
}

export async function deleteRingDings(
  restClient: RingRestClient,
  dingIds: string[],
): Promise<{
  deleted: string[];
  alreadyGone: string[];
  failed: Array<{ dingId: string; error: string }>;
}> {
  const deleted: string[] = [];
  const alreadyGone: string[] = [];
  const failed: Array<{ dingId: string; error: string }> = [];

  for (const dingId of dingIds) {
    const result = await deleteRingDing(restClient, dingId);
    if (result.status === "deleted") {
      deleted.push(result.dingId);
    } else if (result.status === "already_gone") {
      alreadyGone.push(result.dingId);
    } else {
      failed.push({
        dingId: result.dingId,
        error: result.error ?? "Unknown Ring delete error",
      });
    }
  }

  return { deleted, alreadyGone, failed };
}

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const withResponse = error as {
    response?: { status?: number };
    statusCode?: number;
    status?: number;
  };
  return (
    withResponse.response?.status ??
    withResponse.statusCode ??
    withResponse.status
  );
}
