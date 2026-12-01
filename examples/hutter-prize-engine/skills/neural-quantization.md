---
name: neural-quantization
description: Train compact offline neural predictors on GPUs, evaluate held-out enwik9 cross-entropy, and quantize weights cleanly for CPU arithmetic coding.
---

# Offline Neural Predictors & Quantization

1. Offline GPUs (enrolled or cloud) may be used freely during R&D to train compact predictors, run QAT (2–4 bit / ternary / vector quantization), or distill teacher models — provided the final `comp9` and `decomp9` run strictly CPU-only and count every weight byte inside `S`.
2. Before writing C++ inference code, run a 5-minute GPU cross-entropy probe measuring **both** full-corpus MDL and held-out `enwik9_val100` bits-per-byte (`bpb`) so small-slice memorization never creates false Rung 1 optimism.
3. Store multi-hour GPU training checkpoints under `/mnt/zo/checkpoints/<job_id>` (calling `sync /mnt/zo`) so runs survive stops and resume cleanly across Zo's 24-hour cloud machine limit.
4. Quantize activations and weights deterministically so CPU decompression matches compression bit-for-bit across architectures.
