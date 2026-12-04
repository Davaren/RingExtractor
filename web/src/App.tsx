import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  deleteEvents,
  getAuthStatus,
  getCameras,
  getEvents,
  getExtractJob,
  login,
  logout,
  mediaUrl,
  startExtract,
  submit2fa,
  type CameraInfo,
  type EventRecord,
  type ExtractJob,
} from "./api";

type View = "loading" | "login" | "twofa" | "workspace";

function defaultFromDate(): string {
  const date = new Date();
  date.setDate(date.getDate() - 3);
  return date.toISOString().slice(0, 10);
}

function eventKey(event: Pick<EventRecord, "camera_id" | "ding_id_str">): string {
  return `${event.camera_id}:${event.ding_id_str}`;
}

export interface PoseFrame {
  label: string;
  path: string;
  url: string;
}

/** Prefer subject crop for browse/table thumbs; fall back to full frame. */
function browseThumbUrl(event: EventRecord): string | null {
  return mediaUrl(event.thumbnail_crop_path ?? event.thumbnail_path ?? null);
}

/** Individual pose-cropped sample frames (1%, 10–90%) with labels. */
function eventPoseFrames(event: EventRecord): PoseFrame[] {
  const frames: PoseFrame[] = [];
  const seen = new Set<string>();
  for (const filePath of event.thumbnail_sample_paths ?? []) {
    if (!/\.crop\.jpe?g$/i.test(filePath)) {
      continue;
    }
    const url = mediaUrl(filePath);
    if (!url || seen.has(url)) {
      continue;
    }
    const match = filePath.match(/\.p(\d{2})\.crop\.jpe?g$/i);
    const label = match ? `${Number(match[1])}%` : "frame";
    seen.add(url);
    frames.push({ label, path: filePath, url });
  }
  if (frames.length === 0 && event.thumbnail_crop_path) {
    const url = mediaUrl(event.thumbnail_crop_path);
    if (url) {
      frames.push({ label: "best", path: event.thumbnail_crop_path, url });
    }
  }
  return frames;
}

/** Pose-cropped sample frames only (1%, 10–90%), for hover cycling. */
function sampleCropUrls(event: EventRecord): string[] {
  return eventPoseFrames(event).map((frame) => frame.url);
}

/** Resting = best pose crop; hover cycles pose crops from each sample frame. */
function HoverCycleThumb({
  event,
  alt,
}: {
  event: EventRecord;
  alt: string;
}) {
  const cropUrls = sampleCropUrls(event);
  const restUrl = browseThumbUrl(event) ?? cropUrls[0] ?? null;
  const [index, setIndex] = useState(0);
  const [hovering, setHovering] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hovering || cropUrls.length < 2) {
      if (timerRef.current != null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      setIndex(0);
      return;
    }
    for (const url of cropUrls) {
      const img = new Image();
      img.src = url;
    }
    setIndex(0);
    timerRef.current = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % cropUrls.length);
    }, 550);
    return () => {
      if (timerRef.current != null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [hovering, cropUrls.join("|")]);

  if (!restUrl) {
    return <div className="browse-placeholder">No thumbnail</div>;
  }

  const src =
    hovering && cropUrls.length > 0
      ? cropUrls[index % cropUrls.length]!
      : restUrl;

  return (
    <div
      className="hover-cycle-thumb"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <img src={src} alt={alt} loading="lazy" />
    </div>
  );
}

