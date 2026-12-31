# Wake and force measurements

Measured on 31 December 2026 with the ripple limit in place.

## Setup

- Part: a wing section 100 wide, 77 front to back (chord) and 13 thick, in STL units; the same wing at half and double width; and a cube.
- Box: 96 cells on the longest axis, refinement at 1024 blocks, padding 1.2 upstream, 3 downstream and 1 at the sides. Inlet speed 0.06 unless noted, Reynolds number 200000.
- Each case ran 6000 steps to settle, then was recorded for 30000 steps, every 24 steps.
- Forces come from the momentum and pressure passing through a closed box around the part.
- Frequency comes from the sideways speed in a plane behind the part (1.5 part heights, where the box allows), summed over the 40 most active points.

Drag is divided by frontal area, and lift by chord times width, both with `½ρU²`. "Travel per swing" is how far the wind moves during one swing, in chords.

## Results

| Case | Frontal area (cells²) | Drag | Lift | Lift ÷ drag | Wake swing (% of wind) | Steps per swing | Travel per swing | Second peak ÷ first | Up/down share |
|---|---|---|---|---|---|---|---|---|---|
| −15° | 175 | 0.78 | 0.61 | 2.13 | 0.1 | steady | – | – | – |
| −30° | 315 | 0.97 | 0.84 | 1.64 | 26.5 | 1334 | 3.7 | 0.72 | 66% |
| −45° | 537 | 1.29 | 1.09 | 1.24 | 35.4 | 996 | 2.4 | 0.64 | 81% |
| −60° | 548 | 1.61 | 0.84 | 0.65 | 38.4 | irregular | – | 0.80 | 61% |
| −90° | 566 | 2.10 | 0.03 | 0.02 | 29.9 | over 7500 | – | – | 74% |
| −45°, wind 0.04 | 537 | 1.33 | 1.10 | 1.22 | 35.3 | 1401 | 2.3 | 0.61 | 82% |
| −45°, wind 0.08 | 537 | 1.27 | 1.08 | 1.25 | 36.1 | 743 | 2.4 | 0.39 | 83% |
| −45°, half width | 311 | 1.20 | 0.97 | 1.17 | 34.5 | 582 | 1.3 | 0.11 | 51% |
| −45°, double width | 259 | 1.45 | 1.42 | 1.49 | 29.9 | 674 | 3.3 | 0.76 | 71% |
| Cube | 324 | 1.39 | 0.02 | 0.02 | 32.0 | irregular | – | 0.89 | 65% |

A second peak close to 1 means there is no single clear rhythm.

## What goes with what

- **Wind speed and frequency** are proportional (r = 0.999, three speeds). At −45°, frequency ≈ wind speed ÷ (2.4 × chord).
- **Wind speed and force:** lift and drag grow with speed squared, within about 5%.
- **Angle and drag** rise together (r = 1.00, five angles), even per frontal area.
- **Angle and lift:** lift peaks near −45° and then falls. Lift ÷ drag falls all the way.
- **Angle and wake:** steady at −15°, swinging at −30°, most regular at −45°, irregular at −60°.
- **Width and frequency:** the narrower the wing, the faster it swings for its chord.
- **Width and force:** a wider wing has more lift and drag per area.
- **Width and direction:** the half-width wing swings as much sideways as up and down; the others mostly up and down.

## Limits

- Each trend rests on three to five cases. Read them as trends, not exact values.
- The wakes act like much slower or thicker air than around a real wing.
- The double-width wing covers only 12 cells front to back, against 25 at normal width, so it is the least certain.
- The wing blocks about 10% of the box at −45°, which can raise frequencies and forces.
- The −90° recording holds fewer than four swings, too few for a frequency.
- The page has no measuring panel. The recording scripts were temporary and are not in this repository.
