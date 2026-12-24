import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApiError as ApiErrorBody,
  AuditEventDto,
  BackupDto,
  InstanceDto,
  JobDto,
  JobEventDto,
  MaintenanceTaskDto,
  ScheduleDto,
  SetupRequestDto,
  SystemStatusDto,
  UserDto,
  ValidationReport,
} from "../shared/types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** How long a normal API call may take before it is reported as a timeout. */
const REQUEST_TIMEOUT_MS = 30_000;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: "same-origin",
      headers: {
        ...(init?.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
      signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...init,
    });
  } catch (err) {
    // A dropped connection and a slow server are different problems and must
    // not both read as "Failed to fetch".
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ApiError(0, "timeout", "Lintel took too long to answer. Check your connection and try again.");
    }
    throw new ApiError(
      0,
      "network",
      "Lintel could not be reached. Check your internet connection; nothing you typed was lost.",
    );
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    // A gateway-style status can still carry the real reason, for example a
    // refused payment provider request. Show that sentence; use the generic
    // message only when the body has none, as with a proxy error page.
    let body: ApiErrorBody | null = null;
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      /* non-JSON gateway error */
    }
    const reason = typeof body?.error?.message === "string" ? body.error.message.trim() : "";
    if (reason !== "") {
      throw new ApiError(res.status, body?.error?.code ?? "backend_unavailable", reason, body?.error?.details);
    }
    throw new ApiError(
      res.status,
      "backend_unavailable",
      "Lintel's server is not available right now. It may be starting up; try again in a moment.",
    );
  }
  if (!res.ok) {
    let body: ApiErrorBody | null = null;
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      /* non-JSON error */
    }
    // A schema failure carries the useful sentence in its first detail. Showing
    // only "Request validation failed" hides which field needs attention.
    let message = body?.error?.message ?? `HTTP ${res.status}`;
    const details = body?.error?.details;
    if (
      message === "Request validation failed" &&
      Array.isArray(details) &&
      typeof (details[0] as { message?: unknown } | undefined)?.message === "string"
    ) {
      message = (details[0] as { message: string }).message;
    }
    const code = body?.error?.code ?? "unknown";
    // A protected request returning 401 means the session expired. Announce it
    // once so the auth provider can explain the redirect to the sign-in page.
    // Credential endpoints, verification links and /me are deliberately excluded:
    // a wrong password and an ordinary signed-out visit are not expired sessions.
    const authPath = path.startsWith("/api/auth/");
    const expectedAuthFailure =
      path === "/api/auth/me" ||
      path === "/api/auth/login" ||
      path === "/api/auth/register" ||
      path === "/api/auth/forgot-password" ||
      path === "/api/auth/reset-password" ||
      path === "/api/auth/verify-email" ||
      path === "/api/auth/resend-verification" ||
      path === "/api/auth/invitation/validate" ||
      path === "/api/auth/accept-invitation";
    if (
      res.status === 401 &&
      code === "unauthorized" &&
      (!authPath || !expectedAuthFailure) &&
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function"
    ) {
      window.dispatchEvent(new CustomEvent("lintel:session-expired", { detail: { path } }));
    }
    // A subscription restriction is explained by a contextual paywall, not by a
    // generic error. Announce it so any page can open that explanation without
    // knowing about billing.
    if (
      code === "subscription_required" &&
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function"
    ) {
      window.dispatchEvent(
        new CustomEvent("lintel:subscription-required", {
          detail: body?.error?.details ?? {},
        }),
      );
    }
    throw new ApiError(res.status, code, message, details);
  }
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  del: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "DELETE", body: body === undefined ? undefined : JSON.stringify(body) }),
  upload: <T>(path: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<T>(path, { method: "POST", body: form });
  },
};

export interface UseApiResult<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

export function useApi<T>(path: string | null, opts: { pollMs?: number } = {}): UseApiResult<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!path) {
      setLoading(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const result = await request<T>(path);
        if (alive.current) {
          setData(result);
          setError(null);
        }
      } catch (err) {
        if (alive.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive.current) setLoading(false);
      }
      if (opts.pollMs) {
        timer = setTimeout(load, opts.pollMs);
      }
    };
    setLoading(true);
    void load();
    return () => {
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, nonce, opts.pollMs ?? 0]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, loading, refresh };
}

export interface JobWatch {
  job: JobDto | null;
  events: JobEventDto[];
  error: string | null;
  done: boolean;
  refresh: () => void;
}

/** Poll a job with incremental event fetching until it settles. */
export function useJob(jobId: string | null): JobWatch {
  const [job, setJob] = useState<JobDto | null>(null);
  const [events, setEvents] = useState<JobEventDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const cursor = useRef(0);

  useEffect(() => {
    cursor.current = 0;
    setEvents([]);
    setJob(null);
    setError(null);
  }, [jobId]);

  useEffect(() => {
    if (!jobId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const res = await api.get<{ job: JobDto; events: JobEventDto[]; nextCursor: number }>(
          `/api/jobs/${jobId}?after=${cursor.current}`,
        );
        if (stopped) return;
        setJob(res.job);
        if (res.events.length > 0) {
          cursor.current = res.nextCursor;
          setEvents((prev) => [...prev, ...res.events]);
        }
        setError(null);
        if (res.job.status === "queued" || res.job.status === "running") {
          timer = setTimeout(poll, 1200);
        }
      } catch (err) {
        if (!stopped) {
          setError(err instanceof Error ? err.message : String(err));
          timer = setTimeout(poll, 4000);
        }
      }
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, nonce]);

  return {
    job,
    events,
    error,
    done: job ? job.status === "succeeded" || job.status === "failed" || job.status === "canceled" : false,
    refresh: () => setNonce((n) => n + 1),
  };
}

// ---------------------------------------------------------------------------
// Endpoint helpers
// ---------------------------------------------------------------------------

export const endpoints = {
  me: "/api/auth/me",
  instances: "/api/instances",
  activity: "/api/activity",
  deposit: "/api/deposit",
  adminOverview: "/api/admin/overview",
};

export type {
  AuditEventDto,
  BackupDto,
  InstanceDto,
  JobDto,
  JobEventDto,
  MaintenanceTaskDto,
  ScheduleDto,
  SetupRequestDto,
  SystemStatusDto,
  UserDto,
  ValidationReport,
};
