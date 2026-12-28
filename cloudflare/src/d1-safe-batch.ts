/** Maximum number of bound parameters in a single D1 SQL statement. */
export const D1_MAX_PARAMS = 100;

/** Conservative statement count per batch. The parameter limit applies per statement. */
export const D1_SAFE_BATCH_SIZE = 90;

export interface D1ParameterChunkOptions {
  /** Parameters shared by the entire statement, outside the repeated rows. */
  fixedParams?: number;
  /** Number of parameters contributed by each row or item. */
  paramsPerRow: number;
  /** Optional lower limit for a statement, never greater than D1_MAX_PARAMS. */
  maxParams?: number;
}

/**
 * Split rows so that fixedParams + rowsInChunk * paramsPerRow <= maxParams.
 * Invalid configurations throw even for an empty input.
 */
export function safeParameterChunks<T>(
  rows: readonly T[],
  { fixedParams = 0, paramsPerRow, maxParams = D1_MAX_PARAMS }: D1ParameterChunkOptions,
): T[][] {
  if (!Number.isSafeInteger(maxParams) || maxParams < 1 || maxParams > D1_MAX_PARAMS) {
    throw new RangeError(`maxParams must be an integer between 1 and ${D1_MAX_PARAMS}`);
  }
  if (!Number.isSafeInteger(fixedParams) || fixedParams < 0 || fixedParams >= maxParams) {
    throw new RangeError('fixedParams must be a nonnegative integer less than maxParams');
  }
  if (!Number.isSafeInteger(paramsPerRow) || paramsPerRow < 1 || paramsPerRow > maxParams - fixedParams) {
    throw new RangeError('paramsPerRow must be a positive integer that fits with fixedParams');
  }
  const size = Math.floor((maxParams - fixedParams) / paramsPerRow);
  const chunks: T[][] = [];
  for (let offset = 0; offset < rows.length; offset += size) {
    chunks.push(rows.slice(offset, offset + size));
  }
  return chunks;
}

/** Prepare and bind a statement with an explicit, checked parameter list. */
export function prepareD1BoundStatement(
  db: Pick<D1Database, 'prepare'>,
  sql: string,
  params: readonly unknown[] = [],
): D1PreparedStatement {
  if (params.length > D1_MAX_PARAMS) {
    throw new RangeError(`D1 statements support at most ${D1_MAX_PARAMS} bound parameters`);
  }
  const statement = db.prepare(sql);
  return params.length ? statement.bind(...params) : statement;
}

/**
 * Execute prepared statements in order, one batch at a time. Each D1 batch is
 * atomic on its own. Earlier batches may have committed if a later one fails.
 * Bound statements are opaque, so use prepareD1BoundStatement or
 * safeParameterChunks to keep each statement within the parameter limit.
 */
export async function runD1SafeBatch<T = unknown>(
  db: Pick<D1Database, 'batch'>,
  statements: readonly D1PreparedStatement[],
  batchSize = D1_SAFE_BATCH_SIZE,
): Promise<D1Result<T>[]> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new RangeError('batchSize must be an integer between 1 and 100');
  }
  const results: D1Result<T>[] = [];
  for (let offset = 0; offset < statements.length; offset += batchSize) {
    results.push(...await db.batch<T>(statements.slice(offset, offset + batchSize)));
  }
  return results;
}