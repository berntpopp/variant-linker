import type {
  AnalysisParams as InternalAnalysisParams,
  AnalysisResult,
  Column,
  LiftoverMeta,
  Mapping,
  Metadata,
  ProcessingResult,
  ProxyConfig,
  RequestOptions,
  ScopedVariables,
  ScoringConfig,
  TranscriptFallback,
  VariableMappings,
  VcfEntry,
} from './analysisTypes';
import type {
  Annotation,
  BedRegion,
  CompoundHetDetails,
  CompoundHetResult,
  FeatureOverlap,
  FeatureParams,
  Features,
  GeneMapping,
  GeneRecord,
  GeneSource,
  InheritanceResult,
  IntervalTree,
  JsonValue,
  OriginalVcfRecord,
  Pedigree,
  PedigreeMember,
  RegionPayload,
  SampleMap,
  Transcript,
} from './dataTypes';

export type {
  AnalysisResult,
  Annotation,
  BedRegion,
  Column,
  CompoundHetDetails,
  CompoundHetResult,
  FeatureOverlap,
  FeatureParams,
  Features,
  GeneMapping,
  GeneRecord,
  GeneSource,
  InheritanceResult,
  IntervalTree,
  JsonValue,
  LiftoverMeta,
  Mapping,
  Metadata,
  OriginalVcfRecord,
  Pedigree,
  PedigreeMember,
  ProcessingResult,
  ProxyConfig,
  RegionPayload,
  RequestOptions,
  SampleMap,
  ScopedVariables,
  ScoringConfig,
  Transcript,
  TranscriptFallback,
  VariableMappings,
  VcfEntry,
};

export type PublicAnalysisParams = Omit<
  InternalAnalysisParams,
  'jsonPieces' | 'isStreaming' | 'originalToLiftedMap'
>;
export type AnalysisParams = PublicAnalysisParams;

export interface ParsedVcfResult {
  variantsToProcess: string[];
  vcfRecordMap: Map<string, VcfEntry>;
  headerLines: string[];
  samples: string[];
}

export interface VcfRecordChunk {
  headerLines: string[];
  samples: string[];
  recordId: string;
  originalLine: string;
  entries: VcfEntry[];
}

export interface BuildFeaturesInput {
  beds?: Array<{ source: string; regions: BedRegion[] }>;
  geneLists?: Array<{ source: string; genes: string[] }>;
  jsonGenes?: Array<{ source: string; genes: GeneRecord[] }>;
}

export type QueryOptions = Record<string, string | number | boolean | null | undefined>;

export function analyzeVariant(
  params: PublicAnalysisParams & { output?: 'JSON' }
): Promise<AnalysisResult>;
export function analyzeVariant(
  params: PublicAnalysisParams & { output: 'CSV' | 'TSV' | 'VCF' | 'SCHEMA' }
): Promise<string>;
export function analyzeVariant(
  params: PublicAnalysisParams & { output?: string }
): Promise<AnalysisResult | string>;

export function detectInputFormat(variant: string): 'VCF' | 'HGVS' | 'CNV';

export function parseVcfText(vcfText: string, sourceName?: string): ParsedVcfResult;
export function readVariantsFromVcf(filePath: string): Promise<ParsedVcfResult>;
export function iterateVcfRecords(filePath: string): AsyncGenerator<VcfRecordChunk, void, unknown>;

export function parsePedigreeText(pedText: string): Pedigree;
export function readPedigree(filePath: string): Promise<Pedigree>;

export function parseBedText(bedText: string): BedRegion[];
export function parseGeneListText(text: string): string[];
export function parseJsonGenesData(
  data: unknown,
  mapping?: GeneMapping,
  sourceName?: string
): GeneRecord[];
export function buildFeatures(input: BuildFeaturesInput): Features;
export function loadFeatures(params: FeatureParams): Promise<Features>;

export function formatAnnotationsToVcf(
  annotationData: Annotation[],
  vcfRecordMap: Map<string, VcfEntry>,
  originalHeaderLines?: string[],
  options?: Record<string, unknown>
): string;

export function annotateOverlaps(
  annotations: Annotation[],
  features: Features | null | undefined
): Annotation[];

export function variantRecoder(
  variant: string,
  options?: QueryOptions,
  useCache?: boolean,
  proxyConfig?: ProxyConfig | false | null,
  requestOptions?: RequestOptions
): Promise<unknown>;

export function variantRecoderPost(
  variants: string[],
  options?: QueryOptions,
  useCache?: boolean,
  proxyConfig?: ProxyConfig | false | null,
  requestOptions?: RequestOptions
): Promise<unknown[]>;

