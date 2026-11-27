# png-squeeze-01-1127e

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for 1280x720 RGBA screenshots, written for make.fun's
"Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100).

`main.ts` (Node 22, standard library only) reads `/input/<id>/image.png` for
each of the set's 8 instances and writes `/output/<id>/image.png`: the same
image, pixel-exact in every channel including fully transparent pixels'
colours, in as few bytes as it can.

## How it works

1. **Decode** the stored input PNG to RGBA (own decoder: chunk parsing,
   zlib inflate, all five un-filters, every colour type).
2. **Pick the smallest lossless form**: a palette (at most 256 colours,
   ordered by count or by luminance) with tRNS when the image has
   transparency; grey or grey+alpha when every pixel is grey; RGB or RGBA
   otherwise — plus a tRNS key when the image has a single fully-transparent
   value. The form and its per-row filters are screened by zlib level 9.
3. **Pick per-row PNG filters** (fixed None/Sub/Up/Paeth, minimum-sum, or
   fewest-distinct-pairs heuristics), screened the same way.
4. **Encode** the winner's filtered data with a purpose-built optimal-parsing
   DEFLATE: hash-chain LZ77 (chains stay warm across block boundaries, like
   zlib's window) + shortest-path parse under smoothed Huffman costs +
   dynamic-Huffman blocks, iterated once. A fixed-Huffman block is emitted
   when its analytic bit cost beats the dynamic one. Whenever the custom
   stream is not smaller than zlib level 9's, zlib's stream is kept.
5. **Write** a minimal PNG (IHDR, PLTE, tRNS, IDAT, IEND only), bit depth 8,
   non-interlaced.

Palette images keep their zlib level 9 stream: at one byte a pixel with long
runs, zlib already parses them near-optimally and the block split costs more
than the optimal parse gains.

Deterministic: no clock, no randomness, no environment reads — two runs
write the same bytes. A full set of 8 runs in about 30 seconds on one CPU,
inside the 60-second wall budget.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set score

On the kit's practice set the entry scores **708,977 / 1,000,000** (all 8
instances pixel-exact), against the house baseline's 420,399 on the same set.

## License

MIT — see `LICENSE`.
