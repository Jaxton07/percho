import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MAINTENANCE_SCRIPT, START_SCRIPT } from "../src/runtime/maintenance-script";

// Docker is opt-in: it supplies Linux flock while keeping the fake home entirely inside the container.
it.skipIf(process.env.PERCHO_TEST_DOCKER !== "1")(
	"enforces selection and startup locks in real processes",
	() => {
		const harness = String.raw`
const fs=require('node:fs/promises'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict');
const [maintenance,start]=JSON.parse(process.argv[1]);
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
 const startup=()=>run(start,{identity,releaseId:'v1.0.0'});
 assert.equal(JSON.parse(inspect().stdout).found,true);
 let result=run(maintenance,{identity,metadata:{...metadata,sha256:'b'.repeat(64)},select:false});assert.notEqual(result.status,0);assert.match(result.stderr,/different content/);
 result=run(maintenance,{identity:{...identity,uid:identity.uid+1},metadata,select:true});assert.notEqual(result.status,0);assert.match(result.stderr,/identity changed/);
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify({releaseId:'v2.0.0'}));
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/NEWER_RUNTIME/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/NEWER_RUNTIME/);
 await fs.writeFile(path.join(root,'installed.json'),JSON.stringify({releaseId:'v0.9.0'}));
 const holder=cp.spawn('flock',['-x',path.join(root,'run/owner.lock'),'sh','-c','echo READY; read x'],{stdio:['pipe','pipe','pipe']});
 await new Promise((resolve,reject)=>{holder.stdout.once('data',resolve);holder.once('error',reject);});
 assert.equal(JSON.parse(inspect().stdout).found,true);
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 holder.stdin.end('done\n');await new Promise(resolve=>holder.once('close',resolve));
 result=select();assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).found,true);
 result=startup();assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).started,true);
 const starting=cp.spawn(process.execPath,['-e',start,JSON.stringify({identity,releaseId:'v1.0.0'})],{env:{...process.env,HOLD_START:'1'},stdio:['ignore','pipe','pipe']});
 await new Promise((resolve,reject)=>{starting.stdout.once('data',resolve);starting.once('error',reject);});
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/INSTALL_BUSY/);
 await fs.writeFile(path.join(home,'go'),'');assert.equal(await new Promise(resolve=>starting.once('close',resolve)),0);
 await fs.rename(path.join(root,'run'),path.join(root,'real-run'));await fs.symlink('real-run',path.join(root,'run'));
 result=select();assert.notEqual(result.status,0);assert.match(result.stderr,/Unsafe private runtime directory/);
 result=startup();assert.notEqual(result.status,0);assert.match(result.stderr,/Unsafe private runtime directory/);
})().catch(e=>{console.error(e);process.exitCode=1;});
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
					"node",
					"-e",
					harness,
					JSON.stringify([MAINTENANCE_SCRIPT, START_SCRIPT]),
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
