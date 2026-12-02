// Sunny Garden — make.fun best-gardening-game-20261201-2200 entry.
//
// The grader runs `node /bot/main.ts` (node22) with no network, as user
// 65534, cwd `/`, read-only repo at /bot and a writable /output.
// This program:
//   1. Copies the playable game (game.html, shipped in this repo) to the
//      output directory as index.html, so the judges can open and play it.
//   2. Plays a full deterministic 30-day season of the same game rules
//      with a seeded RNG and writes the action log (action-log.json) plus
//      a summary (summary.json) to the output directory.
// Two runs produce byte-identical outputs: no wall-clock time, no
// Math.random, no network, fixed iteration order everywhere.
//
// Output directory rule (hard-won lesson): the fallback is NEVER "." —
// the grader's final phase runs with cwd `/` (read-only) and no
// MAKEFUN_OUTPUT_DIR, so a "." fallback dies with EACCES. Fall back to
// os.tmpdir(), which is always writable.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const TOTAL_DAYS = 30;
const PLOTS = 24;
const START_COINS = 50;
const WIN_SCORE = 500;
const SEED = 20261201;

interface CropDef {
  name: string;
  cost: number;
  days: number;
  value: number;
  xp: number;
  bee: boolean;
}

const CROPS: Record<string, CropDef> = {
  carrot: { name: "Carrot", cost: 5, days: 2, value: 12, xp: 5, bee: false },
  tomato: { name: "Tomato", cost: 10, days: 3, value: 25, xp: 10, bee: false },
  sunflower: { name: "Sunflower", cost: 15, days: 3, value: 30, xp: 12, bee: true },
  pumpkin: { name: "Pumpkin", cost: 20, days: 5, value: 60, xp: 20, bee: false },
};

const SEASONS = [
  { name: "Spring", rate: 1.2, dry: 20 },
  { name: "Summer", rate: 1.0, dry: 30 },
  { name: "Autumn", rate: 0.8, dry: 20 },
  { name: "Winter", rate: 0.5, dry: 15 },
];

interface Plot {
  crop: string | null;
  progress: number;
  moisture: number;
  pest: number; // 0 = none, 1..2 = days infested (eaten at 3)
  weed: boolean;
}

interface ActionEntry {
  day: number;
  weather: string;
  season: string;
  action: string;
  plot: number;
  crop: string | null;
  coins: number;
  score: number;
}

// mulberry32 — small deterministic PRNG. Same seed => same stream, every run.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function (): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seasonOf(day: number) {
  return SEASONS[Math.min(3, Math.floor((day - 1) / 7))];
}

function rollWeather(rng: () => number): string {
  const r = rng();
  return r < 0.5 ? "sunny" : r < 0.8 ? "cloudy" : "rainy";
}

// Pick the best crop the gardener can afford: highest value per growing day.
function pickCrop(coins: number): string | null {
  const order = ["pumpkin", "sunflower", "tomato", "carrot"];
  for (const key of order) {
    if (coins >= CROPS[key].cost) return key;
  }
  return null;
}

