import { PresenceBoard } from "../../concepts/animo/presence/PresenceLab";
import { defineSpecimen } from "../types";

export default defineSpecimen<{ size: "sidebar" | "chat" }>({
  id: "animo",
  title: "Animo · assistant presence",
  category: "Concepts",
  where: "playground/src/concepts/animo/presence/",
  stage: "full",
  notes: "Living materials for the General assistant's presence: no face, no mascot. All four concepts react together to one set of states and gestures, so they compare side by side. Each fills a space as wide as the sidebar or the chat and takes every colour from the active theme. Every state also forms a sign people already know: dots for thinking, a filling line for working, a check for done, an arrow for needs you.",
  Component: PresenceBoard,
  states: [
    { id: "sidebar", label: "All four · sidebar width", props: { size: "sidebar" } },
  ],
});
