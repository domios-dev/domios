import { FerroLab } from "../../concepts/animo/ferro/FerroLab";
import { defineSpecimen } from "../types";

export default defineSpecimen<Record<string, never>>({
  id: "animo",
  title: "Animo · ferrofluid feelings",
  category: "Concepts",
  where: "playground/src/concepts/animo/ferro/",
  stage: "full",
  notes: "The assistant's presence as a drop of ferrofluid: black liquid metal that reflects the active theme. It has no face; like the animators' flour-sack exercise, every feeling is posture, weight and timing. Emotions sit on Russell's circumplex (pleasant to the right, activated to the top), each at three intensities. The same body plays at chat width and sidebar width.",
  Component: FerroLab,
  states: [{ id: "lab", label: "Feelings", props: {} }],
});
