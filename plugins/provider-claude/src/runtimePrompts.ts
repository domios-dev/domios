import type {
  AgentEvent,
  JsonValue,
  PendingPrompt,
  PromptAnswer,
  RpcId,
  RuntimeFailure,
  RuntimePermission,
  RuntimePermissionAction,
} from "@codeterm/plugin-sdk";

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function fail(code: RuntimeFailure["code"], message: string): never {
  throw { code, message } satisfies RuntimeFailure;
}

function normalizePermissionAction(value: unknown): RuntimePermissionAction {
  if (value === "read" || value === "write" || value === "command" || value === "other") {
    return value;
  }
  return "other";
}

export interface NormalizedQuestionOption {
  label: string;
  description: string;
}

export interface NormalizedQuestionItem {
  id: string;
  header: string;
  question: string;
  options: NormalizedQuestionOption[];
  multiSelect: boolean;
}

export function extractQuestionItems(raw: unknown): NormalizedQuestionItem[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: NormalizedQuestionItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < list.length && out.length < 16; i++) {
    const item = asObject(list[i]);
    const question = asText(item.question);
    if (!question) continue;
    let id = asText(item.id) ?? `q-${i + 1}`;
    if (seenIds.has(id)) id = `q-${i + 1}-${out.length + 1}`;
    seenIds.add(id);
    const header = asText(item.header) ?? `Question ${out.length + 1}`;
    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options: NormalizedQuestionOption[] = [];
    const seenOpts = new Set<string>();
    for (const rawOpt of rawOpts) {
      const optObj = asObject(rawOpt);
      const label = asText(optObj.label) ?? (typeof rawOpt === "string" ? asText(rawOpt) : undefined);
      if (!label || seenOpts.has(label)) continue;
      seenOpts.add(label);
      options.push({ label, description: asText(optObj.description) ?? "" });
    }
    out.push({
      id,
      header,
      question,
      options,
      multiSelect: item.multiSelect === true,
    });
  }
  return out;
}

export function buildPermissionPromptEvent(
  threadId: string,
  requestId: RpcId,
  params: Record<string, unknown>,
  turnId?: string,
): AgentEvent[] {
  const toolName = asText(params.toolName) ?? "tool";
  const summary = asText(params.summary) ?? `Allow ${toolName}?`;
  const allowAlways = params.allowAlways === true;
  const action = normalizePermissionAction(params.action);

  const options = [
    { label: "Allow once", value: "allow_once" },
    ...(allowAlways ? [{ label: "Always allow", value: "allow_always" }] : []),
    { label: "Reject", value: "reject_once" },
    { label: "Always reject", value: "reject_always" },
  ];

  const permission: RuntimePermission = {
    action,
    options: [
      { value: "allow_once", decision: "allow_once" },
      ...(allowAlways ? [{ value: "allow_always", decision: "allow_always" as const }] : []),
      { value: "reject_once", decision: "reject_once" },
      { value: "reject_always", decision: "reject_always" },
    ],
  };

  const fileDiffs = Array.isArray(params.fileDiffs) && params.fileDiffs.length > 0
    ? (toJson(params.fileDiffs) as JsonValue[])
    : undefined;

  const prompt: PendingPrompt = {
    question: summary,
    options,
  };

  return [
    {
      kind: "prompt",
      threadId,
      requestId,
      prompt,
      permission,
      ...(fileDiffs ? { fileDiffs } : {}),
    },
    {
      kind: "turnState",
      threadId,
      ...(turnId ? { turnId } : {}),
      state: "needs_input",
      detail: "awaitingApproval",
    },
  ];
}

export function buildQuestionPromptEvent(
  threadId: string,
  requestId: RpcId,
  params: Record<string, unknown>,
  turnId?: string,
): AgentEvent[] {
  const questions = extractQuestionItems(params.questions ?? asObject(params.input).questions);
  if (questions.length === 0) return [];
  const headline = questions.length === 1
    ? questions[0].question
    : `${questions[0].header}: ${questions[0].question}`;

  // Empty options + no permission metadata keeps AskUserQuestion on PromptKind::Structured,
  // independent of permission policies and Domios permission notifications.
  const prompt: PendingPrompt = {
    question: headline,
    options: [],
  };
  const document = asObject(params.document);
  const markdown = asText(document.markdown);
  const elicitation = toJson({
    mode: "questions",
    message: headline,
    questions,
    ...(markdown ? { document: { title: asText(document.title) ?? "Document", markdown } } : {}),
  });

  return [
    {
      kind: "prompt",
      threadId,
      requestId,
      prompt,
      elicitation,
    },
    {
      kind: "turnState",
      threadId,
      ...(turnId ? { turnId } : {}),
      state: "needs_input",
      detail: "awaitingInput",
    },
  ];
}

export function buildRuntimeAnswerReply(
  method: string,
  params: unknown,
  answer: PromptAnswer,
): JsonValue {
  const data = asObject(params);

  if (method === "permission/request") {
    if (answer.kind === "cancel") {
      return { decision: "reject_once", message: "Permission cancelled by owner" };
    }
    if (answer.kind !== "choice" || answer.values.length !== 1) {
      fail("invalid_schema", "Permission answer requires exactly one declared option");
    }
    const chosen = answer.values[0];
    const allowed = data.allowAlways === true
      ? ["allow_once", "allow_always", "reject_once", "reject_always"]
      : ["allow_once", "reject_once", "reject_always"];
    if (!allowed.includes(chosen)) {
      fail("invalid_schema", `Permission option '${chosen}' is not valid for this request`);
    }
    return { decision: chosen };
  }

  if (method === "question/request") {
    if (answer.kind === "cancel") {
      return { action: "cancel" };
    }
    if (answer.kind !== "text") {
      fail("invalid_schema", "Structured question requires a JSON answer payload");
    }
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(answer.text);
      parsed = asObject(raw);
    } catch {
      fail("invalid_schema", "Structured question answer must be valid JSON");
    }
    if (parsed.action === "cancel") {
      return { action: "cancel" };
    }
    if (parsed.action !== "answer") {
      fail("invalid_schema", "Structured question action must be 'answer' or 'cancel'");
    }
    const answersObj = asObject(parsed.answers);
    const questions = extractQuestionItems(data.questions ?? asObject(data.input).questions);
    if (questions.length === 0) {
      fail("invalid_schema", "Pending question request has no declared questions");
    }

    const validIds = new Set(questions.map((q) => q.id));
    for (const key of Object.keys(answersObj)) {
      if (!validIds.has(key)) {
        fail("invalid_schema", `Unknown question id '${key}'`);
      }
    }

    const normalized: Record<string, string | string[]> = {};
    for (const q of questions) {
      const rawValue = answersObj[q.id];
      if (Array.isArray(rawValue)) {
        const items = rawValue
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim());
        if (items.length === 0) {
          fail("invalid_schema", `Question '${q.header}' requires at least one answer`);
        }
        if (!q.multiSelect && items.length > 1) {
          fail("invalid_schema", `Question '${q.header}' accepts a single answer`);
        }
        normalized[q.id] = q.multiSelect ? items : items[0];
      } else if (typeof rawValue === "string" && rawValue.trim().length > 0) {
        normalized[q.id] = rawValue.trim();
      } else {
        fail("invalid_schema", `Question '${q.header}' requires an answer`);
      }
    }
    return toJson({ action: "answer", answers: normalized });
  }

  fail("unsupported", `Unsupported pending Claude runtime request: ${method}`);
}
