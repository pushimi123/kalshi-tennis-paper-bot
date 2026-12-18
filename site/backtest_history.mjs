// Historical pre-match odds backtest (flat 1 unit at bookmaker odds).
// Data (not committed):
//   .scratch/historical/mlt_atp.csv, mlt_wta.csv  (tennis-data.co.uk via mirror)
//   .scratch/historical/vb_2021.csv .. vb_2026.csv (Valuebetennis)
// Tests whether pre-match favorite and underdog rules beat closing odds over
// many years. In-play prices do not exist in these old files.
import fs from "node:fs";
import { parseDelimited } from "./underdog.js";

const DIR = ".scratch/historical";
const add = (map, key, rec) => {
  if (!map.has(key)) map.set(key, { n: 0, wins: 0, profit: 0, stake: 0, implied: 0 });
  const row = map.get(key);
  row.n += 1;
  row.wins += rec.won ? 1 : 0;
  row.profit += rec.profit;
  row.stake += 1;
  row.implied += rec.implied;
};
const out = (map, keys = null) => {
  const list = (keys || [...map.keys()]).filter((k) => map.has(k));
  const done = [];
  for (const key of list) {
    const r = map.get(key);
    if (!r.n) continue;
    done.push({
      rule: key,
      n: r.n,
      win_pct: +(100 * r.wins / r.n).toFixed(1),
      implied_pct: +(100 * r.implied / r.n).toFixed(1),
      roi_pct: +(100 * r.profit / r.stake).toFixed(1),
      profit_units: +r.profit.toFixed(1),
    });
  }
  return done;
};

// One match with odds on both sides. favOdds/dogOdds are decimal prices,
// favWon tells whether the favourite won.
function collect(stats, { year, tour, favOdds, dogOdds, favWon, surface }) {
  const favRaw = 1 / favOdds;
  const dogRaw = 1 / dogOdds;
  const favProb = favRaw / (favRaw + dogRaw);
  const dogProb = 1 - favProb;
  const favProfit = favWon ? favOdds - 1 : -1;
  const dogProfit = favWon ? -1 : dogOdds - 1;
  const rec = (map, key, profit, won, implied) => add(map, key, { profit, won, implied });
  const bucket = (p) => {
    if (p < 0.2) return "0-20%";
    if (p < 0.3) return "20-30%";
    if (p < 0.4) return "30-40%";
    if (p < 0.5) return "40-50%";
    if (p < 0.6) return "50-60%";
    if (p < 0.7) return "60-70%";
    if (p < 0.8) return "70-80%";
    if (p < 0.9) return "80-90%";
    return "90-100%";
  };
  const y = String(year);
  const group = tour;
  // All bets, both sides.
  rec(stats.allFav, "all favourites", favProfit, favWon, favProb);
  rec(stats.allDog, "all underdogs", dogProfit, !favWon, dogProb);
  // Rules tested by the bot.
  if (favProb >= 0.7 && favProb <= 0.9) {
    rec(stats.fav7090, "favourite 70-90%", favProfit, favWon, favProb);
    rec(stats.fav7090Year, y, favProfit, favWon, favProb);
    rec(stats.fav7090Tour, group, favProfit, favWon, favProb);
  }
  if (favProb >= 0.5) rec(stats.allFav, `favourite ${bucket(favProb)}`, favProfit, favWon, favProb);
  else rec(stats.allDog, `underdog ${bucket(favProb)}`, dogProfit, !favWon, dogProb);
  if (dogProb >= 0.2 && dogProb <= 0.45) {
    rec(stats.dog2045, "underdog 20-45%", dogProfit, !favWon, dogProb);
    rec(stats.dog2045Year, y, dogProfit, !favWon, dogProb);
    rec(stats.dog2045Tour, group, dogProfit, !favWon, dogProb);
  }
  rec(stats.dogByBand, `underdog ${bucket(dogProb)}`, dogProfit, !favWon, dogProb);
  if (favProb >= 0.5) rec(stats.favByBand, `favourite ${bucket(favProb)}`, favProfit, favWon, favProb);
}

const blank = () => ({
  allFav: new Map(), allDog: new Map(), fav7090: new Map(), dog2045: new Map(),
  favByBand: new Map(), dogByBand: new Map(), fav7090Year: new Map(), dog2045Year: new Map(),
  fav7090Tour: new Map(), dog2045Tour: new Map(),
});

