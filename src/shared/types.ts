// ---------------------------------------------------------------------------
// Domain DTOs returned by the Lintel API (never include secrets unless noted)
// ---------------------------------------------------------------------------

import type { NormalizedChange, TournamentConfig } from "./preferences";

export type InstanceStatus =
  | "pending"
  | "deploying"
  | "recovering"
  | "running"
  | "stopped"
  | "failed"
  | "error"
  | "deleting"
  | "deleted";

export type HealthStatus = "unknown" | "healthy" | "degraded" | "unhealthy";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export type SetupRequestKind = "configure" | "import";
export type SetupRequestStatus =
  | "draft"
  | "invalid"
  | "validated"
  | "queued"
  | "running"
  | "succeeded"
  | "failed";

export type BackupStatus = "creating" | "available" | "failed" | "deleted";
export type BackupKind = "manual" | "scheduled" | "pre-update" | "pre-restore";

export interface UserDto {
  id: string;
  email: string;
  name: string;
  role: "user" | "admin";
  createdAt: number;
  /** IANA timezone. Empty until the account (or their browser) sets one. */
  timezone?: string;
  /** Current account plan: free, weekly or monthly. */
  plan?: string;
  /** True only after the account owner proves control of the email address. */
  emailVerified?: boolean;
  emailVerifiedAt?: number | null;
}

export interface InstanceDto {
  id: string;
  userId: string;
  userEmail?: string;
  name: string;
  slug: string;
  tabbycatVersion: string;
  rounds: number;
  port: number;
  status: InstanceStatus;
  pid: number | null;
  isPublic: boolean;
  healthStatus: HealthStatus;
  healthMessage: string;
  healthCheckedAt: number | null;
  lastError: string | null;
  deployJobId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Path prefix where the tournament is served by the Lintel proxy. */
  urlPath: string;
  /** Full URL (uses LINTEL_BASE_URL when set). */
  url: string;
  /**
   * The tournament's own hostname (for example
   * `https://regent-open.lintel.goldens.dev/`), or null when the wildcard
   * domain is not configured. `/t/<slug>/` always keeps working.
   */
  domainUrl: string | null;
  /**
   * Whether the tournament has an administrator account the owner can be
   * signed into. Passwords are never stored or sent to the browser.
   */
  hasAdminAccount: boolean;
  adminAccount: string | null;
  /** How far the last deployment got, so a failure names the real stage. */
  deployStage: DeployStageReport;
  /** Whether a rebuild preserves the tournament's data. */
  canRebuild: RebuildSafety;
  /** Free-plan tournament expiry timestamp (ms), or null for paid/unlimited. */
  expiresAt: number | null;
  /** Whether the tournament has expired and is read-only. */
  expired: boolean;
}

export type DeployStage =
  | "record"
  | "database"
  | "code"
  | "dependencies"
  | "frontend"
  | "migrate"
  | "static"
  | "tournament"
  | "start"
  | "health";

export interface DeployStageEntry {
  stage: DeployStage;
  label: string;
  at: number;
  ok: boolean;
}

export interface DeployStageReport {
  stage: DeployStage | null;
  label: string | null;
  at: number | null;
  history: DeployStageEntry[];
}

export interface RebuildSafety {
  safe: boolean;
  reason: string;
  preservesData: boolean;
}

export type AiOperationStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

/** What stopped an assistant operation, in a form the page can explain. */
export type AiErrorKind =
  | "network"
  | "timeout"
  | "backend_unavailable"
  | "provider"
  | "tool"
  | "job"
  | "server_restart"
  | "canceled";

export interface AiOperationStep {
  tool: string;
  summary: string;
  ok: boolean;
}

