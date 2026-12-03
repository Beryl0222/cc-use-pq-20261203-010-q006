
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test,{ type TestContext } from 'node:test';
import { canopy } from './scene.js';
import { parseRaster, plain } from '../src/raster.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { compare } from '../src/review/quality.js';
import { atlas } from '../src/review/atlas.js';
import { errorZones } from '../src/review/residual.js';
import { applyMask, emitPgm, importPgm } from '../src/review/pgm.js';
import { Catalog } from '../src/review/catalog.js';
import { choose } from '../src/review/profile.js';
import { distribute,readShots } from '../src/review/contact.js';

function directory(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'canopy-tests-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

const cfg={levels:3,block:5};
const text=(value:string)=>new TextEncoder().encode(value);

test('PGM preserves 16-bit big endian values and leading whitespace-valued payload bytes',()=>{
  const source=parseRaster({width:3,height:2,depth:12,pixels:[0x20a,0x230,0x20,435,0x31,0x321]});
  const encoded=emitPgm(source,'image');
  const decoded=importPgm(encoded);
  assert.deepEqual(plain(decoded),plain(source));
  const leading=new Uint8Array([...text('P5\r\n2 1\r\n255\r\n'),32,35]);
  assert.deepEqual([...importPgm(leading).pixels],[32,35]);
});

test('text PGM comments and whitespace are handled without accepting surplus samples',()=>{
  const value=importPgm(text('P2\n# first\n3 2\n255\n0 100 7 # row 1\n19 250 0\n'));
  assert.equal(value.depth,8);
  assert.deepEqual([...value.pixels],[0,100,7,19,250,0]);
  assert.throws(()=>importPgm(text('P2 3 1 9 7 8 10')),/超过声明/);
  assert.throws(()=>importPgm(text('P2 3 1 9 1 2 3 4')),/像素过多/);
  assert.throws(()=>importPgm(text('P5 3 2 255\nx')),/字节数/);
});

test('separate PGM mask preserves absence without losing valid black measurements',()=>{
  const source=parseRaster({width:3,height:2,depth:8,pixels:[null,0,1,2,36,null]});
  const pixels=importPgm(emitPgm(source,'image'));
  const mask=importPgm(emitPgm(source,'mask'));
  assert.deepEqual(plain(applyMask(pixels,mask)),plain(source));
  assert.deepEqual([...mask.pixels],[0,255,255,255,255,0]);
  assert.throws(()=>applyMask(pixels,parseRaster({width:3,height:2,depth:8,pixels:[0,1,0,0,0,0]})),/黑白/);
});

test('error metrics compare only common observations and keep signed error and gradients',()=>{
  const first=parseRaster({width:3,height:2,depth:8,pixels:[10,15,null,3,7,0],
    regions:[{id:'row',x:0,y:0,width:3,height:1,weight:5}]});
  const second=parseRaster({width:3,height:2,depth:8,pixels:[13,10,42,null,10,4]});
  const info=compare(first,second);
  assert.equal(info.full.pixels.paired,4);
  assert.equal(info.full.pixels.absent,1);
  assert.equal(info.full.pixels.unexpected,1);
  assert.equal(info.full.pixels.averageError,1.25);
  assert.equal(info.full.pixels.meanAbsoluteError,3.75);
  assert.equal(info.full.pixels.maxError,5);
  assert.equal(info.regions[0].pixels.paired,2);
  assert.equal(info.regions[0].edges.reversed,1);
  assert.equal(info.regions[0].edges.meanGradientError,8);
});

test('error zones never join mixed error types or across a masked gap',()=>{
  const first=parseRaster({width:4,height:3,depth:8,pixels:[10,null,10,10,10,10,10,10,10,10,10,10],
    regions:[{id:'center',x:0,y:0,width:2,height:2,weight:2}]});
  const second=parseRaster({width:4,height:3,depth:8,pixels:[24,null,27,0,10,25,10,10,10,10,null,10]});
  const strict=errorZones(first,second,{threshold:10});
  const diagonal=errorZones(first,second,{threshold:10,diagonal:true,limit:2});
  assert.equal(strict.componentCounts.brightened,3);
  assert.equal(diagonal.componentCounts.brightened,1);
  assert.equal(diagonal.counts.darkened,1);
  assert.equal(diagonal.zones[0].kind,'missing');
  assert.equal(diagonal.zones[1].pixels,3);
  assert.deepEqual(diagonal.zones[1].regions,['center']);
  assert.equal(diagonal.remaining,1);
  assert.equal(errorZones(first,second,{threshold:10,minimumSize:2}).suppressed,4);
});

test('atlas shows invalid tiles distinctly and assesses partial edge tiles',()=>{
  const first=parseRaster({width:5,height:3,depth:8,pixels:[null,null,1,2,3,null,null,1,2,3,4,5,6,7,8]});
  const second=parseRaster({width:5,height:3,depth:8,pixels:[null,null,1,2,8,null,null,1,2,4,6,5,6,7,8]});
  const result=atlas(first,second,2);
  assert.deepEqual([result.width,result.height],[3,2]);
  assert.deepEqual([...importPgm(result.mask).pixels],[0,255,255,255,255,255]);
  assert.equal(result.tiles[2].rect.width,1);
  assert.equal(result.tiles[2].peak,5);
  assert.equal(result.tiles[2].paired,2);
  assert.equal(result.tiles[2].rms,Math.sqrt(13));
  assert.equal(result.tiles[5].rect.height,1);
  assert.equal(result.overall.pixels.exact,8);
});

test('profile comparison records cap failure and refuses to declare success without evidence',()=>{
  const first=canopy(27,21);
  const options=[{name:'three',levels:3,block:9},{name:'one',levels:1,block:10}];
  const noRoom=choose(first,options,10);
  assert.equal(noRoom.recommended,null);
  assert.equal(noRoom.couldNotEncode.length,2);
  const result=choose(first,options,120000,{meanAbsoluteError:0,maxRegionError:0,gradientError:0});
  assert.equal(result.trials.length,2);
  assert.ok(result.trials.every(trial=>trial.passes && trial.lossless && trial.weightedLoss===0));
  assert.equal(result.recommended,result.trials[0].name);
  const missing=parseRaster({width:2,height:2,depth:8,pixels:[null,null,null,null]});
  assert.equal(choose(missing,options,10000).recommended,null);
});

test('contact sheet respects the common byte budget, decodes each allocated image and is order independent',()=>{
  const a={id:'shade',weight:1,raster:plain(canopy(13,15))};
  const b={id:'night',weight:3,raster:plain(canopy(17,19,12))};
  const source=readShots([a,b]);
  const result=distribute(source,cfg,1900);
  assert.ok(result.used<=1900);
  assert.deepEqual(result,distribute(readShots([b,a]),cfg,1900));
  let seen=0;
  let damage=0;
  for(const [i,item] of result.images.entries()) {
    assert.equal(item.offset,seen);
    const decoded=decode(result.bytes.subarray(seen,seen+item.bytes));
    assert.deepEqual(decoded.raster.valid,source[i].raster.valid);
    assert.equal(decoded.packets,item.packets);
    assert.equal(decoded.raster.width,source[i].raster.width);
    seen+=item.bytes;
    damage+=item.damage;
  }
  assert.equal(seen,result.used);
  assert.equal(damage,result.damage);
  assert.throws(()=>distribute(source,cfg,210),/额度/);
});

test('catalog saves idempotently and reuses verified blob contents across labels',t=>{
  const dir=directory(t);
  const first=new Catalog(dir);
  const encoded=encode(canopy(),cfg).bytes;
  const prior=first.add('frame-a','左枝',encoded,new Date('2026-12-03T01:02:03Z'));
  const other=new Catalog(dir);
  assert.deepEqual(other.add('frame-a','左枝',encoded),prior);
  assert.throws(()=>other.add('frame-a','另一个标签',encoded),/其他内容/);
  const another=other.add('frame-b','右枝',encoded);
  assert.equal(another.sha256,prior.sha256);
  assert.equal(readdirSync(join(dir,'images')).length,1);
  assert.deepEqual(other.audit(),{entries:2,unique:1,bytes:encoded.length});
  assert.equal(Buffer.compare(other.get('frame-a').bytes,encoded),0);
  assert.equal(existsSync(join(dir,'writer.lock')),false);
});

test('catalog detects altered payloads and retains a stale lock if evidence is damaged', t=>{
  const dir=directory(t);
  const store=new Catalog(dir);
  const data=encode(canopy(),cfg).bytes;
  const line=store.add('frame','片段',data);
  const path=join(dir,'images',line.sha256+'.cwv');
  const edited=Buffer.from(data);
  edited[10]^=1;
  writeFileSync(path,edited);
  assert.throws(()=>store.get('frame'),/摘要不一致/);
  assert.throws(()=>store.add('frame','片段',data),/摘要不一致/);
  const lock=join(dir,'writer.lock');
  writeFileSync(lock,String(process.pid));
  assert.throws(()=>store.recover(),/仍在运行/);
  assert.throws(()=>store.add('other','片段',data),/正在保存/);
  const exited=spawnSync(process.execPath,['-e','process.exit(0)']);
  assert.equal(exited.status,0);
  writeFileSync(lock,String(exited.pid));
  assert.throws(()=>store.recover(),/摘要不一致/);
  assert.deepEqual(readFileSync(path),edited);
  assert.equal(existsSync(lock),true);
  writeFileSync(path,data);
  assert.equal(store.recover(),true);
  assert.equal(store.recover(),false);
});

test('command runner packs files, trims layers and reports a real malformed input failure',t=>{
  const dir=directory(t);
  const image=join(dir,'frame.json');
  const archive=join(dir,'frame.cwv');
  const trimmed=join(dir,'trimmed.cwv');
  writeFileSync(image,JSON.stringify(plain(canopy())));
  const invoke=(...args:string[])=>spawnSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf-8'});
  const packed=invoke('pack','--image',image,'--out',archive);
  assert.equal(packed.status,0,packed.stderr);
  assert.ok(JSON.parse(packed.stdout).packets>4);
  const cut=invoke('trim','--archive',archive,'--out',trimmed,'--packets','4');
  assert.equal(cut.status,0,cut.stderr);
  assert.deepEqual(decode(readFileSync(trimmed)),decode(readFileSync(archive),4));
  const failed=invoke('trim','--archive',archive,'--out',trimmed,'--packets','9999');
  assert.equal(failed.status,2);
  assert.match(failed.stderr,/数量越界/);
  assert.equal(decode(readFileSync(trimmed)).packets,4);
});
