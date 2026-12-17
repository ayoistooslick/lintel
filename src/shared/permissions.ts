/**
 * Account permission restrictions an administrator can apply without banning
 * or suspending the account. Login and read-only account access stay available.
 */
export const ACCOUNT_PERMISSION_DEFINITIONS = [
  {
    id: "tournament.create",
    label: "Create tournaments",
    summary: "Start a new hosted Tabbycat tournament.",
  },
  {
    id: "tournament.manage",
    label: "Manage tournaments",
    summary: "Change settings, start/stop, rebuild, delete or reveal Tabbycat credentials.",
  },
  {
    id: "tournament.content",
    label: "Edit tournament content",
    summary: "Set up data, rounds, motions, draws and results.",
  },
  {
    id: "assistant.use",
    label: "Use the assistant",
    summary: "Send messages to the tournament assistant.",
  },
  {
    id: "maintenance.use",
    label: "Use backups and updates",
    summary: "Create or restore backups and update Tabbycat.",
  },
] as const;

export type AccountPermissionId = (typeof ACCOUNT_PERMISSION_DEFINITIONS)[number]["id"];

export const ACCOUNT_PERMISSION_IDS = ACCOUNT_PERMISSION_DEFINITIONS.map((p) => p.id) as AccountPermissionId[];

export function isAccountPermissionId(value: string): value is AccountPermissionId {
  return (ACCOUNT_PERMISSION_IDS as string[]).includes(value);
}

export function parseRestrictions(raw: unknown): AccountPermissionId[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is AccountPermissionId => typeof item === "string" && isAccountPermissionId(item)))];
}
