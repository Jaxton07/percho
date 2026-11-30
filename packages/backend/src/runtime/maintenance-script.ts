import { compareRuntimeReleaseIds, REMOTE_PROTOCOL_VERSION } from "@percho/shared";

// Keep the install lock across the selected entry's startup and its ready response.
export const START_SCRIPT = `
// START_LOCKED_RUNTIME
const fs=require('node:fs/promises'),C=require('node:fs').constants,path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const compare=${compareRuntimeReleaseIds.toString()};
const {releaseId,identity,artifact}=JSON.parse(process.argv[1]);let lock,owner;
async function privateDir(p){const s=await fs.lstat(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('Unsafe private runtime directory');}
async function acquire(name){const f=await fs.open(name,C.O_CREAT|C.O_RDWR|C.O_NOFOLLOW,0o600);try{const s=await f.stat();if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('Unsafe lock');await new Promise((resolve,reject)=>{const c=cp.spawn('flock',['-n','-E','75','3'],{stdio:['ignore','ignore','ignore',f.fd]});c.once('error',reject);c.once('exit',code=>code===0?resolve():reject(Error('INSTALL_BUSY: Runtime or installer owns the target')));});return f;}catch(e){await f.close();throw e;}}
(async()=>{
 compare(releaseId,releaseId);
 const home=await fs.realpath(os.homedir()),rawRoot=path.join(home,'.percho');await privateDir(rawRoot);const root=await fs.realpath(rawRoot);
 for(const name of ['run','staging','releases'])await privateDir(path.join(root,name));
 await privateDir(path.join(root,'releases',releaseId));
 lock=await acquire(path.join(root,'run/install.lock'));owner=await acquire(path.join(root,'run/owner.lock'));
 const rawAgent=path.join(root,'agent');let agentDir;try{agentDir=await fs.realpath(rawAgent);}catch(e){if(e.code!=='ENOENT')throw e;agentDir=rawAgent;}
 let environmentId;try{environmentId=JSON.parse(await fs.readFile(path.join(agentDir,'environment.json'),'utf8')).environmentId;}catch(e){if(e.code!=='ENOENT')throw e;}
 if(process.getuid()!==identity.uid||home!==identity.home||agentDir!==identity.agentDir||environmentId!==identity.environmentId)throw Error('Remote identity changed before startup');
 const installed=JSON.parse(await fs.readFile(path.join(root,'installed.json'),'utf8'));
 if(compare(installed.releaseId,releaseId)>0)throw Error('NEWER_RUNTIME: Installed runtime is newer than target');
 if(installed.releaseId!==releaseId)throw Error('Installed runtime selection changed before startup');
 const destination=path.join(root,'releases',releaseId);await privateDir(destination);
 const receipt=JSON.parse(await fs.readFile(path.join(destination,'installation.json'),'utf8'));
 if(receipt.releaseId!==releaseId||receipt.arch!==process.arch||!(/^[a-f0-9]{64}$/).test(receipt.sha256)||installed.arch!==receipt.arch||installed.sha256!==receipt.sha256)throw Error('Installed runtime receipt differs from selected content');
 if(artifact&&(artifact.releaseId!==releaseId||artifact.arch!==receipt.arch||artifact.sha256!==receipt.sha256||!Number.isSafeInteger(artifact.bytes)||artifact.bytes<1||!Number.isSafeInteger(artifact.protocol)))throw Error('Installed runtime receipt differs from expected content');
 const checked=JSON.parse(await new Promise((resolve,reject)=>cp.execFile(process.execPath,[path.join(destination,'entry.mjs'),'check'],{timeout:90000,maxBuffer:1048576},(e,out)=>e?reject(e):resolve(out))));
 if(!checked.ok||checked.releaseId!==releaseId||checked.arch!==receipt.arch||checked.protocol!==(artifact?.protocol??${REMOTE_PROTOCOL_VERSION}))throw Error('Candidate release check failed');
 await owner.close();owner=undefined;
 const child=cp.spawn(process.execPath,[path.join(root,'releases',releaseId,'entry.mjs'),'start'],{stdio:['ignore','inherit','inherit',lock.fd]});
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve(code??(signal?1:0)));});
 if(code!==0)throw Error('Runtime start failed');
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{const results=await Promise.allSettled([...(owner?[owner.close()]:[]),...(lock?[lock.close()]:[])]);for(const result of results)if(result.status==='rejected')console.error('Cleanup warning: '+result.reason);});
`;

