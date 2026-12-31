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

// Half a liter through a 1000 mm² port in 10 ms is 50 m/s on average and π/2 times that at the peak.
const pulseSpeed = Function("return " + source.match(/const pulseSpeed = (.*);/)[1])();
near(pulseSpeed(500, 20, 1000, 0.01), 25 * Math.PI);
near(pulseSpeed(500, 20, 1000, 0.005), 50 * Math.PI);        // twice the engine speed, twice the air speed
near(pulseSpeed(500, 313.15, 1000, 0.01), 50 * Math.PI);     // twice as hot, twice the volume
