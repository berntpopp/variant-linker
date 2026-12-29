# CLI reference

Run `npx variant-linker --help`, or `npm install --global variant-linker`.
Node.js `>=22.14.0` is required. For integration, see the [API](api-usage.md) and
[browser/package guide](../guide/browser-and-package.md).

## Inputs and basic usage

Supply one of `--variant`, `--variants`, `--variants-file` or `--vcf-input`.
Without these, redirected stdin is read as one variant per line.

```bash
variant-linker --variant "rs6025" --output JSON
variant-linker --variant "ENST00000366667:c.803C>T" --output CSV
variant-linker --variant "1-65568-A-C" --output TSV
variant-linker --variant "7:117559600-117559609:DEL" --output VCF
variant-linker --variants "rs6025,rs1799963" --output JSON
variant-linker --variants-file variants.txt --output TSV
variant-linker --vcf-input family.vcf.gz --output VCF --output-file annotated.vcf
cat variants.txt | variant-linker --output TSV --chunk-size 200
```

Supported inputs include rsIDs, HGVS, VCF-style coordinates, and CNVs expressed
as `chrom:start-end:DEL`, `DUP` or `CNV`. Use `--vcf-input` for a complete VCF
with headers and sample genotypes. Gzipped and BGZF-compressed `.vcf.gz`, `.bed.gz`,
gene-list, PED, and variant text inputs are decompressed transparently. Variant text
files contain one input per line.
A multi-allelic rsID such as `rs6025` returns every allele, also with `--variant`.

## All options

| Option                    | Alias  | Purpose                                                                                  |
| ------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `--variant`               | `-v`   | Single input.                                                                            |
| `--variants`              | `-vs`  | Comma-separated inputs.                                                                  |
| `--variants-file`         | `-vf`  | Variant text file.                                                                       |
| `--vcf-input`             | `-vi`  | VCF file path.                                                                           |
| `--output`                | `-o`   | `JSON` (default), `CSV`, `TSV`, `SCHEMA`, `VCF`.                                         |
| `--output-file`           | `-of`  | Output path.                                                                             |
| `--save`                  | `-s`   | Filename to save results (alternative to --output-file).                                 |
| `--assembly`              |        | `hg38` (default), `hg19`, `hg19tohg38`.                                                  |
| `--vep_params`            | `-vp`  | Comma-separated VEP `key=value` options.                                                 |
| `--recoder_params`        | `-rp`  | Comma-separated Recoder `key=value` options.                                             |
| `--filter`                | `-f`   | JSON-encoded result filter.                                                              |
| `--pick-output`           | `-po`  | Retain only the VEP-picked consequence (`flag_pick=1`).                                  |
| `--scoring_config_path`   | `-scp` | Scoring configuration directory.                                                         |
| `--ped`                   | `-p`   | PED pedigree file (plain or gzipped).                                                    |
| `--calculate-inheritance` | `-ci`  | Infer inheritance using genotype and pedigree/trio context.                              |
| `--sample-map`            | `-sm`  | Three sample IDs in index,mother,father order.                                           |
| `--bed-file`              | `-bf`  | BED path (`.bed` or `.bed.gz`); repeat for multiple files.                               |
| `--gene-list`             | `-gl`  | Gene-list path; repeat for multiple files.                                               |
| `--json-genes`            | `-jg`  | JSON gene path; repeat for multiple files.                                               |
| `--json-gene-mapping`     |        | JSON object with `identifier` and optional `dataFields`.                                 |
| `--stream`                |        | Process a VCF in bounded record chunks.                                                  |
| `--failed-out`            |        | Write failed inputs to a `0600` replayable dead-letter file (stdin and `--stream` only). |
| `--chunk-size`            | `-cs`  | Logical streaming chunk size (default `200`).                                            |
| `--spreadsheet-safe`      |        | Protect CSV/TSV text cells for spreadsheet import.                                       |
| `--compact-json`          | `-cj`  | Emit compact single-line JSON/SCHEMA output without indentation.                         |
| `--clinical-columns`      |        | Include allele-matched clinical columns (`Exon`, `ClinVar`, `gnomADe_AF`, `gnomADg_AF`). |
| `--cache`                 | `-C`   | Enable request caching.                                                                  |
| `--cache-dir`             |        | Directory for persistent disk cache (implies `--cache`).                                 |
| `--api-base-url`          |        | Explicit Ensembl-compatible endpoint.                                                    |
| `--api-timeout`           |        | Per-attempt timeout in milliseconds (default 60,000).                                    |
| `--api-concurrency`       |        | Simultaneous POST batches: `1` (default) or `2`.                                         |
| `--proxy`                 |        | HTTP proxy URL.                                                                          |
| `--proxy-auth`            |        | `username:password`; requires `--proxy`.                                                 |
| `--config`                | `-c`   | JSON config; explicit CLI options take precedence.                                       |
| `--debug`                 | `-d`   | Repeat for diagnostic levels 1–3.                                                        |
| `--log_file`              | `-lf`  | Diagnostic log path.                                                                     |
| `--semver`                | `-sv`  | Display semantic-version details and exit.                                               |
| `--version`               | `-V`   | Display version.                                                                         |
| `--help`                  | `-h`   | Display generated help.                                                                  |

