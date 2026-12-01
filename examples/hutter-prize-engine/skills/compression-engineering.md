---
name: compression-engineering
description: Engineer lossless compressors, preprocessors, context mixers, and job manifests for enwik9 while respecting Hutter Prize total-size accounting.
---

# Compression Engineering

1. Always evaluate net **total Hutter Prize size `S`**, not raw archive bytes:
   - Self-extracting: `size(comp9) + size(archive9.exe) + cli_flags_bytes`
   - Separate binaries: `size(comp9a) + 2 * size(decomp9) + size(archive9.bhm) + cli_flags_bytes` (or `1x decomp9` if `comp9a == decomp9`).
   - Packing neural weights or tables *inside* `archive9.bhm` counts **1x** instead of **2x** inside both binaries.
2. Keep design turns fast (5–20 minutes): implement your change, compile cleanly, prove bit-exact round-trip on a tiny smoke slice, write a runnable job manifest for `async-compute-runner`, and exit cleanly.
3. Never hard-code paths to personal home files; use the job workdir and `/opt/hutter-shared/` for promoted packages.
4. If you write a reusable profiler, SIMD microbenchmark, or helper library that other branches would benefit from, nominate it in your structured JSON reply (`proposed_packages`).
