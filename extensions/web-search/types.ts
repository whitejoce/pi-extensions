export interface SearchResult {
  /** Legacy history metadata from the retired single-call multi-source renderer. */
  providers?: string[];
  /** Legacy history metadata from the retired single-call multi-source renderer. */
  sources?: { provider: string; rerank_score: number | null; authority: number | null }[];
  rerank_score: number | null;
  authority: number | null;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  /** True when the adapter shortened the supplied summary. */
  summary_truncated?: boolean;
  site_name: string | null;
  date: string | null;
}

export interface FetchResult {
  title: string;
  content: string;
  /** Adapter-normalized content; legacy render helpers still accept unmarked input. */
  normalized?: true;
}

export interface SearchDetails {
  /** Legacy history metadata; new searches expose one `provider`. */
  providers?: string[];
  errors?: { provider: string; status: number; error: string }[];
  provider?: string;
  providerLabel?: string;
  providerDriver?: string;
  query: string;
  count: number;
  results: SearchResult[];
  /** 1-based index of the first result with the same page identity; 0 if unique. */
  mirrors: number[];
  ms: number;
  cached: boolean;
  costCny: number | null;
}

export type XSearchCitation = {
  title: string;
  url: string;
};

export interface XSearchDetails {
  provider: string;
  query: string;
  summary: string;
  citations: XSearchCitation[];
  ms: number;
  cached: boolean;
  costCny: number | null;
}
