import { useState } from "react";
import { Segmented } from "../../../../src/components/shared/Segmented";
import { defineSpecimen } from "../types";

function SegmentedSpecimen({ options, initial }: { options: string[]; initial: number }) {
  const [value, setValue] = useState(options[initial]);
  return <Segmented value={value} options={options.map((option) => ({ value: option, label: option }))} onChange={setValue} aria-label={`${options.length} option segmented control`} />;
}

export default defineSpecimen({
  id: "liquid-segmented",
  title: "Segmented controls",
  category: "Controls",
  where: "src/components/shared/Segmented.tsx",
  notes: "Click a segment to watch the shipped liquid thumb travel.",
  Component: SegmentedSpecimen,
  states: [
    { id: "two-options", label: "Segmented · two options", props: { options: ["Local", "Mesh"], initial: 0 } },
    { id: "three-options", label: "Segmented · three options", props: { options: ["Compact", "Cozy", "Roomy"], initial: 1 } },
    { id: "four-options", label: "Segmented · four options", props: { options: ["Dreams", "Inspect", "Activity", "Settings"], initial: 0 } },
  ],
});
