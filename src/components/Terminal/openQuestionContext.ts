import { createContext } from "react";
import type { OpenQuestion } from "./questionAnswerModel";

/** The composer lends this to its own dock, so typed text can only reach the question mounted above it. */
export const OpenQuestionContext = createContext<(question: OpenQuestion | null) => void>(() => {});
