# Inheritance Pattern Analysis

Variant-Linker provides powerful inheritance pattern analysis capabilities, helping researchers identify variants that follow expected inheritance patterns in family studies.

## Overview

The inheritance analysis module automatically examines genotype data and family relationships to deduce potential inheritance patterns for variants. This feature is essential for:

- **Clinical Genetics**: Identifying causative variants in family studies
- **Research**: Filtering variants based on inheritance expectations
- **Variant Prioritization**: Ranking variants by inheritance pattern compatibility
- **Mendelian Checking**: Detecting inheritance patterns consistent with pedigree genotypes

## Supported Inheritance Patterns

### De Novo Variants

Variants present in the child but absent in both parents:

- Indicates potential new mutations
- High priority for disease causation studies
- Requires trio or extended family data

### Autosomal Dominant (AD)

Heterozygous variants that segregate with affected status:

- One copy of variant causes phenotype
- Affected individuals typically have one affected parent
- 50% transmission rate to offspring

### Autosomal Recessive (AR)

Homozygous variants in affected individuals with carrier parents:

- Two copies required for phenotype
- Parents typically unaffected carriers
- 25% transmission rate for affected offspring from carrier parents

### X-linked Dominant (XLD)

Variants on X chromosome following dominant inheritance:

- Affects both males and females
- Affected males pass trait to all daughters
- Affected females have 50% transmission rate

### X-linked Recessive (XLR)

Variants on X chromosome following recessive inheritance:

- Primarily affects males
- Carrier mothers transmit to 50% of sons
- Affected fathers pass carrier status to all daughters

### Y-linked (`y_linked`) and Mitochondrial (`mitochondrial`)

- Y variants pass from father to son. The mother's genotype is ignored, and a Y call in an
  affected female is reported as `non_mendelian`.
- Mitochondrial variants pass from the mother to all children. The father's genotype is ignored.
  `0/1` (heteroplasmic) and `1/1` or `1` (homoplasmic) all count as carrying the variant.

### Compound Heterozygous

Two different variants in the same gene that together cause recessive phenotype:

- Each variant inherited from different parents
- Gene-level analysis required
- Both variants must affect gene function

## Analysis Modes

### Single Sample Mode

When only one sample is present in the VCF file:

- Limited inheritance pattern analysis
- Focuses on variant annotation and basic pattern possibilities
- Cannot determine de novo status or segregation

### Trio Mode

When parent-child trio is available:

- Full de novo analysis
- Basic dominant/recessive pattern assessment
- Optimal for most clinical applications

**Trio specification methods:**

```bash
# Using PED file
variant-linker --vcf-input trio.vcf --ped trio.ped --calculate-inheritance

# Manual specification (Index, Mother, Father)
variant-linker --vcf-input trio.vcf --sample-map "PROBAND,MOTHER,FATHER" --calculate-inheritance
```

### Extended Family Mode

When comprehensive family structure is provided via PED file:

- Multi-generational inheritance analysis
- Complex pattern recognition
- Compound heterozygous detection
- Inheritance pattern validation across generations

```bash
# Extended family analysis
variant-linker --vcf-input extended_family.vcf --ped extended_family.ped --calculate-inheritance
```

## Usage Examples

### Basic Trio Analysis

```bash
# Simple trio analysis
variant-linker \
  --vcf-input family_trio.vcf \
  --ped trio.ped \
  --calculate-inheritance \
  --output JSON \
  --save trio_results.json
```

### Extended Family Study

```bash
# Multi-generational family analysis
variant-linker \
  --vcf-input large_family.vcf \
  --ped large_family.ped \
  --calculate-inheritance \
  --output VCF \
  --save annotated_with_inheritance.vcf
```

### Compound Heterozygous Analysis

```bash
# Gene-level compound heterozygous detection
variant-linker \
  --vcf-input family.vcf \
  --ped family.ped \
  --calculate-inheritance \
  --vep_params "CADD=1,SIFT=1,PolyPhen=1" \
  --output CSV \
  --save compound_het_analysis.csv
```

## Output Format

### Inheritance Analysis Results

When inheritance analysis is enabled, each variant annotation includes a `deducedInheritancePattern` object (`InheritanceResult`):

