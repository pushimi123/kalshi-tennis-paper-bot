// Pre-match underdog backtest. Run:
//   node site/backtest_underdogs.mjs [path-to-valuebetennis-season.csv]
// Default file: .scratch/analysis/valuebetennis-matchs-2026.csv (not committed).
// Prints ROI and hit rate for each underdog filter at closing odds.
import fs from "node:fs";
import { backtestUnderdogs, parseDelimited } from "./underdog.js";

const file = process.argv[2] || ".scratch/analysis/valuebetennis-matchs-2026.csv";
if (!fs.existsSync(file)) {
  console.error(`Missing odds file: ${file}`);
  process.exit(1);
}
const text = fs.readFileSync(file, "utf8");
const results = backtestUnderdogs(text);
console.log(`Underdog backtest on ${file}`);
console.log(`rows in file: ${parseDelimited(text, ";").length}`);
console.log("rule | n | win% | avg mkt% | profit units | ROI%");
for (const row of results) {
  console.log(
    `${row.rule} | ${row.n} | ${row.win_pct} | ${row.avg_prob_pct} | ${row.profit_units} | ${row.roi_pct}`
  );
}
