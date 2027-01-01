import { appendFileSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/u;
const required = ['Non-business baseline guards', 'Cloudflare typecheck and unit tests', 'Collector typecheck and unit tests'];
const allowedMissing = new Set(['artifactSha256', 'workerVersionId', 'deploymentId']);
export function validateReuseEvidence({ metadata, currentTreeSha, mainParentSha, prHeadSha, runHeadSha, runId, prNumber, testedCommit }) {
  if (!metadata || !testedCommit || ![currentTreeSha, mainParentSha, prHeadSha, runHeadSha, metadata.gitCommit].every(s => typeof s === 'string' && SHA.test(s))) return false;
  if (!Array.isArray(metadata.missingEvidence) || !metadata.missingEvidence.every(x => allowedMissing.has(x))) return false;
  return metadata.schemaVersion === 3 && metadata.environment === 'ci' &&
    metadata.gitTreeSha === currentTreeSha && testedCommit.sha === metadata.gitCommit &&
    testedCommit.tree?.sha === currentTreeSha && testedCommit.parents?.length === 2 &&
    testedCommit.parents[0]?.sha === mainParentSha && testedCommit.parents[1]?.sha === prHeadSha &&
    runHeadSha === prHeadSha && String(metadata.actionsRunId) === String(runId) &&
    [String(prNumber) + '/merge', 'refs/pull/' + prNumber + '/merge'].includes(metadata.gitRef);
}

export function hasCIChanges(paths) {
  return paths.some(p => /^(?:\.github\/|scripts\/|cloudflare\/scripts\/|tests\/|AGENTS\.md$|package(?:-lock)?\.json$|cloudflare\/package(?:-lock)?\.json$|(?:cloudflare\/)?tsconfig[^/]*\.json$)/u.test(p));
}
export function isMatchedPR(pr, repo, sha) {
  return !!(pr && pr.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main' && pr.base?.repo?.full_name === repo && pr.head?.repo?.full_name === repo && SHA.test(pr.head?.sha ?? ''));
}
export function selectLatestRun(runs, pr, repo) {
  const matching = runs.filter(r => r.event === 'pull_request' && r.path?.split('@')[0] === '.github/workflows/baseline-guard.yml' &&
    r.repository?.full_name === repo && r.head_repository?.full_name === repo && r.head_sha === pr.head.sha &&
    r.head_branch === pr.head.ref && Array.isArray(r.pull_requests) &&
    // GitHub can return an empty run.pull_requests for same-repo App runs.
    // The exact PR merge ref + tested commit parents/tree are mandatory below.
    (r.pull_requests.length === 0 || r.pull_requests.some(p => p.number === pr.number)));
  const latest = matching.sort((a,b) => b.id-a.id)[0];
  return latest?.status === 'completed' && latest.conclusion === 'success' && latest.run_attempt === 1 ? latest : undefined;
}
export function jobsPassed(jobs) {
  return Array.isArray(jobs) && jobs.length >= 3 && jobs.every(j => j.status === 'completed' && j.conclusion === 'success') &&
    required.every(name => jobs.filter(j => j.name === name).length === 1);
}

const git = (...args) => execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
const emit = (reusable, reason, runId='') => {
  console.log('Same-tree test reuse: '+(reusable?'enabled':'disabled')+' ('+reason+')'+(runId?'; source run '+runId:''));
  if(process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,'reusable='+reusable+'\nsource_run_id='+runId+'\n');
};
async function main() {
  if(process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF_NAME !== 'main') return emit(false,'not a main push');
  const token=process.env.GITHUB_TOKEN; const repo=process.env.GITHUB_REPOSITORY; const sha=process.env.GITHUB_SHA;
  if(!token || !/^[\w.-]+\/[\w.-]+$/u.test(repo??'') || !SHA.test(sha??'')) return emit(false,'missing read-only GitHub context');
  const root='https://api.github.com/repos/'+repo;
  const headers={accept:'application/vnd.github+json',authorization:'Bearer '+token,'x-github-api-version':'2022-11-28'};
  const api=async p=>{const r=await fetch(root+p,{headers,signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('API failure');return r.json()};
  try{
    if(git('rev-parse','HEAD')!==sha) return emit(false,'checkout not bound to main SHA');
    const currentTreeSha=git('rev-parse',sha+'^{tree}'); const mainParentSha=git('rev-parse',sha+'^1');
    const changed=git('diff','--name-only','-z',mainParentSha,sha).split('\0').filter(Boolean);
    if(changed.length===0 || hasCIChanges(changed)) return emit(false,'CI or validation changed; run full tests');
    const pulls=await api('/commits/'+sha+'/pulls?per_page=100');
    const prs=pulls.filter(pr=>isMatchedPR(pr,repo,sha));
    if(prs.length!==1)return emit(false,'no unique exact same-repository merged PR');
    const pr=prs[0]; const runs=await api('/actions/workflows/baseline-guard.yml/runs?event=pull_request&head_sha='+pr.head.sha+'&per_page=100');
    const run=selectLatestRun(runs.workflow_runs??[],pr,repo);
    if(!run || !Number.isSafeInteger(run.id))return emit(false,'latest matching official PR run not successful');
    const jobs=await api('/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100');
    if(jobs.total_count!==jobs.jobs?.length || !jobsPassed(jobs.jobs))return emit(false,'official required jobs not all successful');
    const artifacts=await api('/actions/runs/'+run.id+'/artifacts?per_page=100');
    const candidates=(artifacts.artifacts??[]).filter(a=>a.name==='lottery-data-center-build-metadata-'+run.id && a.expired===false && Number.isSafeInteger(a.id) && a.size_in_bytes>0 && a.size_in_bytes<65536);
    if(candidates.length!==1)return emit(false,'CI metadata artifact unavailable');
    const download=await fetch(root+'/actions/artifacts/'+candidates[0].id+'/zip',{headers,redirect:'manual',signal:AbortSignal.timeout(15000)});
    const location=download.headers.get('location');
    let zipResponse=download;
    if(download.status>=300 && download.status<400){
      if(!location || new URL(location).protocol!=='https:')return emit(false,'invalid artifact redirect');
      zipResponse=await fetch(location,{redirect:'error',signal:AbortSignal.timeout(15000)});
    }
    if(!zipResponse.ok)return emit(false,'artifact fetch failed');
    const zip=Buffer.from(await zipResponse.arrayBuffer());if(zip.length>65536)return emit(false,'unexpected metadata artifact size');
    const dir=mkdtempSync(join(tmpdir(),'ldc-ci-metadata-'));const file=join(dir,'metadata.zip');
    let metadata;
    try{
      writeFileSync(file,zip);
      metadata=JSON.parse(execFileSync('unzip',['-p',file,'lottery-data-center-build-metadata.json'],{encoding:'utf8',maxBuffer:65536,stdio:['ignore','pipe','ignore']}));
    }finally{try{unlinkSync(file)}catch{};try{rmdirSync(dir)}catch{}}
    if(!SHA.test(metadata?.gitCommit??''))return emit(false,'invalid tested commit');
    const testedCommit=await api('/git/commits/'+metadata.gitCommit);
    if(!validateReuseEvidence({metadata,currentTreeSha,mainParentSha,prHeadSha:pr.head.sha,runHeadSha:run.head_sha,runId:run.id,prNumber:pr.number,testedCommit})) return emit(false,'actual PR tested tree or parent binding mismatch');
    emit(true,'official successful PR actual tested tree and exact parents match',run.id);
  }catch{emit(false,'GitHub/API/artifact evidence unavailable')}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
