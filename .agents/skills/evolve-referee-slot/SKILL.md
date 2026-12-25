---
name: evolve-referee-slot
description: Safely add or update an L3 referee slot without modifying the locked L1 kernel.
---

# Evolve Referee Slot

1. Never edit `referee/kernel/**` or `spec/kernel.lock` for business tasks.
2. Add or modify a slot in `referee/slots/slot_*.mjs` exporting `manifest`, `probeEnvironment`, and `run`.
3. Keep fast lane slot `budgetMs` sum `<= 10000` and `slot_caps.fast <= 6`.
4. Register the slot in `referee/slots/index.mjs` and run `./bin/verify-harness`.
