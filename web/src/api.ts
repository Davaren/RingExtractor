export interface CameraInfo {
  id: number;
  name: string;
  kind: string;
}

export interface EventRecord {
  ding_id_str: string;
  camera_id: number;
  camera_name: string;
  kind: string;
  created_at: string;
  state: string;
  recording_status: string;
  file_path: string | null;
  thumbnail_path?: string | null;
  thumbnail_crop_path?: string | null;
  thumbnail_sample_paths?: string[] | null;
  people_count?: number | null;
  duration?: number | null;
  status: string;
  error?: string;
}

export interface DownloadProgress {
  received: number;
  total: number | null;
}

export interface ExtractJob {
  id: string;
  status: "running" | "completed" | "failed";
  logs: string[];
  records: EventRecord[];
  progress: Record<string, DownloadProgress>;
  indexPath?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });

  const body = (await response.json().catch(() => ({}))) as T & {
    error?: string;
  };

  if (!response.ok) {
    throw new Error(body.error || `Request failed (${response.status})`);
  }

  return body;
}

export function getAuthStatus() {
  return request<{ authenticated: boolean }>("/api/auth/status");
}

export function login(email: string, password: string) {
  return request<
    | { status: "authenticated" }
    | {
        status: "needs_2fa";
        sessionId: string;
        prompt: string;
        method: "sms" | "email" | "totp" | "unknown";
        phone?: string;
      }
  >("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}

export function submit2fa(sessionId: string, code: string) {
  return request<{ status: "authenticated" }>("/api/auth/2fa", {
    method: "POST",
    body: JSON.stringify({ sessionId, code }),
  });
}

export function logout() {
  return request<{ status: "logged_out" }>("/api/auth/logout", {
    method: "POST",
    body: "{}",
  });
}

export function getCameras() {
  return request<CameraInfo[]>("/api/cameras");
}

export function getEvents() {
  return request<EventRecord[]>("/api/events");
}

export function deleteEvents(
  events: Array<{ camera_id: number; ding_id_str: string }>,
  options: { deleteFromRing?: boolean } = {},
) {
  return request<{
    deletedEvents: number;
    deletedFiles: number;
    missingFiles: number;
    ringDeleted: number;
    ringAlreadyGone: number;
    ringFailed: Array<{ ding_id_str: string; error: string }>;
    skippedEvents: number;
    events: EventRecord[];
  }>("/api/events/delete", {
    method: "POST",
    body: JSON.stringify({
      events,
      deleteFromRing: Boolean(options.deleteFromRing),
    }),
  });
}

export function startExtract(input: {
  from?: string;
  to?: string;
  noVideo?: boolean;
  concurrency?: number;
  cameraIds?: number[];
  excludeCameraIds?: number[];
}) {
  return request<{ jobId: string }>("/api/extract", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getExtractJob(jobId: string) {
  return request<ExtractJob>(`/api/extract/${jobId}`);
}

export function mediaUrl(filePath: string | null): string | null {
  if (!filePath) return null;
  const normalized = filePath.replace(/\\/g, "/");
  // Accept absolute (.../data/...), relative (data/...), or DATA_DIR-relative paths.
  const match = normalized.match(/(?:^|\/)data\/(.+)$/i);
  const relative = match ? match[1]! : normalized.replace(/^\.?\//, "");
  return `/api/media/${relative
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}
