// Prints the directories outside the fixture from which a Codex transcript read
// a file under .agents/skills/, one per line, or "none". A command that failed
// (a guessed path that does not exist, for example) read nothing and is skipped.
//   node outside-skills.mjs <events.jsonl> <fixture directory>
import { readFileSync } from "node:fs";

const [file, fixture] = process.argv.slice(2);
const inside = [fixture, `/private${fixture}`];
const outside = new Set();
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const item = JSON.parse(line).item ?? {};
  if (item.type === "command_execution" && item.exit_code !== 0) continue;
  for (const text of [item.command, item.aggregated_output]) {
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(/(\/[^\s"'`:]*?)\/\.agents\/skills\//g)) {
      const root = match[1];
      if (!inside.some((dir) => root === dir || root.endsWith(dir))) outside.add(root);
    }
  }
}
console.log(outside.size ? [...outside].sort().join("\n") : "none");