```json
{
  "deducedInheritancePattern": {
    "prioritizedPattern": "compound_heterozygous",
    "possiblePatterns": ["autosomal_dominant", "compound_heterozygous"],
    "segregationStatus": {
      "autosomal_dominant": "incomplete_penetrance",
      "compound_heterozygous": "consistent"
    },
    "compHetDetails": {
      "isCandidate": true,
      "isPossible": false,
      "geneSymbol": "ABCA4",
      "partnerVariantKeys": ["1-94020000-C-T"],
      "likelyPaternalKeys": ["1-94010000-G-A"],
      "likelyMaternalKeys": ["1-94020000-C-T"],
      "ambiguousKeys": []
    }
  }
}
```

#### `InheritanceResult` Fields

- **`prioritizedPattern`** (`string`): The highest-priority inheritance pattern selected for the variant (for example `de_novo`, `autosomal_dominant`, `autosomal_recessive`, `x_linked_dominant`, `x_linked_recessive`, `y_linked`, `mitochondrial`, `compound_heterozygous`, `compound_heterozygous_possible`, or `unknown`).
- **`possiblePatterns`** (`string[]`): All candidate inheritance patterns compatible with the observed genotypes and pedigree structure.
- **`segregationStatus`** (`Record<string, string>`): Map from candidate pattern name to its segregation status across the family.
- **`compHetDetails`** (`object`, optional): Present when the variant is part of a compound heterozygous candidate or confirmed pair (`isCandidate`, `isPossible`, `geneSymbol`, `partnerVariantKeys`, `likelyPaternalKeys`, `likelyMaternalKeys`, `ambiguousKeys`, `error`).
- **`compHetByGene`** (`Record<string, object>`, optional): Per-gene compound heterozygous details when a variant overlaps multiple genes.
- **`qcWarnings`** (`string[]`, optional): Additive `FORMAT`-level quality-control warnings emitted lazily for `de_novo` and `de_novo_candidate` calls when `DP`, `GQ`, or `AD` metrics fall outside configured thresholds (`config/inheritanceQc.json`). Omitted when no warnings apply or when `FORMAT` metrics are absent.
- **`error`** (`string`, optional): Present if inheritance deduction could not be completed for the variant.

> **Note on additive `FORMAT` quality warnings**: Variant-Linker never mutates `GT` calls, never downgrades or suppresses `de_novo` / `de_novo_candidate` in `prioritizedPattern`, and never alters default CSV, TSV, or VCF columns. When `DP`, `GQ`, or `AD` subfields are present on a `de_novo` or `de_novo_candidate` VCF record, additive codes are attached under `deducedInheritancePattern.qcWarnings`. Missing or `.` subfields are treated as _not assessed_ (no warning emitted). Apply upstream VCF quality filtering (e.g., with `bcftools`) and inspect read-level evidence before clinical interpretation.

## Algorithm Details

### Pattern Detection Logic

1. **Genotype Extraction**: Extract `GT` genotypes for all family members
2. **Relationship Mapping**: Map family relationships from PED data or `--sample-map`
3. **Pattern Deduction**: Compare observed genotypes to Mendelian inheritance models
4. **Segregation Checking**: Evaluate candidate patterns across available family members
5. **Pattern Prioritization & Compound Het Merging**: Rank compatible patterns into `prioritizedPattern` and integrate gene-level compound heterozygous analysis

### Core Calculation Algorithm

The inheritance analysis engine uses a multi-step calculation process:

#### 1. Index Sample Determination

The system identifies the proband/index sample using this priority:

- Explicit `sampleMap` with 'index' or 'proband' designation
- First affected individual (phenotype = '2') in PED file who has genotypes in the VCF
- First sample ID in the VCF genotype data

If the PED file contains several families, only the family of this sample is analyzed. A warning
reports other families that have genotypes.

#### 2. Genotype Classification

Each genotype is classified based on allele counts:

- **0/0 or 0|0**: Homozygous reference (isRef)
- **0/1 or 1/0 or 0|1 or 1|0**: Heterozygous (isHet)
- **1/1 or 1|1**: Homozygous alternate (isHomAlt)
- **./. or .**: Missing genotype
- Multi-allelic calls handled by checking specific allele indices

#### 3. Pattern-Specific Rules

