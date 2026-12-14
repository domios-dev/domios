import type { ToolEvent } from "./toolEvents";

export interface AskedQuestion {
  question: string;
  answer?: string;
}

function answerText(value: unknown): string | undefined {
  const text = Array.isArray(value) ? value.filter((item) => typeof item === "string").join(", ") : value;
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

/** Results quote each answer next to its own question: `"question"="answer"`. */
function quotedAnswer(result: string, question: string, others: readonly string[]): string | undefined {
  const marker = `"${question}"="`;
  const at = result.indexOf(marker);
  if (at < 0) return undefined;
  let rest = result.slice(at + marker.length);
  for (const other of others) {
    const next = rest.indexOf(`", "${other}"="`);
    if (next >= 0) return answerText(rest.slice(0, next));
  }
  const sentence = rest.indexOf("\". ");
  if (sentence >= 0) rest = rest.slice(0, sentence);
  else rest = rest.slice(0, Math.max(0, rest.lastIndexOf("\"")));
  return answerText(rest);
}

/** The questions a tool call asks, recognised by the shape of its input, with the answers once they are known. */
export function askedQuestions(event: ToolEvent): AskedQuestion[] | null {
  const input = event.message.toolInput;
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input.questions : undefined;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions = raw.map((item) => {
    const question = item && typeof item === "object" ? (item as Record<string, unknown>).question : undefined;
    return typeof question === "string" ? question.trim() : "";
  });
  if (questions.some((question) => !question)) return null;
  const answers = input?.answers;
  const given = answers && typeof answers === "object" && !Array.isArray(answers) ? answers as Record<string, unknown> : {};
  return questions.map((question, index) => {
    const answer = answerText(given[question])
      ?? (event.result ? quotedAnswer(event.result, question, questions.slice(index + 1)) : undefined);
    if (!answer) return { question };
    const item = raw[index] as Record<string, unknown>;
    return { question, answer: item.isSecret === true || item.secret === true ? "Hidden answer" : answer };
  });
}

/** An answer sent as a message keeps its wire form in history, which the daemon reads to close the question; people read this. */
export function sentAnswerText(content: string): string | undefined {
  if (!content.startsWith("{\"answers\":")) return undefined;
  let parsed: { itemId?: unknown; answers?: unknown };
  try { parsed = JSON.parse(content) as typeof parsed; } catch { return undefined; }
  if (typeof parsed.itemId !== "string" || Object.keys(parsed).length !== 2 || !Array.isArray(parsed.answers) || parsed.answers.length === 0) return undefined;
  const lines: string[] = [];
  for (const raw of parsed.answers as unknown[]) {
    const answer = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    if (typeof answer.questionId !== "string" || !Array.isArray(answer.values)) return undefined;
    const line = answerText([...answer.values, answer.text]);
    if (!line) return undefined;
    lines.push(line);
  }
  return lines.join("\n");
}

/** One question in one line, so that the answer is never read as part of it. */
export function askedQuestionLine({ question, answer }: AskedQuestion): string {
  return answer ? `${question} → ${answer}` : question;
}

export function askedQuestionLabel(event: ToolEvent): string | undefined {
  return askedQuestions(event)
    ?.map(askedQuestionLine)
    .join(" · ");
}