export interface AiOperationDto {
  id: string;
  conversationId: string;
  instanceId: string | null;
  status: AiOperationStatus;
  progress: { label: string; at: number }[];
  steps: AiOperationStep[];
  result: {
    reply: string;
    requestId?: string;
    model?: string;
    attachments?: {
      uploadId: string;
      filename: string;
      kind: string | null;
      rows: number;
      problems: number;
      duplicate: boolean;
    }[];
  } | null;
  error: string | null;
  errorKind: AiErrorKind | null;
  /** Streamed answer text that has arrived so far while the turn is running. */
  partial?: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export interface AiRecommendation {
  id: string;
  severity: "high" | "medium" | "info";
  title: string;
  detail: string;
  prompt?: string;
}

export interface AiContextDto {
  instance: { id: string; name: string; slug: string; status: string; url: string } | null;
  overview: {
    tournament: { name: string; slug: string; shortName: string; active: boolean };
    counts: {
      institutions: number;
      teams: number;
      speakers: number;
      adjudicators: number;
      venues: number;
      rounds: number;
      motions: number;
      debates: number;
      ballots: number;
      confirmedBallots: number;
    };
    rounds: {
      id: number;
      seq: number;
      name: string;
      abbreviation: string;
      stage: "preliminary" | "elimination";
      drawType: string;
      drawStatus: string;
      motionsReleased: string;
      debateCount: number;
      availableTeams: number;
      availableAdjudicators: number;
      availableVenues: number;
      startsAt: string | null;
    }[];
    publicMotionsEnabled: boolean;
    motionsEnabled: boolean;
    publicPages: { label: string; path: string; status: number; ok: boolean; error: string | null }[];
  } | null;
  recommendations: AiRecommendation[];
  error?: string;
}

export interface JobDto {
  id: string;
  type: string;
  ownerId: string | null;
  instanceId: string | null;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  result: unknown | null;
  createdAt: number;
  updatedAt: number;
}

export interface JobEventDto {
  id: number;
  jobId: string;
  ts: number;
  level: "debug" | "info" | "warning" | "error";
  step: string;
  message: string;
}

export interface SetupRequestDto {
  id: string;
  userId: string;
  instanceId: string;
  kind: SetupRequestKind;
  status: SetupRequestStatus;
  payload: Record<string, unknown>;
  validationReport: ValidationReport | null;
  jobId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ValidationIssue {
  file?: string;
  row?: number;
  field?: string;
  message: string;
  severity: "error" | "warning";
}

export interface ValidationReport {
  ok: boolean;
  checkedAt: number;
  files: {
    filename: string;
    rows: number;
    kind: string;
  }[];
  issues: ValidationIssue[];
  /**
   * For configure requests: the tournament's real settings as read from the
   * instance, with the labels and choices its Tabbycat version defines.
   */
  preferenceConfig?: TournamentConfig;
  /**
   * For configure requests: the exact values that passed validation. This is
   * what the apply step writes, so a change is never validated as one thing
   * and applied as another.
   */
  normalizedChanges?: NormalizedChange[];
  /** Tournament name to apply, when the request changes it. */
  name?: string | null;
  /** Tournament short name to apply, when the request changes it. */
  shortName?: string | null;
  /**
   * For imports: what Tabbycat itself reported. `authoritative` says whether the
   * instance was asked at all; without it a green report only means Lintel's
   * early check passed.
   */
  importRun?: ImportRunReport;
}

export interface ImportRunReport {
  /** Whether the instance's own importer was consulted. */
  authoritative: boolean;
  /** Whether the instance's own check accepted the files. */
  tabbycatOk: boolean;
  /** Why the instance could not be consulted, when it could not. */
  note?: string;
  finishedAt?: number;
  /** What each file actually created, once the import has run. */
  files?: { kind: string; created: number; skipped: number; errors: number }[];
  /** Tabbycat's parsed errors, with file, row and field where it named them. */
  issues?: ValidationIssue[];
}

export interface BackupDto {
  id: string;
  instanceId: string;
  label: string;
  kind: BackupKind;
  status: BackupStatus;
  sizeBytes: number;
  sha256: string | null;
  verified: boolean;
  verificationReport: BackupVerification | null;
  tabbycatVersion: string | null;
  createdAt: number;
}

export interface BackupVerification {
  integrityCheck: string;
  tables: Record<string, number>;
  mediaFiles: number;
  verifiedAt: number;
}

export interface MaintenanceTaskDto {
  id: string;
  instanceId: string;
  kind: string;
  status: "running" | "succeeded" | "failed";
  jobId: string | null;
  summary: string;
  detail: Record<string, unknown>;
  createdAt: number;
  finishedAt: number | null;
}

export interface AuditEventDto {
  id: number;
  ts: number;
  actorId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  ip: string;
  meta: Record<string, unknown>;
}

export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface ScheduleDto {
  id: string;
  instanceId: string | null;
  kind: "health_check" | "backup";
  enabled: boolean;
  intervalMinutes: number;
  nextRunAt: number;
  lastRunAt: number | null;
}

export type HealthCheckStatus = "ok" | "attention" | "failing" | "unknown";

export interface HealthCheckItem {
  id: string;
  label: string;
  status: HealthCheckStatus;
  detail: string;
  nextStep?: string;
}

export interface HealthReport {
  status: HealthCheckStatus;
  summary: string;
  checks: HealthCheckItem[];
  checkedAt: number;
  counts: { ok: number; attention: number; failing: number; unknown: number };
}

export interface AiUsageDto {
  limit: number;
  used: number;
  remaining: number;
  timezone: string;
  day: string;
  resetAt: number;
  resetLabel: string;
}

export interface SystemStatusDto {
  prerequisites: { name: string; ok: boolean; detail: string }[];
  versions: { tag: string; cached: boolean }[];
  counts: { users: number; instances: number; runningInstances: number; jobs: number };
  dataDir: string;
  diskFreeBytes: number | null;
  hostingAvailable: boolean;
}
