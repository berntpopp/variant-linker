import type {
  Annotation,
  Features,
  FeatureParams,
  OriginalVcfRecord,
  Pedigree,
  PedigreeMember,
  SampleMap,
  TranscriptFallback,
} from './dataTypes';

export type { TranscriptFallback };

export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason: unknown;
  onabort: ((...args: any[]) => any) | null;
  throwIfAborted(): void;
  addEventListener(type: string, listener: any, options?: any): void;
  removeEventListener(type: string, listener: any, options?: any): void;
  dispatchEvent(event: any): boolean;
}

export interface RequestOptions {
  baseUrl?: string;
  assembly?: string;
  timeout?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignalLike;
  maxRetries?: number;
  maxTimeoutRetries?: number;
  maxResponseBytes?: number;
  maxRetryDelayMs?: number;
  postConcurrency?: number;
  liftoverMapConcurrency?: number;
  paced?: boolean;
  cacheDir?: string;
}

export interface ProxyConfig {
  protocol?: string;
  host: string;
  port: number;
  auth?: {
    username: string;
    password: string;
  };
}

export interface VcfEntry {
  key: string;
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  altIndex: number;
  originalRecordId: string;
  originalLine: string;
  originalRecord: OriginalVcfRecord & { FORMAT?: string };
  genotypes: Map<string, string>;
  originalGenotypes: Map<string, string>;
  records?: VcfEntry[];
  passthrough?: boolean;
}

export interface Mapping {
  target?: string;
  aggregator?: string | null;
  condition?: string | null;
  default?: unknown;
}
export type VariableMappings = Record<string, string | Mapping>;
export interface ScopedVariables {
  aggregates?: VariableMappings;
  transcriptFields?: VariableMappings;
}
export interface ScoringConfig {
  variables: VariableMappings | ScopedVariables;
  formulas: {
    annotationLevel: Record<string, string>[];
    transcriptLevel: Record<string, string>[];
  };
}
export interface Column {
  header: string;
  path: string;
  isConsequenceLevel?: boolean;
  defaultValue?: unknown;
  formatter?: (value: unknown, annotation?: Annotation, parent?: Annotation) => unknown;
}
export interface LiftoverMeta {
  status: string;
  message?: string;
  liftedVariant?: string;
  [key: string]: unknown;
}
export interface AnalysisParams extends FeatureParams {
  variant?: string;
  variants?: string[];
  vcfInput?: string | boolean;
  output?: string;
  filter?: string;
  pickOutput?: boolean;
  isStreaming?: boolean;
  cache?: boolean;
  recoderOptions?: Record<string, string | number | boolean>;
  vepOptions?: Record<string, string | number | boolean>;
  requestOptions?: RequestOptions;
  proxyConfig?: ProxyConfig | false | null;
  assembly?: string;
  calculateInheritance?: boolean;
  pedigreeData?: Pedigree | null;
  sampleMap?: SampleMap | null;
  vcfRecordMap?: Map<string, VcfEntry>;
  vcfHeaderLines?: string[];
  samples?: string[];
  features?: Features | null;
  scoringConfig?: ScoringConfig;
  scoringConfigPath?: string;
  scoring_config_path?: string;
  liftoverMeta?: Record<string, LiftoverMeta>;
  originalToLiftedMap?: Record<string, string>;
  columnConfig?: Column[];
  spreadsheetSafe?: boolean;
  compactJson?: boolean;
  clinicalColumns?: boolean;
  includeClinicalColumns?: boolean;
  jsonPieces?: boolean;
}
export interface ProcessingResult {
  annotationData: Annotation[];
  inputFormat?: string;
  variantData?: unknown;
  transcriptVersionFallback?: TranscriptFallback;
  transcriptVersionFallbacks?: TranscriptFallback[];
}
export interface Metadata {
  input: string | string[];
  inputFormat: string;
  recoderCalled: boolean;
  batchSize: number;
  stepsPerformed: string[];
  startTime: string;
  endTime: string;
  durationMs: number;
  batchProcessing: boolean;
  inheritanceCalculated: boolean;
  liftoverMeta?: Record<string, LiftoverMeta>;
  transcriptVersionFallback?: TranscriptFallback;
  transcriptVersionFallbacks?: TranscriptFallback[];
}
export interface AnalysisResult extends ProcessingResult {
  meta: Metadata;
  vcfRecordMap?: Map<string, VcfEntry>;
  vcfHeaderLines?: string[];
  pedigreeData?: Record<string, PedigreeMember>;
}
export interface CliParams extends Omit<AnalysisParams, 'variants' | 'sampleMap'> {
  apiBaseUrl?: string;
  apiTimeout?: number;
  apiConcurrency?: 1 | 2;
  variants?: string;
  sampleMap?: string;
  output: string;
  config?: string;
  variantsFile?: string;
  save?: string;
  outputFile?: string;
  debug?: number;
  log_file?: string;
  recoder_params?: string;
  vep_params?: string;
  ped?: string;
  chunkSize?: number;
  stream?: boolean;
  failedOut?: string;
  cacheDir?: string;
  proxy?: string;
  proxyAuth?: string;
  help?: boolean;
  version?: boolean;
  semver?: boolean;
}
export interface FailedWriter {
  writeInputs(inputs: string[], reason: unknown): Promise<void>;
  writeVcfEntries(entries: VcfEntry[], headerLines?: string[]): Promise<void>;
  close(): Promise<void>;
  destroy(): void;
}
export interface StreamParams extends Omit<CliParams, 'variants' | 'sampleMap'> {
  variants?: string[];
  sampleMap?: SampleMap | null;
  output: string;
  isStreaming: true;
  streamState: { failed: number };
  columnConfig: Column[];
  destination?: any;
  failedWriter?: FailedWriter | null;
}
