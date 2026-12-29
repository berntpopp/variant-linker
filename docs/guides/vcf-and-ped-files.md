# VCF and PED File Handling

Variant-Linker provides comprehensive support for VCF (Variant Call Format) and PED (Pedigree) files, enabling robust family-based genetic analysis.

## VCF File Support

### VCF Input Processing

Variant-Linker can read plain, gzipped, and BGZF-compressed VCF files (`.vcf` and `.vcf.gz`)
transparently while preserving important metadata:

```bash
# Process plain or BGZF/gzipped VCF file
variant-linker --vcf-input sample.vcf.gz --output JSON

# Process VCF with inheritance analysis
variant-linker --vcf-input family.vcf.gz --ped family.ped --calculate-inheritance --output VCF

# Pipe annotated VCF to bgzip for tabix-compatible compressed output
variant-linker --vcf-input sample.vcf.gz --stream --output VCF | bgzip > annotated.vcf.gz
```

#### VCF Input Features

- **Transparent Decompression**: `.vcf.gz` and multi-member BGZF files are decompressed automatically, with BGZF EOF truncation verification
- **Header Preservation**: Original VCF headers are maintained in output
- **Multi-allelic Support**: Multi-allelic sites are automatically split and processed as separate variants
- **Sample Information**: Sample genotype data is preserved for inheritance analysis
- **Metadata Handling**: VCF metadata fields are carried through the annotation process

#### Structural Variants

`<DEL>`, `<DUP>`, `<INV>`, `<CNV>`, `<CN0>` and their subtypes (for example `<DUP:TANDEM>`) are annotated over `POS+1` to `END`:

- `END` comes from the INFO field, or from `POS + |SVLEN|` if `END` is missing. If a record has several ALTs, the `SVLEN` of each allele takes precedence over a larger shared `END`.
- `<INS>` is annotated at the insertion point after `POS`, with or without `SVLEN`.
- A record without a usable `END` or `SVLEN` gets an `error` and no annotation, and the CLI exits with a nonzero status.
- `variantKey` is `CHROM-POS-REF-ALT-END`, for example `1-100-G-<DEL>-900`. Insertions of known length also append `SVLEN`: `1-100-G-<INS>-100-300`. Keys of all other variants stay `CHROM-POS-REF-ALT`.
- The public Ensembl REST service rejects structural variants longer than 10 Mb and symbolic types such as `<TRA>` or `<CPX>`.

### VCF Output Generation

Variant-Linker can generate annotated VCF files from any input type:

#### VCF Output Features

- **Universal VCF Output**: Works with any input type (single variant, batch file, or VCF input)
- **INFO Field Annotation**: Annotations added as `VL_CSQ` INFO field
- **Header Generation**: Creates standard-compliant VCF headers when input is not VCF
- **Format Compatibility**: Output is compatible with standard VCF processing tools

#### VL_CSQ Annotation Format

The `VL_CSQ` field contains pipe-delimited annotations similar to VEP's CSQ format:

```
Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE|HGVSc|HGVSp|Protein_position|Amino_acids|Codons|Existing_variation|SIFT|PolyPhen
```

There is one entry per transcript consequence. Each transcript field describes only that
transcript: a value VEP does not report for it (for example `HGVSp` or `SIFT` for an
intronic transcript) stays empty.

#### Inheritance Annotation Format

With inheritance analysis, two more INFO fields are added. Both are `Number=A`: they hold one
comma-separated value per ALT allele, in the order of the ALT column. `.` marks an allele without a
call. A field is omitted when no allele has a call.

- `VL_DED_INH`: the prioritized pattern, for example `VL_DED_INH=.,de_novo`
- `VL_COMPHET`: `partners|gene`, with several partner variant keys joined by `_`, for example
  `VL_COMPHET=.,1-300-A-C_1-400-A-C|ABCA4`

#### Example VCF Output Header

```vcf
##fileformat=VCFv4.2
##INFO=<ID=VL_CSQ,Number=.,Type=String,Description="VariantLinker Consequence Annotation using VEP/Custom. Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE|HGVSc|HGVSp|Protein_position|Amino_acids|Codons|Existing_variation|SIFT|PolyPhen">
#CHROM	POS	ID	REF	ALT	QUAL	FILTER	INFO
```

### VCF Usage Examples

#### VCF-to-VCF Processing

```bash
# Annotate VCF file, preserving original structure
variant-linker --vcf-input input.vcf --output VCF --save annotated.vcf
```

#### Non-VCF to VCF Conversion

```bash
# Convert single variant to VCF format
variant-linker --variant "rs6025" --output VCF --save rs6025.vcf

# Convert batch file to VCF format
variant-linker --variants-file variants.txt --output VCF --save batch_annotated.vcf
```

## PED File Support

### PED File Format

Variant-Linker supports standard 6-column PED files for defining family structure:

```
FamilyID SampleID FatherID MotherID Sex AffectedStatus
```

#### Column Definitions

