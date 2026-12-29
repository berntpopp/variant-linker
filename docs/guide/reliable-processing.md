# Reliable processing and local development

Use Node.js `>=22.14.0`. For a checkout, install the committed dependencies with
`npm ci` and `npm --prefix docs ci`. Run `npm run verify` before opening a pull
request. It checks strict lint, formatting, checked JavaScript types, the 649-line
limit, offline tests with at least 81% coverage on all four metrics, the browser
bundle and package contents, documentation, and root and documentation dependency advisories.
GitHub CI runs the same command on Node 22 and 24 and reuses its verified artifacts
for release and documentation deployment.

Use `npm run verify:static` during editing, `npm run test:focus -- test/file.test.js`
for a single offline suite, or `npm run typecheck:watch` for continuous feedback.
ESLint and Prettier use content-based caches; TypeScript records incremental state.
Caches live under `node_modules/.cache` and are disposable; `npm ci` clears them.
Static gates run concurrently. Full verification then runs independent test,
browser/package, documentation and advisory branches concurrently, reporting
individual and total wall times. A failed static gate prevents downstream work.

## Streaming and failure accounting

Standard input accepts one variant per line. CSV/TSV streams use a fixed column
layout across chunks, including empty or differently annotated chunks. JSON and
SCHEMA streams are newline-delimited JSON: one compact document per chunk. For
complete non-streaming CLI runs, `--compact-json` (`-cj`) emits single-line
JSON/SCHEMA without indentation.
SCHEMA adds a versioned JSON-LD Dataset envelope and validates the annotation payload.
An unsuccessful input makes the CLI exit with a nonzero status even if other inputs
produced usable output. Diagnostic messages go to stderr.

For bounded VCF processing (plain `.vcf` or transparently decompressed `.vcf.gz` / BGZF
input with BGZF EOF truncation verification), use:

```sh
variant-linker --vcf-input input.vcf.gz --stream --chunk-size 200 --output VCF --save annotated.vcf

# Opt-in higher-throughput recipe (2 concurrent 200-variant VEP POST batches) + bgzip output
variant-linker --vcf-input input.vcf.gz --stream --chunk-size 400 --api-concurrency 2 --output VCF | bgzip > annotated.vcf.gz
```

The iterator retains at most one chunk plus the current original record. A
multiallelic record stays together, so a single record with many ALT alleles can
exceed the chunk size. Duplicate records also count against the chunk budget.
Writes finish before the next chunk is acquired. Original IDs, QUAL, FILTER,
INFO, FORMAT, sample values and phase are preserved while annotations are added.
Explicit filters retain whole selected original records, including their ALT list.

Inheritance requires full-file analysis: omit `--stream` when using a pedigree or
sample map. Compound heterozygous inference needs variants across the dataset;
bounded VCF mode never silently substitutes a per-chunk inheritance calculation.

Liftover validates the full reference span, orientation and target reference allele.
Unsupported or ambiguous mappings are reported as failures. JSON metadata records
source/target assemblies and original/lifted identities. Annotated VCF retains the
original input coordinates and headers; annotations may describe the target
assembly. Use JSON when consuming detailed liftover provenance.

## Upgrading from 3.x

Version 4 requires Node.js 22.14 or newer, and custom scoring formulas must use the
[restricted expression language](#scoring-and-tabular-text).

Inputs that could not be annotated are now reported, not dropped. Version 3.x returned
no `annotationData` entry when VEP did not answer for an input; version 4 returns an
entry that keeps the input identity (`originalInput`, `variantKey`), has an empty
`transcript_consequences` and sets `error` (for example
`"No annotation returned for this input"`). Code that treated the presence of an entry
as success must check `annotation.error` first:

```javascript
const annotated = result.annotationData.filter((annotation) => !annotation.error);
```

Check whether `error` is set. Do not match on the message text, which may change.

## Scoring and tabular text

Scoring formulas and conditions use a **restricted expression interpreter**, with
parsed expressions cached without sharing values between variants. Arithmetic,
comparisons, ternaries, object lookup, supported Math operations and bounded array
callbacks are allowed. Formula programs may declare constants and return a value.
Arbitrary JavaScript, host globals, assignments, loops, prototype traversal,
getters and input-supplied callable values are rejected. Existing custom models
that used unrestricted JavaScript must migrate to the documented expression subset.
Transcript-free annotations use declared defaults; MANE Select and Plus Clinical
metadata are recognized. Review models against known cases before relying on scores.

TSV cells encode literal backslashes, tabs, carriage returns and newlines as `\\`,
`\t`, `\r`, and `\n`, respectively. CSV uses quoted cells for delimiters, quotes and
line breaks. Use `--spreadsheet-safe` to prefix formula-like text cells with an
apostrophe before importing into a spreadsheet; signed numeric values remain numeric.

## Tests, benchmarks and cache operations

`npm test` is offline, including spawned CLI processes. Tests exercise real parsers
and temporary files and replace only external API responses. `npm run test:live`
is a separate opt-in check against Ensembl. Never use real patient data in fixtures.

`npm run benchmark` uses deterministic synthetic responses by default. `--live`
opts into public API timing. Reports distinguish CLI startup from measured process
wall time and label throughput as end-to-end; they do not subtract guessed overhead
or inject deliberate sleeps into measurements.

Request options support assembly/base URL, timeout/deadline, cancellation and response
size limits. They are passed per request rather than changing process-wide state.
Persistent caching uses owned files, atomic replacement, size accounting and an
exclusive writer lock. If a process is killed while holding its disk lock, reads
remain available but writes fail after a bounded wait and increment `writeErrors`.
Remove a stale lock only after confirming no process is using that cache directory.

See [AGENTS.md](https://github.com/berntpopp/variant-linker/blob/main/AGENTS.md) for
the concise contribution contract and [SECURITY.md](https://github.com/berntpopp/variant-linker/blob/main/SECURITY.md)
for vulnerability reporting.
