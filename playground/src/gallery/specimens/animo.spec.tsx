import { AnimoConcept, CONCEPTS, conceptLabel, type ConceptId } from "../../concepts/animo/AnimoConcepts";
import { defineSpecimen } from "../types";

export default defineSpecimen<{ concept: ConceptId }>({
  id: "animo",
  title: "Animo · assistant presence sketches",
  category: "Concepts",
  where: "playground/src/concepts/animo/",
  stage: "full",
  notes: "Faceless sketches for the General assistant's presence in its sidebar plate. No mascot and no eyes: each concept shows state through the plate's material, light, shape or text. Every concept is shown in the same five states.",
  Component: AnimoConcept,
  states: CONCEPTS.map((concept) => ({ id: concept, label: conceptLabel(concept), props: { concept } })),
});
