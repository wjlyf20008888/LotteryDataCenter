// Collector identities include the attempt, while GitHub uses separate URL segments.
export function buildGithubRunUrl(owner: string, repo: string, runId: string): string | null {
  if (!owner || !repo) return null;
  const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(runId);
  if (!match) return null;
  const attempt = match[2] ? `/attempts/${match[2]}` : '';
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${match[1]}${attempt}`;
}

// Older dispatches stored the combined identity in the run URL. Keep the stored
// value intact and repair only the GitHub Actions URL returned to the admin UI.
export function normalizeStoredGithubRunUrl(value: string | null): string | null {
  if (!value) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password) return value;
    const match = /^(\/[^/]+\/[^/]+\/actions\/runs\/)([1-9]\d*)-([1-9]\d*)\/?$/.exec(url.pathname);
    if (!match) return value;
    url.pathname = `${match[1]}${match[2]}/attempts/${match[3]}`;
    return url.toString();
  } catch {
    return value;
  }
}
