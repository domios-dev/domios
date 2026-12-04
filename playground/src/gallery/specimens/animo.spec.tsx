import { CONCEPT_COPY, PRESENCE_CONCEPTS, PresenceLab, type PresenceConcept } from "../../concepts/animo/presence/PresenceLab";
import { defineSpecimen } from "../types";

export default defineSpecimen<{ concept: PresenceConcept }>({
  id: "animo",
  title: "Animo · assistant presence",
  category: "Concepts",
  where: "playground/src/concepts/animo/presence/",
  stage: "full",
  notes: "Living materials for the General assistant's presence: no face, no mascot. Each concept fills a space as wide as the sidebar or the chat and 150 to 200px tall, takes every colour from the active theme, and moves through idle, thinking, working, done, needs you and quiet, plus three gestures (point, nod, exhale). Play a task runs one story through all of them.",
  Component: PresenceLab,
  states: PRESENCE_CONCEPTS.map((concept) => ({ id: concept, label: CONCEPT_COPY[concept].name, props: { concept } })),
});