function finish(s) {
  return {
    summary: {
      fav_70_90: out(s.fav7090),
      dog_20_45: out(s.dog2045),
      all_favourites_and_bands: out(s.allFav),
      all_underdogs: out(s.allDog),
      underdog_bands: out(s.dogByBand),
    },
    fav_70_90_by_year: out(s.fav7090Year, [...s.fav7090Year.keys()].sort()),
    dog_20_45_by_year: out(s.dog2045Year, [...s.dog2045Year.keys()].sort()),
    fav_70_90_by_tour: out(s.fav7090Tour, ["atp", "wta"]),
    dog_20_45_by_tour: out(s.dog2045Tour, ["atp", "wta"]),
  };
}

// ---- tennis-data.co.uk mirror (MLT): 2000-2019 ATP, 2007-2019 WTA ----
function runMlt(book) {
  const s = blank();
  const files = [["mlt_atp.csv", "atp"], ["mlt_wta.csv", "wta"]];
  for (const [file, tour] of files) {
    const path = `${DIR}/${file}`;
    if (!fs.existsSync(path)) continue;
    const rows = parseDelimited(fs.readFileSync(path, "utf8"), ",");
    for (const r of rows) {
      if (String(r.comment || "").toLowerCase() !== "completed") continue;
      const year = String(r.date || "").slice(0, 4);
      if (!year) continue;
      const w = Number(book === "ps" ? r.psw : r.b365w);
      const l = Number(book === "ps" ? r.psl : r.b365l);
      if (!(w > 1 && l > 1) || w === l) continue;
      const favWon = w < l;
      const favOdds = favWon ? w : l;
      const dogOdds = favWon ? l : w;
      collect(s, {
        year,
        tour,
        favOdds,
        dogOdds,
        favWon,
        surface: String(r.surface || "").toLowerCase(),
      });
    }
  }
  return finish(s);
}

// ---- Valuebetennis: 2022-2026 closing Pinnacle odds ----
function runValuebet(kind) {
  const s = blank();
  for (const y of [2021, 2022, 2023, 2024, 2025, 2026]) {
    const path = `${DIR}/vb_${y}.csv`;
    if (!fs.existsSync(path)) continue;
    const rows = parseDelimited(fs.readFileSync(path, "utf8"), ";");
    for (const r of rows) {
      const o1 = Number(kind === "open" ? r.cote1_ouverture : r.cote1_cloture);
      const o2 = Number(kind === "open" ? r.cote2_ouverture : r.cote2_cloture);
      if (!(o1 > 1 && o2 > 1) || o1 === o2) continue;
      const id1 = String(r.joueur1_id || "").trim();
      const id2 = String(r.joueur2_id || "").trim();
      const wid = String(r.vainqueur_id || "").trim();
      if (!wid || !id1 || !id2) continue;
      let p1Won;
      if (wid === id1) p1Won = true;
      else if (wid === id2) p1Won = false;
      else continue;
      const favIsP1 = o1 < o2;
      const favWon = favIsP1 ? p1Won : !p1Won;
      const favOdds = favIsP1 ? o1 : o2;
      const dogOdds = favIsP1 ? o2 : o1;
      collect(s, {
        year: y,
        tour: String(r.genre || "").toLowerCase(),
        favOdds,
        dogOdds,
        favWon,
        surface: String(r.surface || "").toLowerCase(),
      });
    }
  }
  return finish(s);
}

const result = {
  source_b365_2002_2019: runMlt("b365"),
  source_pinnacle_mlt_2004_2019: runMlt("ps"),
  source_valuebet_closing_2022_2026: runValuebet("close"),
  source_valuebet_opening_2021_2026: runValuebet("open"),
};
if (process.argv[2] === "--json") console.log(JSON.stringify(result, null, 2));
else {
  for (const [name, data] of Object.entries(result)) {
    console.log(`\n===== ${name} =====`);
    console.log("-- favourite 70-90% --");
    console.table(data.summary.fav_70_90);
    console.log("-- underdog 20-45% --");
    console.table(data.summary.dog_20_45);
    console.log("-- underdog bands --");
    console.table(data.summary.underdog_bands);
    console.log("-- favourite bands --");
    console.table(data.summary.all_favourites_and_bands);
    console.log("-- fav 70-90 by year --");
    console.table(data.fav_70_90_by_year);
    console.log("-- dog 20-45 by year --");
    console.table(data.dog_20_45_by_year);
    console.log("-- by tour --");
    console.table(data.fav_70_90_by_tour.map((x) => ({ ...x, rule: `fav70-90 ${x.rule}` })));
    console.table(data.dog_20_45_by_tour.map((x) => ({ ...x, rule: `dog20-45 ${x.rule}` })));
  }
}
