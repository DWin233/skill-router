export interface RootConfig {
  path: string;
  label: string;
  followSymlinks: boolean;
  allowedSymlinkTargets: string[];
}

export interface SearchConfig {
  defaultLimit: number;
  maxLimit: number;
  minScore: number;
}

export interface IndexConfig {
  bodyPrefixChars: number;
  maxPrefixLines: number;
  maxHeadings: number;
  maxTriggerClauses: number;
}

export interface LimitsConfig {
  maxDepth: number;
  maxSkills: number;
  maxSkillBytes: number;
  maxFrontmatterBytes: number;
  refreshTtlMs: number;
}

export interface HintConfig {
  enabled: boolean;
  limit: number;
  minScore: number;
  minCoverage: number;
  minQueryChars: number;
  minQueryTerms: number;
  maxSummaryChars: number;
  earlyExit: boolean;
}

export interface Config {
  roots: RootConfig[];
  exclude: string[];
  search: SearchConfig;
  index: IndexConfig;
  rules: Record<string, string[]>;
  aliases: string[][];
  limits: LimitsConfig;
  hint: HintConfig;
  configPath?: string;
}

export type DiagnosticCode =
  | "symlink-outside"
  | "broken-symlink"
  | "read-failed"
  | "frontmatter-missing"
  | "frontmatter-too-large"
  | "invalid-frontmatter"
  | "duplicate-id"
  | "too-large"
  | "too-deep";

export interface Diagnostic {
  code: DiagnosticCode;
  path: string;
  target?: string;
  message: string;
}

export interface SkillRecord {
  id: string;
  dirName: string;
  name: string;
  description: string;
  version?: string;
  root: string;
  rootPath: string;
  baseDir: string;
  realBaseDir: string;
  skillPath: string;
  realSkillPath: string;
  sizeBytes: number;
  domain: string;
  manualOnly: boolean;
  category?: string;
  keywords: string[];
  aliases: string[];
  tags: string[];
  triggers: string[];
  derivedKeywords: string[];
  derivedAliases: string[];
  fileStamp: string;
  linkRealpath?: string;
}

export interface SearchHit {
  id: string;
  name: string;
  description: string;
  path: string;
  realPath?: string;
  domain: string;
  sizeBytes: number;
  score: number;
  manualOnly?: boolean;
}

/** A hint hit keeps a short summary and always exposes how much of the query the skill covered. */
export interface HintHit {
  id: string;
  name: string;
  summary: string;
  path: string;
  realPath?: string;
  domain: string;
  sizeBytes: number;
  score: number;
  manualOnly?: boolean;
  coverage: number;
}

export interface SearchResponse {
  totalIndexed: number;
  returned: number;
  results: SearchHit[];
  domains?: Array<{ name: string; count: number; sampleIds: string[] }>;
}

export interface SkillLocation {
  id: string;
  name: string;
  version?: string;
  description: string;
  path: string;
  baseDir: string;
  realPath?: string;
  realBaseDir?: string;
  sizeBytes: number;
  topLevelDirs: string[];
  domain: string;
  manualOnly?: boolean;
  root: string;
}

export interface StatusReport {
  entries: number;
  scanned: number;
  indexed: number;
  excluded: number;
  symlinks: number;
  broken: number;
  conflicts: string[];
  diagnostics: Diagnostic[];
  indexMs: number;
}

export interface ListEntry {
  id: string;
  root: string;
  domain: string;
  path: string;
  realPath?: string;
  excluded: boolean;
}

export interface ListResponse {
  total: number;
  returned: number;
  skills: ListEntry[];
}

export interface SearchOptions {
  limit?: number;
  root?: string;
}

export interface ListOptions {
  root?: string;
  domain?: string;
  includeExcluded?: boolean;
}

export interface HintOptions {
  limit?: number;
}
