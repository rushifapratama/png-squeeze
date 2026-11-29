# png-squeeze

[![Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/rushifapratama/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/rushifapratama/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeezes 1280x720 screenshots into the smallest lossless PNG with an optimal-parse DEFLATE encoder.

## How it works

`main.ts` (Node 22, no dependencies) reads each screenshot from `/input/<id>/image.png` and writes the smallest lossless PNG it can to `/output/<id>/image.png`:

- Decodes the stored RGBA PNG, then analyses it: opaque or with alpha, grey or colour, at most 256 colours, or a single transparent value.
- Reduces the colour type where it helps (palette, grey, grey+alpha, RGB, RGBA, with a tRNS key when one transparent value fits).
- Tries fixed and adaptive row filters (unfiltered, Paeth, min-sum, per-row-pair, and per-row brute-force search for palette images), screening each at zlib level 6.
- Writes the winner with a zopfli-style optimal-parse DEFLATE (greedy cost model, one shortest-path pass with a last-occurrence match finder, dynamic Huffman, 256 KiB blocks), falling back to zlib level 9 whenever it is smaller.
- A 45 s wall-clock budget degrades gracefully to zlib level 9 if the machine is far slower than expected, so the run always finishes inside the grader's 60 s limit.

Practice set: **704,626 / 1,000,000** (house baseline fixed-paeth 1.0.0: 420,399), all 8 instances exact, deterministic, ~19–21 s on 1 CPU (limit 60 s).

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

An entry for [make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127), $100 in USDC. Referral code: 3cnb50c1.
