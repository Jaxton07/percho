import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { INSTALL_SCRIPT } from "../src/runtime/install-script";
import { MAINTENANCE_SCRIPT, START_SCRIPT } from "../src/runtime/maintenance-script";

// Docker is opt-in: it supplies Linux flock while keeping the fake home entirely inside the container.
it.skipIf(process.env.PERCHO_TEST_DOCKER !== "1")(
	"enforces selection and startup locks in real processes",
	() => {
		const harness = String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict');
const [maintenance,start,install]=JSON.parse(process.argv[1]);
(async()=>{
 const home='/test-home';process.env.HOME=home;const root=path.join(home,'.percho');
 for(const p of [home,root,...['run','staging','releases','agent'].map(n=>path.join(root,n)),path.join(root,'releases','v1.0.0')])await fs.mkdir(p,{mode:0o700});
 const metadata={releaseId:'v1.0.0',arch:process.arch,bytes:1,sha256:'a'.repeat(64),protocol:3};
 const identity={uid:process.getuid(),home,agentDir:path.join(root,'agent')};
 const receipt={releaseId:metadata.releaseId,arch:metadata.arch,sha256:metadata.sha256};
 await fs.writeFile(path.join(root,'releases/v1.0.0/installation.json'),JSON.stringify(receipt));
 await fs.writeFile(path.join(root,'releases/v1.0.0/entry.mjs'),"import fs from 'node:fs'; if(process.argv[2]==='check')console.log(JSON.stringify({ok:true,releaseId:'v1.0.0',arch:process.arch,protocol:3}));else if(process.env.HOLD_START){console.log('READY');const timer=setInterval(()=>{if(fs.existsSync('/test-home/go')){clearInterval(timer);console.log(JSON.stringify({started:true}));}},10);}else console.log(JSON.stringify({started:true}));");
 const run=(script,input)=>cp.spawnSync(process.execPath,['-e',script,JSON.stringify(input)],{encoding:'utf8',env:process.env});
 const inspect=()=>run(maintenance,{identity,metadata,select:false});
 const select=()=>run(maintenance,{identity,metadata,select:true});
 const startup=(artifact)=>run(start,{identity,releaseId:'v1.0.0',artifact});
 assert.equal(JSON.parse(inspect().stdout).found,true);
 let result=run(maintenance,{identity,metadata:{...metadata,sha256:'b'.repeat(64)},select:false});assert.notEqual(result.status,0);assert.match(result.stderr,/different content/);
 result=run(maintenance,{identity:{...identity,uid:identity.uid+1},metadata,select:true});assert.notEqual(result.status,0);assert.match(result.stderr,/identity changed/);
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify({releaseId:'v2.0.0'}));
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/NEWER_RUNTIME/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/NEWER_RUNTIME/);
 const samePriority={releaseId:'v1.0.0+private',arch:metadata.arch,sha256:metadata.sha256};
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify(samePriority));
 result=select();const selectSamePriority={status:result.status,installed:JSON.parse(await fs.readFile(path.join(root,'installed.json'),'utf8'))};
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify({releaseId:'v0.9.0'}));
 const holder=cp.spawn('flock',['-x',path.join(root,'run/owner.lock'),'sh','-c','echo READY; read x'],{stdio:['pipe','pipe','pipe']});
 await new Promise((resolve,reject)=>{holder.stdout.once('data',resolve);holder.once('error',reject);});
 assert.equal(JSON.parse(inspect().stdout).found,true);
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 holder.stdin.end('done\n');await new Promise(resolve=>holder.once('close',resolve));
 result=select();assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).found,true);
 result=startup({...metadata,sha256:'b'.repeat(64)});assert.notEqual(result.status,0);assert.match(result.stderr,/content|receipt/i);
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify({...receipt,sha256:'b'.repeat(64)}));
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/content|receipt/i);
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify(receipt));
 const entryPath=path.join(root,'releases/v1.0.0/entry.mjs'),entry=await fs.readFile(entryPath,'utf8');
 await fs.writeFile(entryPath,"console.log(JSON.stringify({ok:false}))");
 result=startup(metadata);assert.notEqual(result.status,0);assert.match(result.stderr,/check/i);
 await fs.writeFile(entryPath,entry);
 result=startup(metadata);assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).started,true);
 const failingClose="const p=require('node:fs/promises'),open=p.open;p.open=async(...a)=>{const f=await open(...a);if(String(a[0]).endsWith('/owner.lock'))f.close=async()=>{throw Error('owner close failure')};return f};process.stdin.resume();";
 const failing=cp.spawn(process.execPath,['-e',failingClose+start,JSON.stringify({identity,releaseId:'v1.0.0',artifact:metadata})],{env:process.env,stdio:['pipe','pipe','pipe']});
 await new Promise((resolve,reject)=>{let text='';failing.stderr.on('data',chunk=>{text+=chunk;if(text.includes('Cleanup warning'))resolve();});failing.once('error',reject);});
 result=cp.spawnSync('flock',['-n',path.join(root,'run/install.lock'),'true'],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
 failing.stdin.end();assert.notEqual(await new Promise(resolve=>failing.once('close',resolve)),0);
 const starting=cp.spawn(process.execPath,['-e',start,JSON.stringify({identity,releaseId:'v1.0.0'})],{env:{...process.env,HOLD_START:'1'},stdio:['ignore','pipe','pipe']});
 await new Promise((resolve,reject)=>{starting.stdout.once('data',resolve);starting.once('error',reject);});
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 await fs.writeFile(path.join(home,'go'),'');assert.equal(await new Promise(resolve=>starting.once('close',resolve)),0);
 const patchedSelect="require('node:fs/promises').rm=async()=>{throw Error('cleanup failure')};process.stdin.resume();"+maintenance;
 const selecting=cp.spawn(process.execPath,['-e',patchedSelect,JSON.stringify({identity,metadata,select:true})],{env:process.env,stdio:['pipe','pipe','pipe']});
 await new Promise((resolve,reject)=>{selecting.stderr.once('data',resolve);selecting.once('error',reject);});
 result=select();assert.equal(result.status,0,result.stderr);
 selecting.stdin.end();assert.equal(await new Promise(resolve=>selecting.once('close',resolve)),0);
 const source=path.join(home,'archive-source');await fs.mkdir(source,{mode:0o700});await fs.writeFile(path.join(source,'entry.mjs'),entry);
 const archive=path.join(home,'archive.tar.gz');result=cp.spawnSync('tar',['--format=ustar','-czf',archive,'-C',source,'.'],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
 const bytes=await fs.readFile(archive),sha256=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
 const installMeta={...metadata,bytes:bytes.length,sha256,identity},installReceipt={releaseId:metadata.releaseId,arch:metadata.arch,sha256};
 await fs.writeFile(path.join(root,'releases/v1.0.0/installation.json'),JSON.stringify(installReceipt));
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify(samePriority));
 result=cp.spawnSync(process.execPath,['-e',install,JSON.stringify(installMeta)],{env:process.env,input:bytes,encoding:'utf8'});
 const installSamePriority={status:result.status,installed:JSON.parse(await fs.readFile(path.join(root,'installed.json'),'utf8'))};
 assert.deepEqual({selectRejected:selectSamePriority.status!==0,selectPreserved:JSON.stringify(selectSamePriority.installed)===JSON.stringify(samePriority),installRejected:installSamePriority.status!==0,installPreserved:JSON.stringify(installSamePriority.installed)===JSON.stringify(samePriority)},{selectRejected:true,selectPreserved:true,installRejected:true,installPreserved:true});
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify(installReceipt));await fs.writeFile(path.join(root,'releases/v1.0.0/installation.json'),JSON.stringify(installReceipt));
 await fs.unlink(path.join(root,'releases/v1.0.0/installation.json'));
 result=cp.spawnSync(process.execPath,['-e',install,JSON.stringify(installMeta)],{env:process.env,input:bytes,encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/ENOENT/);
 await fs.writeFile(path.join(root,'releases/v1.0.0/installation.json'),JSON.stringify(installReceipt));
 await fs.rename(path.join(root,'releases/v1.0.0'),path.join(root,'releases/original'));await fs.symlink('original',path.join(root,'releases/v1.0.0'));
 result=cp.spawnSync(process.execPath,['-e',install,JSON.stringify(installMeta)],{env:process.env,input:bytes,encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/Unsafe private installation directory/);
 await fs.unlink(path.join(root,'releases/v1.0.0'));await fs.rename(path.join(root,'releases/original'),path.join(root,'releases/v1.0.0'));
 const hold="require('node:fs/promises').rm=async()=>{throw Error('cleanup failure')};const hold=setInterval(()=>{if(require('node:fs').existsSync('/test-home/cleanup-go'))clearInterval(hold)},10);";
 const installing=cp.spawn(process.execPath,['-e',hold+install,JSON.stringify(installMeta)],{env:process.env,stdio:['pipe','pipe','pipe']});let installOutput='';
 const output=new Promise((resolve,reject)=>{installing.stdout.on('data',chunk=>{installOutput+=chunk;if(installOutput.includes('installed'))resolve();});installing.once('error',reject);});
 const cleanup=new Promise((resolve,reject)=>{installing.stderr.once('data',chunk=>{if(String(chunk).includes('Cleanup warning'))resolve();else reject(Error(String(chunk)));});installing.once('error',reject);});
 installing.stdin.end(bytes);await Promise.all([output,cleanup]);
 result=run(maintenance,{identity,metadata:installMeta,select:true});assert.equal(result.status,0,result.stderr);
 await fs.writeFile(path.join(home,'cleanup-go'),'');assert.equal(await new Promise(resolve=>installing.once('close',resolve)),0);
 await fs.rename(path.join(root,'run'),path.join(root,'real-run'));await fs.symlink('real-run',path.join(root,'run'));
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/Unsafe private runtime directory/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/Unsafe private runtime directory/);
})().catch(e=>{console.error(e);process.exit(1);});
`;
		const container = `percho-maintenance-test-${randomUUID()}`;
		try {
			const result = spawnSync(
				"docker",
				[
					"run",
					"--rm",
					"--name",
					container,
					"--network",
					"none",
					"node:22-bookworm-slim",
					"timeout",
					"30s",
					"node",
					"-e",
					harness,
					JSON.stringify([MAINTENANCE_SCRIPT, START_SCRIPT, INSTALL_SCRIPT]),
				],
				{ encoding: "utf8", timeout: 60_000 },
			);
			expect(result.status, result.stderr).toBe(0);
		} finally {
			spawnSync("docker", ["rm", "-f", container], { encoding: "utf8", timeout: 15_000 });
		}
	},
	70_000,
);