Inputs are sent to the selected annotation service. Debug logs can contain variant
and annotation data; review logs before sharing them.

## Output and streaming

| Mode                  | Contract                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Complete JSON         | One object with annotations and metadata.                                                                          |
| Complete SCHEMA       | One validated JSON-LD Dataset.                                                                                     |
| Streaming JSON/SCHEMA | NDJSON: one compact document per completed chunk.                                                                  |
| CSV/TSV               | Fixed column order; one header for streamed output.                                                                |
| VCF                   | Preserved source records, headers and samples plus annotations. Direct coordinate/CNV inputs can also produce VCF. |

CSV quotes delimiters and quotes. TSV escapes tabs, newlines and backslashes.
`--spreadsheet-safe` protects potentially executable text cells; signed numbers
remain numeric. `--compact-json` (`-cj`) removes indentation from complete `JSON`
and `SCHEMA` output (in the JavaScript library, `compactJson` applies to CLI and
`filterAndFormatResults`, while `analyzeVariant` returns JavaScript objects for
`JSON`). For line-delimited JSON records from a complete JSON run, pipe through
`jq -c '.annotationData[]'`. For BGZF-compressed VCF output compatible with
`tabix`, pipe VCF output to `| bgzip > annotated.vcf.gz`. Diagnostics go to stderr.
**Any failed input or chunk gives a nonzero exit status**, even when partial output
has been written. Check pipeline exit status before considering output complete.

```bash
# Bounded VCF streaming (plain or .vcf.gz / BGZF input)
variant-linker --vcf-input large.vcf.gz --stream --chunk-size 200 --output VCF > annotated.vcf

# Opt-in higher-throughput streaming recipe (2 concurrent 200-variant VEP POST batches)
variant-linker --vcf-input large.vcf.gz --stream --chunk-size 400 --api-concurrency 2 --output VCF | bgzip > annotated.vcf.gz

variant-linker --vcf-input large.vcf --stream --output JSON > annotations.ndjson
```

Streaming retains whole multiallelic records and respects output backpressure.
One record can exceed the logical chunk size; duplicate records count toward it.
Inheritance is rejected with `--stream` because it needs full-file context.
Stdin chunks are also unsuitable for cohort-wide compound-heterozygous inference.

Use `--failed-out <file>` in stdin or `--stream` mode to export failed inputs to a
`0600` dead-letter file in native replayable format (1-per-line original inputs with
`# error:` comments for stdin, or original VCF header + complete original VCF lines
deduplicated by source record for `--stream`). Replay stdin dead letters directly with
`--variants-file <file>` or VCF dead letters with `--vcf-input <file> --stream`.
Partially failed multiallelic VCF records may appear in both the main output (for
annotated alleles) and `--failed-out` (for replay of the complete record). `--failed-out`
is rejected in full-file mode and cannot alias `--vcf-input`, `--variants-file`, `--save`,
or `--output-file`.

