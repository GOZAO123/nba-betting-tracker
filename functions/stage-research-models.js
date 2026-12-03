"use strict";

const { copyFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const shared = [
  "research-candidate-ranking", "chronological-evaluation", "historical-evidence-adapter",
  "player-statistical-features", "player-projection", "market-probabilities",
  "market-count-distributions", "chronological-evaluation-metrics", "probability-evaluation",
  "probability-evaluation-metrics", "legacy-probability-comparators"
];

function stageResearchModels(destination = join(__dirname, "research-models")) {
  mkdirSync(destination, { recursive: true });
  const native = ["bigballs-backend-native", "bigballs-native-forecast", "bigballs-native-evidence",
    "bigballs-prospective-research", "bigballs-history"];
  const nativeDestination = join(destination, "tools");
  mkdirSync(nativeDestination, { recursive: true });
  for (const name of native) {
    const file = name + ".mjs";
    copyFileSync(join(__dirname, "..", "tools", file), join(nativeDestination, file));
  }
  for (const name of shared) {
    const file = name + ".mjs";
    copyFileSync(join(__dirname, "..", file), join(destination, file));
  }
}

if (require.main === module) stageResearchModels();
module.exports = { stageResearchModels };
