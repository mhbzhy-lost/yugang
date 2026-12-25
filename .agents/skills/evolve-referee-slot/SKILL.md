---
name: evolve-referee-slot
description: Safely add or update an L3 referee slot without modifying the locked L1 kernel.
---

# Evolve Referee Slot

1. Do not modify L1 kernel files (`referee/kernel/**` or `spec/kernel.lock`) unless a kernel-level contract change is strictly required and explicitly approved.
2. Add or update an L3 slot in `referee/slots/slot_<name>.mjs` exporting `manifest`, `probeEnvironment`, and `run`, with `selftestFile` pointing to its paired selftest.
3. Add a paired adversarial selftest at `referee/selftest/test_slot_<name>.test.mjs` covering both pass and fail/bypass cases.
4. Respect `slot_caps` in `spec/architecture.json` (`fast <= 6`, `gate <= 6`) and keep the `fast` lane `budgetMs` sum `<= 10000` (10s SLO).
5. Register the slot in `referee/slots/index.mjs` and run `./bin/verify-harness` to verify kernel purity, lock integrity, and all selftests.