**De Novo Detection**:

```
IF index has variant (Het or HomAlt) AND
   mother is HomRef (0/0) AND
   father is HomRef (0/0)
THEN pattern = de_novo
```

**Autosomal Dominant (AD)**:

```
IF index is Het AND
   (mother is Het OR father is Het) AND
   NOT both parents are Het
THEN pattern = autosomal_dominant
```

**Autosomal Recessive (AR)**:

```
IF index is HomAlt AND
   mother is Het AND
   father is Het
THEN pattern = autosomal_recessive
```

**X, Y and mitochondrial variants** use only the parents who can transmit the allele:

| Position                | Informative parents                          |
| ----------------------- | -------------------------------------------- |
| X, male                 | mother (the father's genotype is irrelevant) |
| X, female               | both                                         |
| X or Y, pseudoautosomal | both; the autosomal patterns apply           |
| Y                       | father                                       |
| Mitochondrial DNA       | mother                                       |

- **De novo**: every informative parent is reference. For mitochondrial DNA, low-level
  heteroplasmy in the mother can be missed, so confirm it in more than one maternal tissue.
- **X-linked recessive**: affected males carry the variant and their mothers are not reference;
  affected females have two copies. No unaffected male carries it.
- **X-linked dominant**: every affected individual carries the variant. A heterozygous affected
  female is therefore dominant, not recessive.
- When the sex is unknown, X-linked patterns end in `_possible`. This includes every trio given
  with `--sample-map`, unless the index is heterozygous.

Pseudoautosomal regions use the GRCh37 or GRCh38 coordinates of the annotation's
`assembly_name`. Without it, a position counts as pseudoautosomal only if both assemblies agree.

#### 4. Segregation Checking and Pattern Prioritization

For extended families, each candidate pattern in `possiblePatterns` is checked against the
genotypes and phenotypes of all informative family members and recorded in
`segregationStatus` as a categorical status string. Variant-Linker does not emit numeric
segregation scores or `confidence` levels; instead, `prioritizedPattern` selects the most
specific compatible inheritance pattern according to the pattern priority order.

### De Novo Detection and Additive Call QC Warnings

De novo variants are identified strictly from `GT` genotypes when:

- The index sample carries the alternate allele (heterozygous or homozygous alternate)
- Every informative parent is homozygous reference (`0/0`)

For annotations whose `prioritizedPattern` is `de_novo` or `de_novo_candidate`, Variant-Linker
lazily inspects `FORMAT` subfields (`DP`, `GQ`, `AD`) directly from the source VCF line for the
proband and informative parents and attaches additive warning codes in
`deducedInheritancePattern.qcWarnings` (leaving `GT`, `prioritizedPattern`, and default
CSV/TSV/VCF outputs unchanged). Missing or `.` subfields are treated as _not assessed_.
For multiallelic sites, `AD` is indexed by the target allele's 1-based `altIndex`
(`AD[altIndex]`) and VAF is computed as `AD[altIndex] / sum(AD)` (skipping VAF when
`sum(AD) === 0`).

Default thresholds live in `config/inheritanceQc.json`:

| Threshold             | Default | Warning code(s)                                        |
| --------------------- | ------- | ------------------------------------------------------ |
| `minDepth`            | `10`    | `low_child_dp`, `low_mother_dp`, `low_father_dp`       |
| `minGq`               | `20`    | `low_child_gq`, `low_mother_gq`, `low_father_gq`       |
| `maxParentalAltReads` | `1`     | `mother_alt_reads`, `father_alt_reads`                 |
| `maxParentalVaf`      | `0.05`  | `high_mother_vaf`, `high_father_vaf`                   |
| `minChildHetVaf`      | `0.2`   | `skewed_child_vaf` (heterozygous child genotypes only) |
| `maxChildHetVaf`      | `0.8`   | `skewed_child_vaf` (heterozygous child genotypes only) |

A `de_novo` call can still be caused by low coverage, low genotype quality, parental mosaicism,
or sample swaps; always review `qcWarnings` and read-level evidence before clinical use.

### Compound Heterozygous Detection

Compound heterozygous variants are identified by:

1. **Gene-level Analysis**: Group variants by affected gene
2. **Parent-of-Origin**: Assign each heterozygous variant of the index to the parent who carries it
   while the other parent is reference

| Origin of the two variants                                     | Result                             |
| -------------------------------------------------------------- | ---------------------------------- |
| One paternal, one maternal                                     | `compound_heterozygous`            |
| Both from the same parent (in cis)                             | no compound heterozygous call      |
| Either one unknown: both parents carry it, de novo, or no call | `compound_heterozygous_possible`   |
| No pedigree or `--sample-map`, or parents missing              | `compound_heterozygous_possible_*` |

`partnerVariantKeys` lists only variants that can be in trans. A confirmed variant lists the
variants from the other parent. In a gene with three or more variants, a variant from the same
parent is therefore never a partner. Phased genotypes (`0|1`) are not used.

### Multi-Allelic Variant Handling

For variants with multiple alternate alleles:

1. Split multi-allelic sites into biallelic representations
2. Analyze each alternate allele independently
3. Preserve allele-specific genotype information
4. Report inheritance patterns per alternate allele

Example:

```
Original: 1:12345 A T,G (GT: 1/2)
Split to:
  - 1:12345 A T (GT: 1/0)
  - 1:12345 A G (GT: 0/1)
```

### Special Cases and Edge Conditions

#### Hemizygous Calls (Male X Chromosome)

- Males have single X chromosome
- Genotypes written as "1" or "1/1" give the same result
- Without a pedigree, a single sample with either call is reported as `potential_x_linked`

#### Missing Genotypes

- Missing index genotypes are reported as `unknown_missing_genotype`
- Missing parental or relative genotypes are treated as uninformative and can result in `_possible` candidate patterns

### Quality Control Boundaries

Variant-Linker validates VCF/PED structure, evaluates Mendelian compatibility from `GT`
genotypes, and emits additive `FORMAT`-level `qcWarnings` (`DP`, `GQ`, `AD`) for `de_novo` and
`de_novo_candidate` calls without filtering or downgrading calls:

- **Additive warnings only**: `DP`, `GQ`, and `AD` are evaluated lazily for `de_novo` / `de_novo_candidate` calls and reported in `deducedInheritancePattern.qcWarnings`; non-de-novo calls are not evaluated and no calls are suppressed.
- **Not evaluated**: Hardy-Weinberg equilibrium, population-level QC, and sample relatedness/sex checks.
- **Recommended workflow**: Filter low-quality calls and verify pedigree relationships upstream (for example with `bcftools`, `peddy`, or `somalier`) before running `--calculate-inheritance`.

## Limitations and Considerations

### Technical Limitations

- **No Hard `FORMAT` Filtering**: `DP`, `GQ`, and `AD` produce additive `qcWarnings` on `de_novo` / `de_novo_candidate` calls only; genotype calls are never mutated or suppressed.
- **No Physical Phasing**: Phased genotype separators (`0|1`) are not used to assign cis/trans phase.
- **Genomic Imprinting**: Parent-of-origin imprinting effects are not modeled.
- **Structural Variants**: Limited support for complex structural variations.
- **Mosaic Variants**: Low-level mosaicism cannot be detected from `GT` calls alone.

### Data Requirements

- **Pre-Filtered Genotypes**: Reliable `GT` calls are essential because `FORMAT` quality fields are not filtered
- **Complete Pedigree**: Missing family members reduce analysis power
- **Accurate Phenotyping**: Affected status must be correctly assigned
- **Consistent Sample Naming**: Sample IDs must match between VCF and PED files

### Interpretation Guidelines

1. **Multiple Patterns**: Inspect `possiblePatterns` and `segregationStatus` alongside `prioritizedPattern`
2. **Read-Level Review**: Verify `GQ`, `DP`, and `AD` in the source VCF or BAM/CRAM before acting on `de_novo` calls
3. **Functional Validation**: Inheritance pattern alone is insufficient for causality
4. **Clinical Context**: Integrate with clinical and functional evidence

## Implementation Architecture

### Module Organization

The inheritance analysis system is composed of specialized modules:

#### Core Modules

- **`inheritanceAnalyzer.js`**: Main orchestrator that coordinates all analysis
- **`patternDeducer.js`**: Deduces potential inheritance patterns from genotypes
- **`segregationChecker.js`**: Validates pattern consistency across families
- **`patternPrioritizer.js`**: Ranks patterns by likelihood and evidence
- **`compoundHetAnalyzer.js`**: Detects compound heterozygous variants

#### Utility Modules

- **`genotypeUtils.js`**: Genotype parsing and classification functions
- **`pedigreeUtils.js`**: Family relationship and sex determination utilities

### Data Flow

```
1. VCF + PED Input
   ↓
2. Genotype Extraction (per variant)
   ↓
3. Pattern Deduction
   - Single sample analysis
   - Trio analysis
   - Extended family analysis
   ↓
4. Segregation Checking
   - Evaluate candidate patterns across family members
   - Populate `segregationStatus`
   ↓
5. Pattern Prioritization
   - Select `prioritizedPattern` from `possiblePatterns`
   ↓
6. Compound Het Analysis
   - Group by gene
   - Check parent-of-origin
   ↓
7. Results Integration
   - Merge all analyses
   - Format output
```

### Key Data Structures

#### Genotype Map

```javascript
Map<variantKey, Map<sampleId, genotype>>
// Example:
// "1-12345-A-T" → { "SAMPLE1": "0/1", "SAMPLE2": "1/1", "SAMPLE3": "0/0" }
```

#### Pedigree Data

```javascript
Map<sampleId, {
  familyId: string,
  fatherId: string,
  motherId: string,
  sex: number | string,            // 1 (male), 2 (female), 0 (unknown)
  affectedStatus: number | string  // 1 (unaffected), 2 (affected), 0 (unknown)
}>
```

#### `InheritanceResult`

```javascript
{
  prioritizedPattern: "compound_heterozygous",
  possiblePatterns: ["autosomal_dominant", "compound_heterozygous"],
  segregationStatus: {
    autosomal_dominant: "incomplete_penetrance",
    compound_heterozygous: "consistent"
  },
  compHetDetails: { /* optional compound het partner details */ }
}
```

## Operational Notes

### Full-File Mode Requirement

Inheritance analysis requires full-file VCF processing and cannot be combined with
`--stream`. Gene-level compound heterozygous detection needs all variants for a gene across
the family before prioritizing patterns.

### Troubleshooting

### Common Issues

**No Inheritance Patterns Detected**

- Check sample naming consistency between VCF and PED files
- Verify family relationships in PED file
- Confirm `GT` calls are present (not `./.`) for the index and informative relatives

**Inconsistent Patterns**

- Review phenotype assignments in PED file
- Check for sample mix-ups or labeling errors
- Consider incomplete penetrance or variable expressivity

**Unexpected `de_novo` Calls**

- Inspect `deducedInheritancePattern.qcWarnings` alongside `GQ`, `DP`, and `AD` in the source VCF
- Check for low parental depth or parental mosaicism

### Debug Mode

Use debug mode to troubleshoot inheritance analysis:

```bash
variant-linker \
  --vcf-input family.vcf \
  --ped family.ped \
  --calculate-inheritance \
  --debug 3 \
  --output JSON
```

Debug output includes:

- Genotype extraction details
- Family relationship parsing
- Pattern deduction and prioritization details

## Best Practices

### Study Design

1. **Family Selection**: Choose informative family structures
2. **Sample Quality**: Ensure high-quality DNA and sequencing
3. **Phenotype Definition**: Use consistent, well-defined phenotypes
4. **Control Samples**: Include unaffected family members when possible

### Data Processing

1. **Genotype Filtering**: Apply appropriate quality filters
2. **Variant Normalization**: Ensure consistent variant representation
3. **Reference Consistency**: Use consistent reference genome versions
4. **Sample Validation**: Verify sample identity and relationships

### Result Interpretation

1. **Multiple Lines of Evidence**: Combine inheritance with functional data
2. **Population Frequencies**: Consider variant frequencies in relevant populations
3. **Clinical Context**: Integrate with clinical presentation and history
4. **Functional Validation**: Confirm causality through functional studies

## Next Steps

- Explore [custom scoring configuration](./scoring-engine.md) to weight inheritance patterns
- Learn about [VCF and PED file preparation](./vcf-and-ped-files.md)
- Check the [contributing guidelines](../contributing.md) for development guidelines