export function vepRegionsAnnotation(
  variants: string[],
  options?: QueryOptions,
  useCache?: boolean,
  proxyConfig?: ProxyConfig | false | null,
  requestOptions?: RequestOptions
): Promise<Annotation[]>;

export function convertVcfToEnsemblFormat(vcfVariant: string): string;

export const scoring: {
  readScoringConfigFromFiles(configPath: string): ScoringConfig;
  parseScoringConfig(
    variableAssignmentJson: Record<string, unknown>,
    formulaJson: Record<string, unknown>
  ): ScoringConfig;
  applyScoring(annotationData: Annotation[], scoringConfig: ScoringConfig): Annotation[];
};

export function processVariantLinking(
  results: AnalysisResult,
  filter?: string | null,
  output?: string,
  options?: Record<string, unknown>
): string;

export function filterAndFormatResults(
  results: AnalysisResult,
  filter?: string | null,
  output?: string,
  options?: Record<string, unknown>
): string;

export function outputResults(results: string, filename?: string): void;
export function jsonApiFilter(data: unknown, filterCriteria: Record<string, unknown>): unknown[];

export const inheritance: {
  deduceInheritancePatterns(
    annotationData: Annotation[],
    vcfRecordMap: Map<string, VcfEntry>,
    pedigreeData: Pedigree | null,
    sampleMap?: SampleMap | null
  ): Annotation[];
  [key: string]: unknown;
};

export const apiHelper: {
  fetchApi<T = unknown>(
    endpointPath: string,
    queryOptions?: QueryOptions,
    useCache?: boolean,
    proxyConfig?: ProxyConfig | false | null,
    requestOptions?: RequestOptions
  ): Promise<T>;
  fetchApiPost<T = unknown>(
    endpointPath: string,
    body: unknown,
    queryOptions?: QueryOptions,
    useCache?: boolean,
    proxyConfig?: ProxyConfig | false | null,
    requestOptions?: RequestOptions
  ): Promise<T>;
  parseProxyConfig(
    proxyUrl: string | null | undefined,
    proxyAuth?: string | null
  ): ProxyConfig | false;
  resolveRequestOptions(options?: RequestOptions): RequestOptions;
};

export const cache: {
  setCache(key: string, data: unknown, ttl?: number): Promise<void> | void;
  getCache(key: string): unknown;
  clearCache(): void;
  getCacheStats(): Record<string, unknown>;
  hasCache(key: string): boolean;
  getCacheAsync(key: string): Promise<unknown>;
  clearCacheAsync(): Promise<void>;
  getComprehensiveCacheStats(): Promise<Record<string, unknown>>;
  hasCacheAsync(key: string): Promise<boolean>;
  getCacheManager(): unknown;
};

export const configHelper: {
  getBaseUrl(assembly?: string | null): string;
};

export const schemaMapper: {
  mapOutputToSchemaOrg<T extends object>(
    output: T
  ): T & {
    '@context': 'https://schema.org';
    '@type': 'Dataset';
    name: string;
    schemaVersion: string;
  };
  validateSchemaOrgOutput(output: unknown, schemaPath?: string): void;
  addCustomFormats(): void;
};

declare const VariantLinker: {
  analyzeVariant: typeof analyzeVariant;
  detectInputFormat: typeof detectInputFormat;
  parseVcfText: typeof parseVcfText;
  parsePedigreeText: typeof parsePedigreeText;
  parseBedText: typeof parseBedText;
  parseGeneListText: typeof parseGeneListText;
  parseJsonGenesData: typeof parseJsonGenesData;
  buildFeatures: typeof buildFeatures;
  formatAnnotationsToVcf: typeof formatAnnotationsToVcf;
  annotateOverlaps: typeof annotateOverlaps;
  inheritance: typeof inheritance;
  readVariantsFromVcf: typeof readVariantsFromVcf;
  iterateVcfRecords: typeof iterateVcfRecords;
  readPedigree: typeof readPedigree;
  loadFeatures: typeof loadFeatures;
  variantRecoder: typeof variantRecoder;
  variantRecoderPost: typeof variantRecoderPost;
  vepRegionsAnnotation: typeof vepRegionsAnnotation;
  convertVcfToEnsemblFormat: typeof convertVcfToEnsemblFormat;
  scoring: typeof scoring;
  processVariantLinking: typeof processVariantLinking;
  filterAndFormatResults: typeof filterAndFormatResults;
  outputResults: typeof outputResults;
  jsonApiFilter: typeof jsonApiFilter;
  apiHelper: typeof apiHelper;
  cache: typeof cache;
  configHelper: typeof configHelper;
  schemaMapper: typeof schemaMapper;
};

export default VariantLinker;
