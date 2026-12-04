import { AnimoLab, type AnimoLabPart } from "../../concepts/animo/AnimoLab";
import { defineSpecimen } from "../types";

export default defineSpecimen<{ part: AnimoLabPart; chatting?: boolean; systemOpen?: boolean }>({
  id: "animo",
  title: "Animo · the assistant's presence",
  category: "Concepts",
  where: "playground/src/concepts/animo/",
  stage: "wide",
  notes:
    "A small orb that lives in the General assistant's sidebar plate and plays ready-made moves chosen by name, so a move costs no tokens. "
    + "The plate reuses the shipped Team unit parts; apps, jobs, services and utilities fold under its handle and appear only when one exists. "
    + "The tag (<animo do=\"wink\" strength=\"soft\" />) is the same for every owner; the assistant's name and colour are the owner's.",
  Component: AnimoLab,
  states: [
    { id: "plate", label: "Sidebar plate", props: { part: "plate" } },
    { id: "plate-system", label: "Plate · apps, jobs, services open", props: { part: "plate", systemOpen: true } },
    { id: "plate-chat", label: "Plate · chatting with Rollo", props: { part: "plate", chatting: true } },
    { id: "strength", label: "Moves × strength", props: { part: "strength" } },
    { id: "lab", label: "Expression lab · cue strip", props: { part: "lab" } },
  ],
});
