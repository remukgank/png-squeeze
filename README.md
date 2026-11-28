# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/remukgank/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/remukgank/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

png-squeeze is a lossless PNG recompressor for screenshots. It decodes
each 1280×720 RGBA screenshot and writes the same pixels back as the
smallest PNG it can build from a fixed, deterministic search: colour-type
reduction (a palette when the image holds at most 256 colours, grey or
grey+alpha for grey images, RGB for opaque images, a tRNS colour key in
place of an alpha channel when one fully transparent value allows it), a
per-form filter search (the five PNG filters plus minimum-signed-sum and
fewest-distinct-pairs per-row heuristics, each candidate weighed by a real
zlib run), and a final deflate at level 9 under several zlib strategies.
Node's standard library only — no dependencies, no clock reads, so two
runs over the same set write byte-identical output.

On the kit's practice set it scores 702,481 of 1,000,000 with the kit's
own scorer (the house fixed-paeth baseline scores 420,399), answering all
8 instances exactly in about 15 seconds of the 60-second budget.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Each `<id>/image.png` under the input directory is answered by an
`image.png` of the same pixels under the output directory. Outside the
grader's container the input and output directories default to `/input`
and `/output`.

---

<sub>Entered on [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