function simulate(): { log: ActionEntry[]; summary: Record<string, unknown> } {
  const rng = mulberry32(SEED);
  const plots: Plot[] = Array.from({ length: PLOTS }, () => ({
    crop: null,
    progress: 0,
    moisture: 40,
    pest: 0,
    weed: false,
  }));
  let coins = START_COINS;
  let score = 0;
  let xp = 0;
  let harvests = 0;
  let earned = 0;
  let pestsRemoved = 0;
  let weedsRemoved = 0;
  let lost = 0;
  const byCrop: Record<string, number> = { carrot: 0, tomato: 0, sunflower: 0, pumpkin: 0 };
  const log: ActionEntry[] = [];
  let weather = "sunny";

  const record = (
    day: number,
    action: string,
    plot: number,
    crop: string | null,
  ): void => {
    log.push({ day, weather, season: seasonOf(day).name, action, plot, crop, coins, score });
  };

  for (let day = 1; day <= TOTAL_DAYS; day++) {
    const season = seasonOf(day);

    // 1. Remove pests and weeds first — a pest eats a ripe crop in 2 days.
    for (let i = 0; i < PLOTS; i++) {
      const p = plots[i];
      if (p.pest > 0) {
        p.pest = 0;
        pestsRemoved++;
        record(day, "remove_pest", i, p.crop);
      } else if (p.weed) {
        p.weed = false;
        weedsRemoved++;
        record(day, "remove_weed", i, null);
      }
    }

    // 2. Harvest everything ripe.
    for (let i = 0; i < PLOTS; i++) {
      const p = plots[i];
      if (p.crop && p.progress >= CROPS[p.crop].days) {
        const c = CROPS[p.crop];
        let value = c.value;
        if (c.bee) value += 5;
        coins += value;
        earned += value;
        score += value + 10;
        xp += c.xp;
        harvests++;
        byCrop[p.crop]++;
        record(day, "harvest", i, p.crop);
        plots[i] = { crop: null, progress: 0, moisture: 50, pest: 0, weed: false };
      }
    }

    // 3. Water dry plots.
    for (let i = 0; i < PLOTS; i++) {
      const p = plots[i];
      if (p.crop && p.moisture < 35) {
        p.moisture = 100;
        record(day, "water", i, p.crop);
      }
    }

    // 4. Plant the best affordable crop in every empty plot. Each plot has
    // a favourite crop (rotating by plot), so the garden grows a real mix
    // instead of a pumpkin monoculture; fall back to the best affordable.
    const favourites = ["pumpkin", "sunflower", "tomato", "carrot"];
    for (let i = 0; i < PLOTS; i++) {
      const p = plots[i];
      if (!p.crop && !p.weed) {
        const favourite = favourites[i % favourites.length];
        const key =
          coins >= CROPS[favourite].cost ? favourite : pickCrop(coins);
        if (key === null) break;
        coins -= CROPS[key].cost;
        p.crop = key;
        p.progress = 0;
        p.moisture = Math.max(p.moisture, 30);
        record(day, "plant", i, key);
      }
    }

    // 5. Night falls: weather dries or waters, crops grow, pests and weeds appear.
    for (let i = 0; i < PLOTS; i++) {
      const p = plots[i];
      if (p.crop) {
        const c = CROPS[p.crop];
        if (weather === "rainy") p.moisture = Math.min(100, p.moisture + 40);
        else p.moisture = Math.max(0, p.moisture - season.dry);
        if (p.moisture > 0) p.progress += season.rate;
        if (p.pest > 0) {
          p.pest++;
          if (p.pest >= 3) {
            lost++;
            record(day, "crop_eaten_by_pest", i, p.crop);
            plots[i] = { crop: null, progress: 0, moisture: 40, pest: 0, weed: false };
            continue;
          }
        }
        if (p.progress >= c.days && p.pest === 0 && rng() < 0.08) {
          p.pest = 1;
          record(day, "pest_appears", i, p.crop);
        }
      } else if (!p.weed && rng() < 0.1) {
        p.weed = true;
        record(day, "weed_appears", i, null);
      }
    }

    if (day < TOTAL_DAYS) weather = rollWeather(rng);
  }

  const level = Math.min(5, Math.floor(xp / 100) + 1);
  const summary: Record<string, unknown> = {
    game: "Sunny Garden",
    days: TOTAL_DAYS,
    seed: SEED,
    final_coins: coins,
    coins_earned: earned,
    score,
    level,
    xp,
    harvests,
    by_crop: byCrop,
    pests_removed: pestsRemoved,
    weeds_removed: weedsRemoved,
    crops_lost_to_pests: lost,
    win_score: WIN_SCORE,
    won: score >= WIN_SCORE,
    actions: log.length,
  };
  return { log, summary };
}

function resolveOutputDir(): string {
  const fromEnv = process.env.MAKEFUN_OUTPUT_DIR;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  // NEVER fall back to "." — the grader's final phase runs with cwd `/`
  // (read-only) and no env var. os.tmpdir() is always writable.
  return os.tmpdir();
}

function writeFile644(dir: string, name: string, content: string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, content, { encoding: "utf8", mode: 0o644 });
  fs.chmodSync(target, 0o644);
  return target;
}

function main(): void {
  const outDir = resolveOutputDir();
  fs.mkdirSync(outDir, { recursive: true });

  // The game itself, shipped in this repo next to main.ts.
  const repoDir = path.dirname(fileURLToPath(import.meta.url));
  const gameHtml = fs.readFileSync(path.join(repoDir, "game.html"), "utf8");
  const indexPath = writeFile644(outDir, "index.html", gameHtml);

  // Deterministic 30-day season, same rules as the browser game.
  const { log, summary } = simulate();
  const logPath = writeFile644(outDir, "action-log.json", JSON.stringify(log, null, 2) + "\n");
  const summaryPath = writeFile644(outDir, "summary.json", JSON.stringify(summary, null, 2) + "\n");

  console.log("Sunny Garden — 30-day season simulated");
  console.log("output dir: " + outDir);
  console.log("game: " + indexPath);
  console.log("action log: " + logPath + " (" + log.length + " actions)");
  console.log("summary: " + summaryPath);
  console.log(
    "score " + summary["score"] + " · coins " + summary["final_coins"] +
      " · harvests " + summary["harvests"] + " · level " + summary["level"] +
      " · won " + summary["won"],
  );
}

main();
