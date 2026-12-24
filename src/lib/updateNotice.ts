export interface UpdateNoticeInput {
  title: string;
  body: string;
  failed: boolean;
  error: string | null;
  latestVersion: string | null;
}

export function updateNotice(input: UpdateNoticeInput) {
  return {
    // A failure is about what is still running, so it names no newer version.
    title: input.latestVersion && !input.failed ? `${input.title} v${input.latestVersion}` : input.title,
    body: input.error || input.body,
    severity: input.failed ? "Error" as const : "Info" as const,
    level: input.failed ? "failure" as const : "verbose" as const,
    retry: input.failed,
  };
}
