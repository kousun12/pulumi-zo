---
name: cpu-simd-kernels
description: Profile and optimize single-core and SIMD (AVX2/AVX-512/NEON) CPU inference and context-mixing kernels to expand model headroom inside the ~50h budget.
---

# CPU & SIMD Kernel Optimization

1. On the Hutter Prize, **CPU speed buys compression**: every 2x speedup inside the `70,000 / T` Geekbench-5 hours cap funds a 2x larger neural predictor or deeper context mixer.
2. Before integrating a kernel into the full compressor, run an isolated 30-second microbenchmark (`micro_probes`) measuring exact tokens/sec, L1/L2 cache misses, and projected `enwik9` hours.
3. Leverage Clang PGO + LTO (`-O3 -march=native` where portable, or explicit x86-64 AVX2/AVX-512 dispatch), 4-bit/2-bit dequantization fused with matmul, and memory-mapped / `MADV_DONTNEED` buffers to stay safely below 10 GB RAM.
4. Report exact runtime delta alongside size delta so pure speedups (`delta_S == 0`) promote cleanly onto the Pareto frontier for Synthesis slots.
