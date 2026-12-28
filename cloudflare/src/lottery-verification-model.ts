export type DrawStatus = 'confirmed' | 'not_drawn' | 'invalid' | 'unknown';

export type DrawScope = 'front_six' | 'seventh' | 'all_7';

export type CollectionTiming = 'pre_draw' | 'post_draw' | 'unknown';

export type RecordStatus = 'prediction' | 'observed' | 'gap';

export type MissingKind = 'source_omission' | 'not_collected' | 'collection_failure' | 'not_drawn';

export type CheckStatus =
  | 'not_applicable'
  | 'verified_hit'
  | 'verified_miss'
  | 'pending_verification'
  | 'conflict';

export interface DrawRecord {
  issueKey: string;
  issueNo: number;
  issueYear?: number;
  drawDate?: string;
  drawStatus: DrawStatus;
  orderedNumbers: number[];
  frontSix?: number[];
  specialNumber?: number;
  /** True only when the source explicitly identifies the first six and seventh. */
  positioned: boolean;
  /** False when the issue identity cannot be tied to a reliable year/date source. */
  identityReliable: boolean;
}
export interface PredictionRecord {
  issueKey?: string;
  issueNo: number;
  issueYear?: number;
  numbers: number[];
  direction: '正选' | '排除' | '不中' | '待核';
  drawScope: DrawScope;
  gameplay?: string;
  subPlay?: string;
  recordStatus: RecordStatus;
  missingKind?: MissingKind;
  conflict?: boolean;
  currentPrediction?: boolean;
  requiredHitCount?: number;
  selectionCount?: number;
  collectionTiming?: CollectionTiming;
}

export interface VerificationResult {
  issueKey?: string;
  issueNo: number;
  checkStatus: CheckStatus;
  drawStatus: DrawStatus;
  drawScope: DrawScope;
  hitCount?: number;
  expectedHitCount?: number;
  checkedNumbers: number[];
  verificationReason: string;
  collectionTiming: CollectionTiming;
  postDrawCollected: boolean;
  eligibleForRate: boolean;
}

export interface HistoryStats {
  sampleCount: number;
  hitCount: number;
  missCount: number;
  pendingCount: number;
  conflictCount: number;
  postDrawCount: number;
  notApplicableCount: number;
  notDrawnCount: number;
  invalidDrawCount: number;
  unknownDrawCount: number;
  hitRate: number | null;
}
