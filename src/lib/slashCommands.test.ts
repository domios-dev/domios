import { expect, it } from "vitest";
import { commandSuggestions, filterSlashCommands } from "./slashCommands";

const names = (prefix: string) => filterSlashCommands(prefix, commandSuggestions([
  { name: "$compile", description: "" }, { name: "compact", description: "" }, { name: "$deploy", description: "" },
])).map((command) => command.name);

it("lists commands before skills for a slash and only skills for a dollar sign", () => {
  expect(names("/")).toEqual(["/compact", "$compile", "$deploy"]);
  expect(names("/comp")).toEqual(["/compact", "$compile"]);
  expect(names("$")).toEqual(["$compile", "$deploy"]);
  expect(names("$deploy ")).toEqual([]);
  expect(names("deploy")).toEqual([]);
});