// Runs on the remote host; inspect never creates files, select holds both existing locks.
export const MAINTENANCE_SCRIPT = `
const fs=require('node:fs/promises'),C=require('node:fs').constants,path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const compare=${compareRuntimeReleaseIds.toString()};
const {metadata,identity,select}=JSON.parse(process.argv[1]);
let lock,owner,staging;
async function privateDir(p){const s=await fs.lstat(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('Unsafe private runtime directory');}
async function acquire(name){const f=await fs.open(name,C.O_CREAT|C.O_RDWR|C.O_NOFOLLOW,0o600);const s=await f.stat();if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('Unsafe lock');await new Promise((resolve,reject)=>{const c=cp.spawn('flock',['-n','-E','75','3'],{stdio:['ignore','ignore','ignore',f.fd]});c.once('error',reject);c.once('exit',code=>code===0?resolve():reject(Error('INSTALL_BUSY: Runtime or installer owns the target')));});return f;}
async function execute(file,args){return new Promise((resolve,reject)=>cp.execFile(file,args,{timeout:90000,maxBuffer:1048576},(e,out)=>e?reject(e):resolve(out)));}
(async()=>{
 compare(metadata.releaseId,metadata.releaseId);
 if(metadata.arch!==process.arch||!(/^[a-f0-9]{64}$/).test(metadata.sha256))throw Error('Invalid artifact metadata');
 const home=await fs.realpath(os.homedir()),root=path.join(home,'.percho');
 let realRoot;try{await privateDir(root);realRoot=await fs.realpath(root);}catch(e){if(e.code==='ENOENT'){console.log(JSON.stringify({found:false}));return;}throw e;}
 try{await privateDir(path.join(realRoot,'releases'));}catch(e){if(e.code==='ENOENT'){console.log(JSON.stringify({found:false}));return;}throw e;}
 const destination=path.join(realRoot,'releases',metadata.releaseId);
 try{await privateDir(destination);}catch(e){if(e.code==='ENOENT'){console.log(JSON.stringify({found:false}));return;}throw e;}
 if(select)for(const name of ['run','staging'])await privateDir(path.join(realRoot,name));
 const agent=path.join(realRoot,'agent');let agentDir;try{agentDir=await fs.realpath(agent);}catch(e){if(e.code!=='ENOENT')throw e;agentDir=agent;}
 let environmentId;try{environmentId=JSON.parse(await fs.readFile(path.join(agentDir,'environment.json'),'utf8')).environmentId;}catch(e){if(e.code!=='ENOENT')throw e;}
 if(select){lock=await acquire(path.join(realRoot,'run/install.lock'));owner=await acquire(path.join(realRoot,'run/owner.lock'));}
 let lockedAgent;try{lockedAgent=await fs.realpath(agent);}catch(e){if(e.code!=='ENOENT')throw e;lockedAgent=agent;}
 let lockedEnvironment;try{lockedEnvironment=JSON.parse(await fs.readFile(path.join(lockedAgent,'environment.json'),'utf8')).environmentId;}catch(e){if(e.code!=='ENOENT')throw e;}
 if(process.getuid()!==identity.uid||home!==identity.home||agentDir!==identity.agentDir||environmentId!==identity.environmentId||lockedAgent!==identity.agentDir||lockedEnvironment!==identity.environmentId)throw Error('Remote identity changed');
 let receipt;try{await privateDir(destination);receipt=JSON.parse(await fs.readFile(path.join(destination,'installation.json'),'utf8'));}catch(e){if(e.code==='ENOENT'){try{await fs.lstat(destination);}catch(missing){if(missing.code==='ENOENT'){console.log(JSON.stringify({found:false}));return;}throw missing;}throw Error('Installed release receipt missing');}throw e;}
 if(receipt.releaseId!==metadata.releaseId||receipt.arch!==metadata.arch||receipt.sha256!==metadata.sha256)throw Error('Installed release has different content');
 const checked=JSON.parse(await execute(process.execPath,[path.join(destination,'entry.mjs'),'check']));
 if(!checked.ok||checked.releaseId!==metadata.releaseId||checked.arch!==metadata.arch||checked.protocol!==metadata.protocol)throw Error('Candidate release check failed');
 if(select){
  let installed;try{installed=JSON.parse(await fs.readFile(path.join(realRoot,'installed.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  if(installed){const order=compare(installed.releaseId,metadata.releaseId);if(order>0)throw Error('NEWER_RUNTIME: Installed runtime is newer than target');if(order===0&&installed.releaseId!==metadata.releaseId)throw Error('Incompatible runtime release identity with equal version precedence');}
  staging=await fs.mkdtemp(path.join(realRoot,'staging/select-'));await fs.writeFile(path.join(staging,'installed.json'),JSON.stringify(receipt),{flag:'wx',mode:0o600});await fs.rename(path.join(staging,'installed.json'),path.join(realRoot,'installed.json'));
 }
 console.log(JSON.stringify({found:true}));
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{const results=await Promise.allSettled([...(staging?[fs.rm(staging,{recursive:true,force:true})]:[]),...(owner?[owner.close()]:[]),...(lock?[lock.close()]:[])]);for(const result of results)if(result.status==='rejected')console.error('Cleanup warning: '+result.reason);});
`;
