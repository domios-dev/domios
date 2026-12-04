import { AnimoSketchBoard } from "../../concepts/animo/AnimoSketches";
import { defineSpecimen } from "../types";

export default defineSpecimen<{ view: "board" | "plate" | "space" }>({
  id: "animo-sketches",
  title: "Animo · creature sketches",
  category: "Concepts",
  where: "playground/src/concepts/animo/AnimoSketches.tsx",
  stage: "wide",
  notes: "Flat sketches of six candidate creatures for the assistant's presence, each in the same five expressions, and each at the real 34px plate slot. Pick a direction here before any 3D work.",
  Component: AnimoSketchBoard,
  states: [
    { id: "space", label: "Space · one liquid creature that uses its plate", props: { view: "space" } },
    { id: "board", label: "Directions × expressions", props: { view: "board" } },
    { id: "plate", label: "In the sidebar plate · 34px", props: { view: "plate" } },
  ],
});
