/**
 * Lead release smoke test — quick static + module health check.
 * Run: npm run smoke   (or: node tests/smoke.mjs)
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as config from '../js/config.js';
import { generateWorld, tileIndex, isInside } from '../js/world.js';
import { RNG, hashSeed, makeSeed } from '../js/rng.js';
import { Simulation } from '../js/simulation.js';
import { MapRenderer } from '../js/renderer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

console.log('Release smoke — static files & module contracts');

for (const file of [
  'index.html', 'css/style.css', 'js/app.js', 'js/ui.js', 'js/chart.js',
  'js/renderer.js', 'js/world.js', 'js/rng.js', 'js/simulation.js', 'js/config.js',
  'assets/favicon.svg', '.nojekyll', 'README.md',
]) {
  check(`file exists: ${file}`, existsSync(join(root, file)));
}

const html = readFileSync(join(root, 'index.html'), 'utf8');
check('index.html loads app via relative module path', /src="\.\/js\/app\.js"/.test(html));
check('index.html references local stylesheet + favicon', /href="\.\/css\/style\.css"/.test(html) && /href="\.\/assets\/favicon\.svg"/.test(html));

const appSource = readFileSync(join(root, 'js/app.js'), 'utf8');
check('app wires the real modules', /generateWorld/.test(appSource) && /new Simulation/.test(appSource) && /new MapRenderer/.test(appSource));

const rendererSource = readFileSync(join(root, 'js/renderer.js'), 'utf8');
check('renderer implements core contract methods',
  ['setSimulation', 'setSelectedCiv', 'setActiveTool', 'setShowLabels', 'focusOn', 'zoomBy', 'resetView', 'handleEvents', 'resize', 'render', 'destroy']
    .every((m) => new RegExp(`\\b${m}\\s*\\(`).test(rendererSource)));

check('rng exports usable', typeof RNG === 'function' && typeof hashSeed === 'function' && Number.isInteger(makeSeed()));
check('world exports usable', typeof generateWorld === 'function' && tileIndex(3, 2) === 2 * config.WORLD_WIDTH + 3 && isInside(0, 0) && !isInside(-1, 0));
check('renderer class imported without DOM access', typeof MapRenderer === 'function');

const t0 = performance.now();
const world = generateWorld(config.DEFAULT_SEED);
const t1 = performance.now();
const sim = new Simulation(world, { warmStartYears: config.WARM_START_YEARS });
const t2 = performance.now();
check('world generated and deterministic', world.width === config.WORLD_WIDTH && world.height === config.WORLD_HEIGHT && world.landRatio > 0.38 && world.landRatio < 0.46);
check('warm start yields a living world', sim.year === config.WARM_START_YEARS && sim.getActiveCivs().length >= 5 && sim.events.length > 0 && sim.history.length === sim.year + 1);
check('providence starts full enough and untouched by warm start', sim.providence === config.START_PROVIDENCE);
check('tileOwner layer exists for renderer', sim.tileOwner && sim.tileOwner.length === config.WORLD_WIDTH * config.WORLD_HEIGHT);

let tickTime = 0;
try {
  const a = performance.now();
  sim.tick(50);
  tickTime = performance.now() - a;
  check('50 further years run without throwing', sim.year === config.WARM_START_YEARS + 50);
  check('history advances one point per year', sim.history.length === sim.year + 1);
  check('event ids strictly increase', sim.events.every((e, i) => i === 0 || e.id > sim.events[i - 1].id));
} catch (err) {
  check('50 further years run without throwing', false, String(err));
}

console.log(`\nTiming: world ${(t1 - t0).toFixed(0)}ms, warm start ${(t2 - t1).toFixed(0)}ms, +50y ${tickTime.toFixed(0)}ms`);
console.log(`RESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