export function App() {
  const [view, setView] = useState<View>("loading");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [twofaPrompt, setTwofaPrompt] = useState("");
  const [twofaMethod, setTwofaMethod] = useState<
    "sms" | "email" | "totp" | "unknown"
  >("sms");
  const [sessionId, setSessionId] = useState("");
  const [twofaCode, setTwofaCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [cameras, setCameras] = useState<CameraInfo[]>([]);
  const [selectedCameraIds, setSelectedCameraIds] = useState<number[]>([]);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [from, setFrom] = useState(defaultFromDate);
  const [to, setTo] = useState("");
  const [noVideo, setNoVideo] = useState(false);
  const [concurrency, setConcurrency] = useState(2);
  const [job, setJob] = useState<ExtractJob | null>(null);
  const [eventsView, setEventsView] = useState<"grid" | "table">("grid");
  const [activeEvent, setActiveEvent] = useState<EventRecord | null>(null);
  const [frameViewer, setFrameViewer] = useState<{
    event: EventRecord;
    index: number;
  } | null>(null);
  const [selectedEventKeys, setSelectedEventKeys] = useState<string[]>([]);

  function openFrameViewer(event: EventRecord, index = 0): void {
    const frames = eventPoseFrames(event);
    if (frames.length === 0) {
      return;
    }
    setActiveEvent(null);
    setFrameViewer({
      event,
      index: Math.max(0, Math.min(index, frames.length - 1)),
    });
  }

  useEffect(() => {
    void (async () => {
      try {
        const status = await getAuthStatus();
        if (status.authenticated) {
          await loadWorkspace();
          setView("workspace");
        } else {
          setView("login");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setView("login");
      }
    })();
  }, []);

  useEffect(() => {
    if (!job || job.status !== "running") return;

    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await getExtractJob(job.id);
          setJob(next);
          if (next.status === "running" && next.records.length > 0) {
            setEvents(next.records);
          }
          if (next.status !== "running") {
            setEvents(next.records.length ? next.records : await getEvents());
            setSelectedEventKeys([]);
            setBusy(false);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        }
      })();
    }, 1000);

    return () => window.clearInterval(timer);
  }, [job]);

  async function loadWorkspace(): Promise<void> {
    const [cameraList, eventList] = await Promise.all([
      getCameras(),
      getEvents(),
    ]);
    setCameras(cameraList);
    setSelectedCameraIds((current) => {
      const known = new Set(cameraList.map((camera) => camera.id));
      const retained = current.filter((id) => known.has(id));
      return retained.length ? retained : cameraList.map((camera) => camera.id);
    });
    setEvents(eventList);
  }

  function toggleCamera(cameraId: number): void {
    setSelectedCameraIds((current) =>
      current.includes(cameraId)
        ? current.filter((id) => id !== cameraId)
        : [...current, cameraId],
    );
  }

  function selectAllCameras(): void {
    setSelectedCameraIds(cameras.map((camera) => camera.id));
  }

  function selectNoCameras(): void {
    setSelectedCameraIds([]);
  }

  async function handleLogin(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await login(email, password);
      if (result.status === "needs_2fa") {
        setSessionId(result.sessionId);
        setTwofaPrompt(result.prompt);
        setTwofaMethod(result.method);
        setView("twofa");
      } else {
        await loadWorkspace();
        setView("workspace");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTwofa(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await submit2fa(sessionId, twofaCode);
      await loadWorkspace();
      setView("workspace");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await logout();
      setCameras([]);
      setSelectedCameraIds([]);
      setEvents([]);
      setSelectedEventKeys([]);
      setJob(null);
      setPassword("");
      setView("login");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function toggleEventSelection(event: EventRecord): void {
    const key = eventKey(event);
    setSelectedEventKeys((current) =>
      current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key],
    );
  }

  function selectAllEvents(): void {
    setSelectedEventKeys(events.map((item) => eventKey(item)));
  }

  function clearEventSelection(): void {
    setSelectedEventKeys([]);
  }

  async function handleDeleteSelected(deleteFromRing: boolean): Promise<void> {
    if (selectedEventKeys.length === 0) {
      setError("Select at least one event to delete.");
      return;
    }

    const count = selectedEventKeys.length;
    const confirmed = deleteFromRing
      ? window.confirm(
          `Permanently delete ${count} selected event(s) from Ring cloud AND this local archive?\n\nThis removes the recording from your Ring account history and deletes local files. This cannot be undone.`,
        )
      : window.confirm(
          `Delete ${count} selected event(s) from this local archive only?\n\nRing cloud copies are kept. Local files cannot be recovered.`,
        );
    if (!confirmed) {
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload = events
        .filter((item) => selectedEventKeys.includes(eventKey(item)))
        .map((item) => ({
          camera_id: item.camera_id,
          ding_id_str: item.ding_id_str,
        }));
      const selected = new Set(selectedEventKeys);
      const result = await deleteEvents(payload, { deleteFromRing });
      setEvents(result.events);
      setSelectedEventKeys([]);
      if (activeEvent && selected.has(eventKey(activeEvent))) {
        setActiveEvent(null);
      }
      if (frameViewer && selected.has(eventKey(frameViewer.event))) {
        setFrameViewer(null);
      }
      if (result.ringFailed.length > 0) {
        const first = result.ringFailed[0]!;
        setError(
          `Deleted ${result.deletedEvents} locally. Ring cloud failed for ${result.ringFailed.length} event(s) (kept locally), e.g. ${first.ding_id_str}: ${first.error}`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExtract(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (selectedCameraIds.length === 0) {
      setError("Select at least one camera to extract.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { jobId } = await startExtract({
        from: from || undefined,
        to: to || undefined,
        noVideo,
        concurrency,
        cameraIds: selectedCameraIds,
      });
      const started = await getExtractJob(jobId);
      setJob(started);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  if (view === "loading") {
    return (
      <div className="app-shell">
        <p className="empty">Loading…</p>
      </div>
    );
  }

  if (view === "login" || view === "twofa") {
    return (
      <div className="app-shell login-stage">
        <div>
          <h1 className="brand brand-lg">Ring Extractor</h1>
          <p className="lede">
            Pull motion and ding history from your Ring cameras, then archive
            the recordings locally.
          </p>
        </div>

        <div className="panel">
          {view === "login" ? (
            <form className="login-form" onSubmit={handleLogin}>
              <label className="field">
                <span>Email</span>
                <input
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </label>
              <p className="help">
                This app signs in with email/password, then an SMS code. In the
                Ring app go to Account Settings → Two-factor authentication and
                set verification to Text Message. Passkeys and authenticator
                apps are not used here. After one successful login, a refresh
                token is saved for later runs.
              </p>
              {error ? <p className="error">{error}</p> : null}
              <button className="btn btn-primary" type="submit" disabled={busy}>
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </form>
          ) : (
            <form className="twofa-form" onSubmit={handleTwofa}>
              <p className="lede" style={{ marginBottom: "0.25rem" }}>
                {twofaPrompt}
              </p>
              {twofaMethod === "totp" ? (
                <p className="help">
                  Ring did not send an SMS because this account is set to
                  authenticator verification. Switch Two-factor authentication
                  to Text Message in the Ring app, then come back and sign in
                  again.
                </p>
              ) : (
                <p className="help">
                  Check your phone for a text from Ring and enter the code
                  below. Passkeys cannot be used for this login.
                </p>
              )}
              <label className="field">
                <span>{twofaMethod === "sms" ? "SMS code" : "Verification code"}</span>
                <input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={twofaCode}
                  onChange={(e) => setTwofaCode(e.target.value)}
                  required
                  disabled={twofaMethod === "totp"}
                />
              </label>
              {error ? <p className="error">{error}</p> : null}
              <div className="row">
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={busy || twofaMethod === "totp"}
                >
                  {busy ? "Verifying…" : "Verify SMS code"}
                </button>
                <button
                  className="btn btn-ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setView("login");
                    setTwofaCode("");
                    setError(null);
                  }}
                >
                  Back
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="workspace-header">
        <div>
          <p className="brand brand-sm">Ring Extractor</p>
          <p className="lede" style={{ marginBottom: 0 }}>
            {cameras.length} camera{cameras.length === 1 ? "" : "s"} connected
          </p>
        </div>
        <button
          className="btn btn-ghost"
          type="button"
          onClick={() => void handleLogout()}
          disabled={busy}
        >
          Log out
        </button>
      </header>

      <div className="workspace-grid">
        <section className="panel">
          <h2 className="section-title">Extract</h2>
          <div className="camera-picker">
            <div className="row camera-picker-actions">
              <span className="field-label">Cameras</span>
              <button
                className="btn btn-ghost btn-compact"
                type="button"
                onClick={selectAllCameras}
                disabled={busy || cameras.length === 0}
              >
                All
              </button>
              <button
                className="btn btn-ghost btn-compact"
                type="button"
                onClick={selectNoCameras}
                disabled={busy || cameras.length === 0}
              >
                None
              </button>
            </div>
            <div className="camera-list">
              {cameras.map((camera) => {
                const checked = selectedCameraIds.includes(camera.id);
                return (
                  <label className="camera-option" key={camera.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleCamera(camera.id)}
                      disabled={busy}
                    />
                    <span>
                      {camera.name}
                      <small>ID {camera.id}</small>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="help">
              {selectedCameraIds.length} of {cameras.length} selected
            </p>
          </div>

          <form className="extract-form" onSubmit={handleExtract}>
            <label className="field">
              <span>From</span>
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label className="field">
              <span>To (optional)</span>
              <input
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Concurrency</span>
              <input
                type="number"
                min={1}
                max={8}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value) || 1)}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={noVideo}
                onChange={(e) => setNoVideo(e.target.checked)}
              />
              Metadata only (skip video downloads)
            </label>
            {error ? <p className="error">{error}</p> : null}
            <button className="btn btn-primary" type="submit" disabled={busy}>
              {busy ? "Running…" : "Start extract"}
            </button>
          </form>

          {job ? (
            <>
              <h2 className="section-title" style={{ marginTop: "1.5rem" }}>
                Job {job.status}
              </h2>
              <pre className="log-box">
                {job.logs.length ? job.logs.join("\n") : "Waiting for progress…"}
              </pre>
              {job.error ? <p className="error">{job.error}</p> : null}
            </>
          ) : null}
        </section>

        <section className="panel browse-panel">
          <div className="browse-header">
            <h2 className="section-title" style={{ marginBottom: 0 }}>
              Browse ({events.length})
            </h2>
            <div className="row">
              <button
                className={`btn btn-ghost btn-compact ${eventsView === "grid" ? "btn-active" : ""}`}
                type="button"
                onClick={() => setEventsView("grid")}
              >
                Grid
              </button>
              <button
                className={`btn btn-ghost btn-compact ${eventsView === "table" ? "btn-active" : ""}`}
                type="button"
                onClick={() => setEventsView("table")}
              >
                Table
              </button>
            </div>
          </div>

          {events.length > 0 ? (
            <div className="row browse-actions">
              <button
                className="btn btn-ghost btn-compact"
                type="button"
                disabled={busy}
                onClick={selectAllEvents}
              >
                Select all
              </button>
              <button
                className="btn btn-ghost btn-compact"
                type="button"
                disabled={busy || selectedEventKeys.length === 0}
                onClick={clearEventSelection}
              >
                Clear
              </button>
              <button
                className="btn btn-ghost btn-compact"
                type="button"
                disabled={busy || selectedEventKeys.length === 0}
                onClick={() => void handleDeleteSelected(false)}
              >
                Delete local ({selectedEventKeys.length})
              </button>
              <button
                className="btn btn-danger btn-compact"
                type="button"
                disabled={busy || selectedEventKeys.length === 0}
                onClick={() => void handleDeleteSelected(true)}
                title="Delete from Ring cloud history and this local archive"
              >
                Delete permanently ({selectedEventKeys.length})
              </button>
            </div>
          ) : null}

          {events.length === 0 ? (
            <p className="empty">No extracted events yet.</p>
          ) : eventsView === "grid" ? (
            <div className="browse-grid">
              {events.map((item) => {
                const key = eventKey(item);
                const selected = selectedEventKeys.includes(key);
                const thumb = browseThumbUrl(item);
                const video = mediaUrl(item.file_path);
                const progress =
                  item.status === "pending" ? job?.progress[key] : undefined;
                const percent =
                  progress && progress.total
                    ? Math.min(100, (progress.received / progress.total) * 100)
                    : null;
                return (
                  <div
                    className={`browse-card ${selected ? "browse-card-selected" : ""}`}
                    key={key}
                  >
                    <label className="browse-select">
                      <input
                        type="checkbox"
                        checked={selected}
                        disabled={busy}
                        onChange={() => toggleEventSelection(item)}
                        onClick={(e) => e.stopPropagation()}
                      />
                      <span className="sr-only">Select event</span>
                    </label>
                    <div className="browse-card-body">
                      <button
                        type="button"
                        className="browse-thumb-btn"
                        onClick={() => setActiveEvent(item)}
                      >
                        <div className="browse-thumb">
                          {thumb || sampleCropUrls(item).length > 0 ? (
                            <HoverCycleThumb
                              event={item}
                              alt={`${item.camera_name} ${item.kind}`}
                            />
                          ) : (
                            <div className="browse-placeholder">No thumbnail</div>
                          )}
                          {progress ? (
                            <div
                              className="video-progress"
                              role="progressbar"
                              aria-label="Video download progress"
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={
                                percent === null
                                  ? undefined
                                  : Math.round(percent)
                              }
                            >
                              <div
                                className={`video-progress-fill ${percent === null ? "video-progress-indeterminate" : ""}`}
                                style={
                                  percent === null
                                    ? undefined
                                    : { width: `${percent}%` }
                                }
                              />
                            </div>
                          ) : null}
                        </div>
                      </button>
                      <div className="browse-meta">
                        <button
                          type="button"
                          className="browse-meta-open"
                          onClick={() => setActiveEvent(item)}
                        >
                          <strong>{item.camera_name}</strong>
                          <span>
                            {new Date(item.created_at).toLocaleString()}
                          </span>
                        </button>
                        <span className="browse-tags">
                          <span className="chip">{item.kind}</span>
                          {typeof item.duration === "number" ? (
                            <span className="chip">
                              {Math.round(item.duration)}s
                            </span>
                          ) : null}
                          {video ? (
                            <span className="chip chip-accent">video</span>
                          ) : null}
                          {eventPoseFrames(item).length > 0 ? (
                            <button
                              type="button"
                              className="chip chip-action"
                              onClick={() => openFrameViewer(item)}
                            >
                              {eventPoseFrames(item).length} frames
                            </button>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        checked={
                          events.length > 0 &&
                          selectedEventKeys.length === events.length
                        }
                        disabled={busy}
                        onChange={(e) => {
                          if (e.target.checked) {
                            selectAllEvents();
                          } else {
                            clearEventSelection();
                          }
                        }}
                        aria-label="Select all events"
                      />
                    </th>
                    <th>Thumb</th>
                    <th>When</th>
                    <th>Camera</th>
                    <th>Kind</th>
                    <th>Status</th>
                    <th>Frames</th>
                    <th>Video</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((item) => {
                    const key = eventKey(item);
                    const selected = selectedEventKeys.includes(key);
                    const href = mediaUrl(item.file_path);
                    const thumb = browseThumbUrl(item);
                    return (
                      <tr
                        key={key}
                        className={selected ? "row-selected" : undefined}
                      >
                        <td>
                          <input
                            type="checkbox"
                            checked={selected}
                            disabled={busy}
                            onChange={() => toggleEventSelection(item)}
                            aria-label={`Select ${item.camera_name} ${item.ding_id_str}`}
                          />
                        </td>
                        <td>
                          {thumb || sampleCropUrls(item).length > 0 ? (
                            <button
                              type="button"
                              className="table-thumb-btn"
                              onClick={() => setActiveEvent(item)}
                            >
                              <span className="table-thumb">
                                <HoverCycleThumb event={item} alt="" />
                              </span>
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>{new Date(item.created_at).toLocaleString()}</td>
                        <td>{item.camera_name}</td>
                        <td>{item.kind}</td>
                        <td>
                          <span className={`status status-${item.status}`}>
                            {item.status}
                          </span>
                        </td>
                        <td>
                          {eventPoseFrames(item).length > 0 ? (
                            <button
                              type="button"
                              className="chip chip-action"
                              onClick={() => openFrameViewer(item)}
                            >
                              {eventPoseFrames(item).length} frames
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {href ? (
                            <a className="video-link" href={href} target="_blank" rel="noreferrer">
                              Open
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {activeEvent ? (
        <div className="lightbox" role="dialog" aria-modal="true">
          <button
            className="lightbox-backdrop"
            type="button"
            aria-label="Close"
            onClick={() => setActiveEvent(null)}
          />
          <div className="lightbox-panel">
            <div className="lightbox-media">
              {mediaUrl(activeEvent.file_path) ? (
                <video
                  controls
                  autoPlay
                  src={mediaUrl(activeEvent.file_path) ?? undefined}
                  poster={mediaUrl(activeEvent.thumbnail_path ?? null) ?? undefined}
                />
              ) : mediaUrl(activeEvent.thumbnail_path ?? null) ? (
                <img
                  src={mediaUrl(activeEvent.thumbnail_path ?? null) ?? undefined}
                  alt={activeEvent.camera_name}
                />
              ) : (
                <p className="empty">No media available for this event.</p>
              )}
            </div>
            <div className="lightbox-meta">
              <strong>{activeEvent.camera_name}</strong>
              <span>{new Date(activeEvent.created_at).toLocaleString()}</span>
              <span>
                {activeEvent.kind}
                {typeof activeEvent.duration === "number"
                  ? ` · ${Math.round(activeEvent.duration)}s`
                  : ""}
              </span>
              <div className="lightbox-actions">
                {eventPoseFrames(activeEvent).length > 0 ? (
                  <button
                    className="chip chip-action"
                    type="button"
                    onClick={() => openFrameViewer(activeEvent)}
                  >
                    {eventPoseFrames(activeEvent).length} frames
                  </button>
                ) : null}
                <button
                  className="btn btn-ghost"
                  type="button"
                  onClick={() => setActiveEvent(null)}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {frameViewer ? (
        <div className="lightbox" role="dialog" aria-modal="true">
          <button
            className="lightbox-backdrop"
            type="button"
            aria-label="Close frames"
            onClick={() => setFrameViewer(null)}
          />
          <div className="lightbox-panel frames-panel">
            {(() => {
              const frames = eventPoseFrames(frameViewer.event);
              const current =
                frames[frameViewer.index] ?? frames[0] ?? null;
              if (!current) {
                return (
                  <div className="lightbox-meta">
                    <p className="empty">No pose frames available.</p>
                    <button
                      className="btn btn-ghost"
                      type="button"
                      onClick={() => setFrameViewer(null)}
                    >
                      Close
                    </button>
                  </div>
                );
              }
              return (
                <>
                  <div className="lightbox-media frames-media">
                    <div className="iphone-frame">
                      <img
                        src={current.url}
                        alt={`${frameViewer.event.camera_name} at ${current.label}`}
                      />
                    </div>
                  </div>
                  <div className="lightbox-meta">
                    <strong>{frameViewer.event.camera_name}</strong>
                    <span>
                      Pose frame {current.label}
                      {frames.length > 1
                        ? ` · ${frameViewer.index + 1} of ${frames.length}`
                        : ""}
                    </span>
                    <div className="frame-tokens" role="tablist" aria-label="Sample frames">
                      {frames.map((frame, index) => (
                        <button
                          key={frame.url}
                          type="button"
                          role="tab"
                          aria-selected={index === frameViewer.index}
                          className={`chip chip-action ${index === frameViewer.index ? "chip-active" : ""}`}
                          onClick={() =>
                            setFrameViewer({
                              event: frameViewer.event,
                              index,
                            })
                          }
                        >
                          {frame.label}
                        </button>
                      ))}
                    </div>
                    <div className="lightbox-actions">
                      <button
                        className="btn btn-ghost"
                        type="button"
                        disabled={frameViewer.index <= 0}
                        onClick={() =>
                          setFrameViewer({
                            event: frameViewer.event,
                            index: frameViewer.index - 1,
                          })
                        }
                      >
                        Previous
                      </button>
                      <button
                        className="btn btn-ghost"
                        type="button"
                        disabled={frameViewer.index >= frames.length - 1}
                        onClick={() =>
                          setFrameViewer({
                            event: frameViewer.event,
                            index: frameViewer.index + 1,
                          })
                        }
                      >
                        Next
                      </button>
                      <button
                        className="btn btn-ghost"
                        type="button"
                        onClick={() => {
                          setFrameViewer(null);
                          setActiveEvent(frameViewer.event);
                        }}
                      >
                        Open video
                      </button>
                      <button
                        className="btn btn-ghost"
                        type="button"
                        onClick={() => setFrameViewer(null)}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}
    </div>
  );
}
