import assert from 'node:assert/strict';
import test from 'node:test';
import { validateReuseEvidence, isMatchedPR, selectLatestRun, jobsPassed, hasCIChanges } from './ci-reuse-main.mjs';
const head='1'.repeat(40), parent='2'.repeat(40), tested='3'.repeat(40), tree='4'.repeat(40), main='5'.repeat(40), other='6'.repeat(40);
const repo='wjlyf20008888/LotteryDataCenter';
const metadata={schemaVersion:3,gitCommit:tested,gitTreeSha:tree,actionsRunId:'42',environment:'ci',gitRef:'50/merge',missingEvidence:['artifactSha256','workerVersionId','deploymentId']};
const valid={metadata,currentTreeSha:tree,mainParentSha:parent,prHeadSha:head,runHeadSha:head,runId:42,prNumber:50,testedCommit:{sha:tested,tree:{sha:tree},parents:[{sha:parent},{sha:head}]}};
test('different synthetic merge and squash SHA with identical tree and exact parents can reuse',()=> {
 assert.notEqual(tested,main);assert.equal(validateReuseEvidence(valid),true);
 assert.equal(validateReuseEvidence({...valid,metadata:{...metadata,gitRef:'refs/pull/50/merge'}}),true);
 for(const bad of [{currentTreeSha:other},{runHeadSha:other},{mainParentSha:other},{runId:41},{prNumber:51},{testedCommit:{...valid.testedCommit,sha:main}},{metadata:{...metadata,missingEvidence:['unknown']}},{metadata:{...metadata,gitCommit:head}}])assert.equal(validateReuseEvidence({...valid,...bad}),false);
});
test('exact PR and latest successful first-attempt official run required',()=>{
 const pr={number:50,merged_at:'date',merge_commit_sha:main,base:{ref:'main',repo:{full_name:repo}},head:{sha:head,ref:'codex/example',repo:{full_name:repo}}};
 assert.equal(isMatchedPR(pr,repo,main),true);assert.equal(isMatchedPR({...pr,head:{...pr.head,repo:{full_name:'fork/example'}}},repo,main),false);
 const run={id:42,run_attempt:1,status:'completed',conclusion:'success',event:'pull_request',path:'.github/workflows/baseline-guard.yml',repository:{full_name:repo},head_repository:{full_name:repo},head_sha:head,head_branch:'codex/example',pull_requests:[{number:50}]};
 assert.equal(selectLatestRun([run],pr,repo)?.id,42);
 assert.equal(selectLatestRun([{...run,pull_requests:[]}],pr,repo)?.id,42);
 assert.equal(selectLatestRun([{...run,head_branch:'other'}],pr,repo),undefined);
 assert.equal(selectLatestRun([{...run,pull_requests:[{number:99}]}],pr,repo),undefined);
 assert.equal(selectLatestRun([run,{...run,id:43,conclusion:'failure'}],pr,repo),undefined);
 assert.equal(selectLatestRun([{...run,run_attempt:2}],pr,repo),undefined);
 assert.equal(selectLatestRun([{...run,head_sha:other}],pr,repo),undefined);
});
test('CI and validation edits cannot reuse; all actual official jobs must succeed',()=>{
 assert.equal(hasCIChanges(['.github/workflows/baseline-guard.yml']),true);assert.equal(hasCIChanges(['scripts/ci-reuse-main.mjs']),true);assert.equal(hasCIChanges(['cloudflare/src/admin-labels.ts']),false);
 const jobs=['Non-business baseline guards','Cloudflare typecheck and unit tests','Collector typecheck and unit tests'].map(name=>({name,status:'completed',conclusion:'success'}));
 assert.equal(jobsPassed(jobs),true);assert.equal(jobsPassed(jobs.slice(0,2)),false);assert.equal(jobsPassed([jobs[0],jobs[1],{...jobs[2],conclusion:'failure'}]),false);
});