Pass `--clinical-columns` to append opt-in allele-matched `Exon`, `ClinVar`, `gnomADe_AF`,
and `gnomADg_AF` columns to CSV/TSV output. Pass `--cache-dir <dir>` to enable a
run-scoped persistent disk cache (implies `--cache`).

## Enrichment and filtering

```bash
variant-linker --vcf-input family.vcf --ped family.ped --calculate-inheritance --output JSON
variant-linker --vcf-input trio.vcf --calculate-inheritance --sample-map "child,mother,father" --output VCF
variant-linker --variants-file variants.txt --scoring_config_path scoring/nephro_variant_score --output CSV
variant-linker --vcf-input sample.vcf.gz --bed-file regions.bed.gz --gene-list panel.txt --output JSON
variant-linker --vcf-input sample.vcf --bed-file regions.bed --filter '{"user_feature_overlap.*.type":{"eq":"region"}}' --output JSON
variant-linker --variant rs6025 --json-genes genes.json --json-gene-mapping '{"identifier":"gene_symbol","dataFields":["panel_name"]}' --output JSON
variant-linker --variant rs6025 --vep_params "hgvs=1" --pick-output --output TSV
```

`--pick-output` automatically sends `flag_pick=1` to VEP so all transcript consequences
remain available during upstream enrichment and scoring before filtering the formatted
output to the picked consequence.

Scoring directories contain `variable_assignment_config.json` and
`formula_config.json`. Formulas use a restricted expression language; arbitrary
JavaScript is rejected. See [scoring](../guides/scoring-engine.md),
[inheritance](../guides/inheritance-analysis.md), and
[custom annotations](../guides/custom-annotations.md) for formats.

`--filter` takes the JSON filter syntax described in [filtering](../guide/browser-and-package.md#results-filtering-and-downloads).
To retain only variants overlapping a BED region without dropping compound-heterozygous
partners before inheritance analysis, combine `--bed-file` with
`--filter '{"user_feature_overlap.*.type":{"eq":"region"}}'`.
VCF filtering retains the complete original record and ALT list when any of its
annotations survives. Transcript selection does not invent missing transcripts.

## Assembly and request configuration

```bash
variant-linker --assembly hg19 --variant "22-16050075-A-G" --output JSON
variant-linker --assembly hg19tohg38 --variant "chr17-7578406-C-A" --output JSON
variant-linker --variants-file variants.txt --api-timeout 60000 --api-concurrency 2 --cache
variant-linker --variant rs6025 --proxy http://proxy.example.org:8080
```

Liftover validates reference span, orientation and target reference. Ambiguous
mappings fail explicitly. JSON metadata records original/lifted coordinates.
Source VCF coordinates stay in their original assembly, while annotations may
refer to the target assembly. CLI `hg19tohg38` requires coordinate or VCF input.

A configuration file may also name the assembly `GRCh37` or `GRCh38`. Any other
name, such as `b37` or `GRCh37.p13`, is an error rather than a fallback to `hg38`.

Advanced per-fetch budgets can be supplied in `--config config.json`:

```json
{
  "assembly": "hg19",
  "output": "JSON",
  "requestOptions": {
    "timeoutMs": 60000,
    "deadlineMs": 120000,
    "maxRetries": 2,
    "postConcurrency": 1
  }
}
```

The deadline includes retries and backoff for each fetch, not the entire analysis.
`--api-base-url` or `ENSEMBL_BASE_URL` selects an explicit service; choose its
intended assembly. Node environment proxies are supported. See [API budgets](api-usage.md#budgets-cancellation-and-concurrency),
[proxy settings](../guides/proxy-configuration.md), [cache settings](../CACHE.md), and
[reliable processing](../guide/reliable-processing.md).
