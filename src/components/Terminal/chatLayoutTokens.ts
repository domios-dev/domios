/** One column for the transcript and the composer bubble, so the two always line up. */
export const CHAT_READABLE_WIDTH_REM = 48;

export function chatLayoutTokens(readableWidthRem = CHAT_READABLE_WIDTH_REM) {
  return {
    maxWidthRem: readableWidthRem,
    variables: { "--ct-chat-readable-width": `${readableWidthRem}rem` },
  };
}
