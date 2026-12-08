// Reports of a channel, a past broadcast or a clip: what a viewer may pick as the reason, sending one to
// controld's /api/reports, and the open reports moderators read. The calls are described in
// control/README.md#reports.

export type ReportTarget =
  | { type: "channel"; id: string }
  /** A past broadcast: `id` is `<stream>/<recording>`. */
  | { type: "broadcast"; id: string }
  /** A clip: `id` is the clip's id. */
  | { type: "clip"; id: string };

/** The reasons controld takes, with how the form words them. */
export const REPORT_REASONS = [
  { value: "spam", label: "Spam or scam" },
  { value: "harassment", label: "Harassment or bullying" },
  { value: "hate", label: "Hateful content" },
  { value: "sexual", label: "Sexual content" },
  { value: "violence", label: "Violence or dangerous acts" },
  { value: "self_harm", label: "Self-harm" },
  { value: "other", label: "Something else" },
] as const;

export const MAX_NOTE = 500;

export interface OpenReport {
  id: number;
  reporter: string;
  target_type: string;
  target_id: string;
  reason: string;
  note: string;
  created_at: string;
}

/** Sends a report; throws with controld's reason if it refuses. */
export async function sendReport(
  target: ReportTarget,
  reason: string,
  note: string,
): Promise<void> {
  const response = await fetch("/api/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target_type: target.type, target_id: target.id, reason, note }),
  });
  if (!response.ok) {
    const { error } = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(error ?? `report: ${response.status}`);
  }
}

/** The open reports, newest first; throws if the account may not read them. */
export async function openReports(signal?: AbortSignal): Promise<OpenReport[]> {
  const response = await fetch("/api/reports", { signal });
  if (!response.ok) throw new Error(`reports: ${response.status}`);
  return ((await response.json()) as { reports: OpenReport[] }).reports;
}

/** How a reason reads in the list. */
export function reasonLabel(reason: string): string {
  return REPORT_REASONS.find((r) => r.value === reason)?.label ?? reason;
}

/** The page a moderator opens to see what a report is about, if it has one. */
export function targetPage(
  report: Pick<OpenReport, "target_type" | "target_id">,
): string | undefined {
  return report.target_type === "clip"
    ? `/clip.html?id=${encodeURIComponent(report.target_id)}`
    : undefined;
}

/** What a report is about, in a line: "channel alice" or "broadcast alice.hang, 20260101T120000Z". */
export function describeTarget(report: Pick<OpenReport, "target_type" | "target_id">): string {
  return `${report.target_type} ${report.target_id.replace("/", ", ")}`;
}
