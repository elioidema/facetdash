# Contributing to FacetDash

Thank you for your interest in contributing to FacetDash! Before proposing a feature or opening a pull request, please read [MANIFESTO.md](MANIFESTO.md) — every contribution should pass the **Feature Litmus Test**:

1. Does it make faceted exploration or visual dashboard building faster and easier?
2. Does it preserve zero-build, single-JDK, copy-and-move portability?
3. Can it live in a small, testable module without pulling FacetDash toward a Non-Goal?

## Development Setup

- **JDK 21** (required to build and run Solr + `flow`)
- **Node.js 22+** (optional, only for running the zero-build ESM UI unit tests and Playwright E2E tests)

```bash
# Run Kotlin unit tests (offline)
./gradlew :flow:test

# Build the portable bundle under build/dist/facetdash/
./gradlew distBundle

# Run zero-build UI unit tests
node --experimental-detect-module --test ui/test/*.test.mjs
node --input-type=module --check < ui/js/app.js
```

## Running Live Solr Integration & Browser E2E Tests

```bash
HEAP=1g ./build/dist/facetdash/engine/bin/start.sh
./gradlew :flow:test :flow:jacocoTestReport
./build/dist/facetdash/engine/bin/stop.sh
```

## Pull Request Guidelines

- Keep changes focused, cohesive, and well-tested (add JUnit 5 tests in `flow/src/test/kotlin/` or Node `node:test` specs in `ui/test/`).
- Preserve zero-build ESM in `ui/` (no bundlers, transpilers, or runtime Node dependencies).
- Keep documentation (`README.md`, `site/`) in sync with any YAML or CLI changes.
- All contributions are licensed under the [Apache License 2.0](LICENSE).