| Column             | Description              | Values                               |
| ------------------ | ------------------------ | ------------------------------------ |
| **FamilyID**       | Family group identifier  | Any string                           |
| **SampleID**       | Unique sample identifier | Must match VCF sample names          |
| **FatherID**       | Father's sample ID       | Sample ID or '0' for unknown/founder |
| **MotherID**       | Mother's sample ID       | Sample ID or '0' for unknown/founder |
| **Sex**            | Biological sex           | 1=male, 2=female, 0=unknown          |
| **AffectedStatus** | Disease status           | 0=unknown, 1=unaffected, 2=affected  |

### Example PED File

```ped
# Family structure for trio analysis
FAM001 PROBAND FATHER MOTHER 1 2    # Affected male child
FAM001 FATHER 0 0 1 1                # Unaffected male founder
FAM001 MOTHER 0 0 2 1                # Unaffected female founder

# Extended family example
FAM002 CHILD1 DAD MOM 2 2            # Affected female child
FAM002 CHILD2 DAD MOM 1 1            # Unaffected male child
FAM002 DAD GRANDDAD GRANDMOM 1 1     # Unaffected father
FAM002 MOM 0 0 2 1                   # Unaffected mother
FAM002 GRANDDAD 0 0 1 0              # Grandfather (unknown status)
FAM002 GRANDMOM 0 0 2 0              # Grandmother (unknown status)
```

### PED File Features

- **Flexible Delimiters**: Supports both tabs and spaces as column separators
- **Comment Support**: Lines starting with '#' are treated as comments
- **Multiple Families**: A PED file can contain several families, but each run analyzes one: the
  family of the index sample (the first affected sample in the PED file that the VCF contains, or the
  index of `--sample-map`). A warning on stderr reports other families that have genotypes. Run each
  family separately with its own PED file.
- **Unique Sample IDs**: A sample ID used by two families is an error, because VCF samples have no
  family ID
- **Relationship Validation**: Automatically validates parent-child relationships

### PED Usage Examples

#### Basic Trio Analysis

```bash
# Analyze inheritance patterns using PED file
variant-linker --vcf-input family.vcf --ped family.ped --calculate-inheritance
```

#### Alternative Trio Specification

If you don't have a PED file, you can specify trio relationships directly:

```bash
# Manual trio specification (Index, Mother, Father)
variant-linker --vcf-input trio.vcf --sample-map "PROBAND,MOTHER,FATHER" --calculate-inheritance
```

## Combined VCF and PED Analysis

### Family-Based Variant Analysis

When both VCF and PED files are provided, Variant-Linker can perform comprehensive inheritance analysis:

```bash
# Full family analysis with inheritance patterns
variant-linker \
  --vcf-input extended_family.vcf \
  --ped extended_family.ped \
  --calculate-inheritance \
  --output VCF \
  --save annotated_with_inheritance.vcf
```

### Analysis Modes

1. **Single Sample Mode**: Basic annotation without inheritance analysis
2. **Trio Mode**: Parent-child trio analysis for de novo and simple inheritance patterns
3. **Extended Family Mode**: Multi-generational analysis with complex inheritance patterns

### Output with Inheritance Information

When inheritance analysis is enabled, each JSON annotation includes a
`deducedInheritancePattern` object (`InheritanceResult`) with:

- **`prioritizedPattern`**: Selected highest-priority inheritance pattern
- **`possiblePatterns`**: Array of all compatible candidate inheritance patterns
- **`segregationStatus`**: Map of candidate pattern names to segregation status strings
- **`compHetDetails` / `compHetByGene`** (optional): Compound heterozygous partner details when applicable

Note that Wave 1 inheritance analysis evaluates `GT` genotypes only; VCF `FORMAT` quality
metrics (`GQ`, `DP`, `AD`) are not evaluated. See
[Inheritance Pattern Analysis](./inheritance-analysis.md) for details.

## File Format Validation

### VCF Validation

Variant-Linker validates VCF files for:

- Proper header format
- Column structure compliance
- Sample name consistency
- Coordinate format validity

### PED Validation

PED file validation includes:

- Column count verification
- Sample ID uniqueness
- Parent-child relationship consistency
- Sex and affected status value validation

## Best Practices

### File Preparation

1. **Sample Name Consistency**: Ensure sample names match between VCF and PED files
2. **Complete Relationships**: Include all family members referenced in parent columns
3. **Proper Encoding**: Use UTF-8 encoding for special characters
4. **Coordinate Systems**: Ensure VCF coordinates use consistent reference genome

### Performance Optimization

1. **VCF Indexing**: For large VCF files, consider indexing with tabix
2. **Multi-allelic Handling**: Large multi-allelic sites may impact processing time
3. **Family Size**: Very large pedigrees may require additional processing time

### Error Handling

Common issues and solutions:

- **Sample Mismatch**: Verify sample names match between VCF and PED files
- **Invalid Coordinates**: Check VCF coordinate format and reference genome
- **Missing Parents**: Use '0' for unknown or founder individuals in PED file
- **Encoding Issues**: Ensure files use standard text encoding

## Next Steps

- Learn about [inheritance analysis patterns](./inheritance-analysis.md)
- Explore [custom scoring configuration](./scoring-engine.md)
- Check out the [CLI usage guide](../getting-started/cli-usage.md) for more examples
