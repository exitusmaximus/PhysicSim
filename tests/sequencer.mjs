// Run with: node tests/sequencer.mjs
import assert from "node:assert";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../web/host.js", import.meta.url), "utf8");
const signal = Function("return " + source.match(/function signal\([\s\S]*?\n}/)[0])();
const row = (...on) => on.map(Boolean), near = (a, b) => assert(Math.abs(a - b) < 1e-9, a + " is not " + b);

near(signal(row(0, 1, 0, 0), 1.5, 1, false), 1);  // the middle of its step
near(signal(row(0, 1, 0, 0), 2.5, 1, false), 0);  // shut afterwards
near(signal(row(1, 0, 0, 1), 0, 1, false), 1);    // neighbors join, also across the end of the cycle
near(signal(row(0, 1, 0, 0), 5.5, 1, false), 1);  // every cycle is the same, also before the first
near(signal(row(0, 1, 0, 0), -2.5, 1, false), 1);
near(signal(row(1, 0, 0, 0), 0.75, 0.5, false), 0); // half as long is over by then
near(signal(row(1, 0, 0, 0), 1, 2, false), 1);      // twice as long peaks at the end of its step
near(signal(row(1), 7.3, 1, false), 1);             // never shut
near(signal(row(1), 0.25, 1, true), 1);             // a pure tone pushes, then pulls
near(signal(row(1), 0.75, 1, true), -1);

// A valve opens with a burst that peaks early, and carries VALVE of its peak on average.
const VALVE = +source.match(/const VALVE = (.*);/)[1];
const valve = Array.from({ length: 1000 }, (_, i) => signal(row(1, 0, 0, 0), (i + 0.5) / 1000, 1, false, true));
assert(Math.abs(Math.max(...valve) - 1) < 1e-3 && valve.indexOf(Math.max(...valve)) < 150);
assert(Math.abs(valve.reduce((a, x) => a + x) / 1000 - VALVE) < 1e-3);

// Half a liter through a 1000 mm² port in 10 ms is 50 m/s on average, and more at the peak.
const pulseSpeed = Function("VALVE", "return " + source.match(/const pulseSpeed = (.*);/)[1])(VALVE);
near(pulseSpeed(500, 20, 1000, 0.01), 50 / VALVE);
near(pulseSpeed(500, 20, 1000, 0.005), 100 / VALVE);        // twice the engine speed, twice the air speed
near(pulseSpeed(500, 313.15, 1000, 0.01), 100 / VALVE);     // twice as hot, twice the volume
