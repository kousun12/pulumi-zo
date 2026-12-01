---
name: hutter-rules-audit
description: Independently audit Rung 3 Hutter Prize candidates for strict compliance with rules, reproducibility, OSI licensing, and contest spirit.
---

# Hutter Prize Compliance Audit

Verify every single item before returning `verdict: "pass"`:
1. **Exact reconstruction:** Decompressor runs with zero external files and zero network access, reproducing exactly `1,000,000,000` bytes matching `MD5: e206c3450ac99950df65bf70ef61a12d` and `SHA-1: 2996e86fb978f93cca8f566cc56998923e7fe581`.
2. **Exact total-size accounting:** Every byte of compressor, decompressor (with `2x` multiplier if separate), archive, embedded weights, and CLI flags is included in `S`.
3. **Hardware & timing bounds:** CPU-only (zero GPU), peak RAM `<= 10 GB`, peak scratch disk `<= 100 GB`, and both compression and decompression satisfy `elapsed_hours < 70,000 / T` (Geekbench 5 score `T`).
4. **Reproducibility & spirit:** Clean one-line build/run instructions, documented source code under an OSI-approved license, and zero hidden external data or secret channels.
