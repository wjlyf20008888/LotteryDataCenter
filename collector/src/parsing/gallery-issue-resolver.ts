import { resolveLatestIssue } from '../current-issue.js';

export type GalleryIssueReason = 'accepted' | 'missing-current-issue' | 'unknown-page-issue' | 'unknown-image-issue' | 'issue-mismatch';

export interface GalleryIssueDecision {
  accepted: boolean;
  pending: boolean;
  reason: GalleryIssueReason;
  pageIssue?: number;
  imageIssue?: number;
}

/** Uses visible page/image text only; URL paths, file names and dates are not evidence. */
export function resolveGalleryIssue(options: {
  currentIssue?: number;
  pageText?: string;
  imageText?: string;
  requireImageIssue?: boolean;
}): GalleryIssueDecision {
  if (options.currentIssue === undefined) return { accepted: false, pending: true, reason: 'missing-current-issue' };
  const pageIssue = resolveLatestIssue(options.pageText);
  if (pageIssue === undefined) return { accepted: false, pending: true, reason: 'unknown-page-issue' };
  if (pageIssue !== options.currentIssue) return { accepted: false, pending: false, reason: 'issue-mismatch', pageIssue };
  const imageIssue = resolveLatestIssue(options.imageText);
  if (imageIssue === undefined && (options.requireImageIssue ?? true)) return { accepted: false, pending: true, reason: 'unknown-image-issue', pageIssue };
  if (imageIssue !== undefined && imageIssue !== options.currentIssue) return { accepted: false, pending: false, reason: 'issue-mismatch', pageIssue, imageIssue };
  return { accepted: true, pending: false, reason: 'accepted', pageIssue, imageIssue };
}
