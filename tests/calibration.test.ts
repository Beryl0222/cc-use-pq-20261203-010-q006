import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseRaster, plain } from '../src/raster.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { prefix, unpack } from '../src/codec/archive.js';
import { CalibrationStore, evidenceTable, hashCalibration, parseCalibration, support,
  ESTIMATED, MEASURED, MISSING, SATURATED } from '../src/review/calibration.js';
import { attachPrevious, compressionDelta, pairReview, type PairSide } from '../src/review/pair.js';
import { choose } from '../src/review/profile.js';

function directory(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'canopy-cal-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

const calA={
  id:'cam-a',version:'v1',depth:10,
  segments:[
    {from:0,to:15,kind:'missing'},
    {from:16,to:900,kind:'measured',brightness:[8,450],uncertainty:1.2},
    {from:901,to:960,kind:'estimated',brightness:[450,480]},
    {from:961,to:1023,kind:'saturated',brightnessFloor:480},
  ],
};
const calB={
  id:'cam-b',version:'v1',depth:12,
  segments:[
    {from:0,to:63,kind:'missing'},
    {from:64,to:3760,kind:'measured',brightness:[8,470],uncertainty:0.6},
    {from:3761,to:3900,kind:'estimated',brightness:[470,487.5]},
    {from:3901,to:4095,kind:'saturated',brightnessFloor:487.5},
  ],
};

function calibrated(doc:object) {
  const parsed=parseCalibration(doc);
  return {...parsed,sha256:hashCalibration(parsed)};
}

// The two sensors store 2*brightness (10-bit) and 8*brightness (12-bit), so
// identical physical scenes produce different stored integers.
function frame(depth:number,brightness:(number|null)[],regions:object[]=[]) {
  const scale=depth===10?2:8;
  return parseRaster({width:brightness.length,height:1,depth,
    pixels:brightness.map(value=>value===null?null:Math.round(value*scale)),regions});
}

function side(raster:ReturnType<typeof frame>,doc:object,compression:'none'|'unknown'='none'):PairSide {
  return {raster,calibration:calibrated(doc),compression,compressionError:null,
    compressionMax:compression==='none'?0:null};
}

test('calibration documents require contiguous full coverage and kind-specific fields',()=>{
  const parsed=parseCalibration(calA);
  assert.equal(parsed.segments.length,4);
  assert.equal(hashCalibration(parsed),hashCalibration(parseCalibration(calA)));
  assert.throws(()=>parseCalibration({...calA,segments:[{from:1,to:1023,kind:'missing'}]}),/从灰度 0/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1022,kind:'missing'}]}),/灰度上限/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:500,kind:'missing'},
    {from:502,to:1023,kind:'missing'}]}),/连续/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:500,kind:'missing'},
    {from:500,to:1023,kind:'missing'}]}),/连续/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1023,kind:'weird'}]}),/未知标定段类型/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1023,kind:'measured',
    brightness:[0,10]}]}),/不确定度/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1023,kind:'measured',
    brightness:[0,10],uncertainty:0}]}),/不确定度/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1023,kind:'measured',
    brightness:[10,0],uncertainty:1}]}),/上限不能低于下限/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:1023,kind:'missing',
    brightness:[0,1]}]}),/多余字段/);
  assert.throws(()=>parseCalibration({...calA,segments:[{from:0,to:4,kind:'missing'},
    {from:5,to:5,kind:'measured',brightness:[1,2],uncertainty:1},
    {from:6,to:1023,kind:'missing'}]}),/退化为一点/);
});

test('evidence table interpolates measured ramps and keeps other kinds as ranges',()=>{
  const table=evidenceTable(calibrated({id:'cam-t',version:'v1',depth:8,segments:[
    {from:0,to:9,kind:'missing'},
    {from:10,to:210,kind:'measured',brightness:[0,100],uncertainty:2},
    {from:211,to:240,kind:'estimated',brightness:[100,110]},
    {from:241,to:255,kind:'saturated',brightnessFloor:110},
  ]}));
  assert.equal(table.kind[5],MISSING);
  assert.equal(table.kind[110],MEASURED);
  assert.equal(table.a[10],0);
  assert.equal(table.a[110],50);
  assert.equal(table.a[210],100);
  assert.equal(table.b[110],2);
  assert.equal(table.scale[110],0.5);
  assert.equal(table.kind[220],ESTIMATED);
  assert.deepEqual([table.a[220],table.b[220]],[100,110]);
  assert.equal(table.kind[250],SATURATED);
  assert.equal(table.a[250],110);
  assert.equal(table.segment[250],3);
  const raster=parseRaster({width:4,height:1,depth:8,pixels:[5,110,220,250],
    regions:[{id:'box',x:2,y:0,width:2,height:1,weight:1}]});
  assert.deepEqual(support(raster,table),{pixels:4,measured:1,estimated:1,saturated:1,missing:1});
  assert.equal(support(raster,table,{x:2,y:0,width:2,height:1}).measured,0);
});

test('calibration store is idempotent, immutable and verifies stored content',t=>{
  const store=new CalibrationStore(directory(t));
  const first=store.import(calA,new Date('2026-12-04T22:00:00Z'));
  assert.equal(first.id,'cam-a');
  assert.equal(first.segments,4);
  assert.deepEqual(store.import(calA),first);
  assert.equal(store.list().length,1);
  assert.equal(store.import({...calA,version:'v2'}).version,'v2');
  assert.equal(store.list().length,2);
  assert.throws(()=>store.import({...calA,segments:[{from:0,to:1023,kind:'missing'}]}),/内容不同/);
  const loaded=store.get('cam-a','v1');
  assert.equal(loaded.sha256,first.sha256);
  assert.equal(loaded.segments[1].kind,'measured');
  const file=join(store.directory,'calibrations',first.sha256+'.json');
  const tampered=Buffer.from(readFileSync(file));
  tampered[20]^=1;
  writeFileSync(file,tampered);
  assert.throws(()=>store.get('cam-a','v1'),/摘要不一致/);
  assert.throws(()=>store.resolve({id:'cam-a',version:'v1',sha256:first.sha256}),/摘要不一致/);
});

test('archives carry an optional calibration binding and stay backward compatible',()=>{
  const raster=parseRaster({width:9,height:7,depth:10,
    pixels:Array.from({length:63},(_,i)=>(i*37)%900+16)});
  const binding={id:'cam-a',version:'v1',sha256:hashCalibration(parseCalibration(calA))};
  const bound=encode(raster,{levels:2,block:8},undefined,false,binding);
  assert.deepEqual(unpack(bound.bytes).header.calibration,binding);
  assert.deepEqual(plain(decode(bound.bytes).raster),plain(raster));
  const plainArchive=encode(raster,{levels:2,block:8});
  assert.equal(unpack(plainArchive.bytes).header.calibration,undefined);
  assert.deepEqual(plain(decode(plainArchive.bytes).raster),plain(raster));
  assert.throws(()=>prefix(raster,{levels:2,block:8},
    {id:'cam-a',version:'v1',sha256:'not-hex'}),/摘要格式无效/);
});

test('pair review explains gain differences and isolates one-sided evidence',()=>{
  const brightness=[100,455,475,490,200,300,460,470];
  const report=pairReview(side(frame(10,brightness),calA),side(frame(12,brightness),calB));
  assert.equal(report.verdict,'compatible');
  assert.equal(report.full.paired,8);
  assert.equal(report.full.comparable,3);
  assert.equal(report.full.explained,3);
  assert.equal(report.full.unexplained,0);
  assert.equal(report.full.maxAbsDiff,0);
  assert.equal(report.full.rightSupported.count,3);
  assert.ok(Math.abs(report.full.rightSupported.meanBrightness!-(455+460+470)/3)<1e-9);
  assert.equal(report.full.rightSupported.otherSideReasons.estimated,3);
  assert.equal(report.full.leftSupported.count,0);
  assert.equal(report.full.unsupported.count,2);
  assert.deepEqual(report.full.unsupported.reasonPairs,{'estimated-estimated':1,'saturated-saturated':1});
  assert.deepEqual(report.insufficientEvidence.left.map(row=>row.kind),['estimated','saturated']);
  assert.equal(report.insufficientEvidence.left[0].pixels,4);
  assert.equal(report.insufficientEvidence.right[0].pixels,1);
});

test('pair review flags real discrepancies and unknown compression honestly',()=>{
  const left=frame(10,[100,200,300]);
  const shifted=frame(12,[100,200,310]);
  const report=pairReview(side(left,calA),side(shifted,calB));
  assert.equal(report.full.unexplained,1);
  assert.equal(report.verdict,'discrepancy');
  assert.ok(report.full.maxToleranceRatio!>1);
  const unknown=pairReview(side(left,calA,'unknown'),side(frame(12,[100,200,300]),calB));
  assert.equal(unknown.full.comparable,0);
  assert.equal(unknown.full.unbounded,3);
  assert.equal(unknown.verdict,'insufficient-evidence');
  const empty=pairReview(side(frame(10,[null,null]),calA),side(frame(12,[null,null]),calB));
  assert.equal(empty.full.paired,0);
  assert.equal(empty.verdict,'insufficient-evidence');
});

test('compression error is mapped into brightness and added to the tolerance',()=>{
  const cal=calibrated(calA);
  const original=frame(10,[100,200,455]);
  const decoded=frame(10,[100,202,455]);
  const {error,max}=compressionDelta(original,decoded,cal);
  assert.equal(error[0],0);
  assert.equal(error[1],2);
  assert.equal(max,2);
  const measured=pairReview(
    {raster:decoded,calibration:cal,compression:'measured',compressionError:error,compressionMax:max},
    side(frame(12,[100,200,455]),calB));
  assert.equal(measured.full.explained,2);
  assert.equal(measured.full.rightSupported.count,1);
  assert.equal(measured.left.compressionMaxError,2);
});

test('attaching a previous verdict never rewrites it and states calibration changes',()=>{
  const left=frame(10,[100,200]);
  const right=frame(12,[100,200]);
  const first=pairReview(side(left,calA),side(right,calB));
  const again=attachPrevious(pairReview(side(left,calA),side(right,calB)),first);
  assert.equal(again.calibrationChanged,false);
  assert.equal(again.verdictChanged,false);
  const changed=attachPrevious(pairReview(side(left,{...calA,version:'v2'}),side(right,calB)),first);
  assert.equal(changed.calibrationChanged,true);
  assert.equal(changed.previous.verdict,'compatible');
  assert.equal(first.verdict,'compatible');
  assert.throws(()=>attachPrevious(first,{mode:'raw'}),/不是标定复核报告/);
});

test('calibrated trials cannot look better by dropping unsupported points',()=>{
  const cal=calibrated({id:'cam-c',version:'v1',depth:8,segments:[
    {from:0,to:199,kind:'measured',brightness:[0,100],uncertainty:1},
    {from:200,to:255,kind:'missing'},
  ]});
  const raster=parseRaster({width:4,height:3,depth:8,
    pixels:[10,20,30,40,210,220,230,240,50,60,70,80],
    regions:[{id:'hot',x:0,y:1,width:4,height:1,weight:5}]});
  const options=[{name:'fine',levels:2,block:4}];
  const limits={meanAbsoluteError:0,maxRegionError:6,gradientError:0};
  const plainRun=choose(raster,options,100000,limits);
  assert.equal(plainRun.trials[0].passes,true);
  assert.equal(plainRun.trials[0].weightedLoss,0);
  assert.equal(plainRun.recommended,'fine');
  const guarded=choose(raster,options,100000,limits,cal);
  const trial=guarded.trials[0];
  assert.equal(trial.passes,false);
  assert.ok(trial.reasons.some(reason=>reason.includes('标定支持不足 hot')));
  assert.equal(guarded.recommended,null);
  assert.equal(trial.support!.regions[0].id,'hot');
  assert.equal(trial.support!.regions[0].measured,0);
  assert.equal(trial.support!.regions[0].pixels,4);
  assert.equal(trial.support!.full.measured,8);
  // The four unsupported pixels are charged at the agreed region tolerance.
  assert.equal(trial.weightedLoss,5*6);
  assert.ok(trial.weightedLoss!>plainRun.trials[0].weightedLoss!);
});

test('calibration CLI imports, binds, pairs and keeps raw fallback for unbound archives',t=>{
  const dir=directory(t);
  const storeDir=join(dir,'cal');
  const invoke=(...args:string[])=>spawnSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf-8'});
  for(const [name,doc] of [['a.json',calA],['b.json',calB]] as const) {
    const file=join(dir,name);
    writeFileSync(file,JSON.stringify(doc));
    const imported=invoke('cal-import','--store',storeDir,'--file',file);
    assert.equal(imported.status,0,imported.stderr);
    assert.equal(JSON.parse(imported.stdout).id,doc.id);
  }
  assert.equal(JSON.parse(invoke('cal-list','--store',storeDir).stdout).calibrations.length,2);
  const shown=JSON.parse(invoke('cal-show','--store',storeDir,'--id','cam-a','--version','v1').stdout);
  assert.equal(shown.segments[1].kind,'measured');
  const brightness=Array.from({length:48},(_,i)=>50+(i%40));
  const leftFile=join(dir,'left.json');
  const rightFile=join(dir,'right.json');
  writeFileSync(leftFile,JSON.stringify(plain(frame(10,brightness,
    [{id:'all',x:0,y:0,width:48,height:1,weight:2}]))));
  writeFileSync(rightFile,JSON.stringify(plain(frame(12,brightness))));
  const leftCwv=join(dir,'left.cwv');
  const rightCwv=join(dir,'right.cwv');
  const packed=invoke('pack','--image',leftFile,'--out',leftCwv,'--calibration','cam-a:v1','--store',storeDir);
  assert.equal(packed.status,0,packed.stderr);
  assert.equal(JSON.parse(packed.stdout).calibration.id,'cam-a');
  assert.equal(invoke('pack','--image',rightFile,'--out',rightCwv,'--calibration','cam-b:v1',
    '--store',storeDir).status,0);
  const inspected=JSON.parse(invoke('inspect','--archive',leftCwv).stdout);
  assert.equal(inspected.header.calibration.version,'v1');
  const denied=invoke('pair','--left',leftCwv,'--right',rightCwv);
  assert.equal(denied.status,2);
  assert.match(denied.stderr,/需要 --store/);
  const paired=invoke('pair','--left',leftCwv,'--right',rightCwv,'--store',storeDir);
  assert.equal(paired.status,0,paired.stderr);
  const report=JSON.parse(paired.stdout);
  assert.equal(report.verdict,'compatible');
  assert.equal(report.full.explained,48);
  assert.equal(report.left.id,'cam-a');
  const expectFile=join(dir,'report.json');
  writeFileSync(expectFile,paired.stdout);
  const rechecked=invoke('pair','--left',leftCwv,'--right',rightCwv,'--store',storeDir,'--expect',expectFile);
  assert.equal(JSON.parse(rechecked.stdout).calibrationChanged,false);
  const rawLeft=join(dir,'raw-left.cwv');
  const rawRight=join(dir,'raw-right.cwv');
  assert.equal(invoke('pack','--image',leftFile,'--out',rawLeft).status,0);
  assert.equal(invoke('pack','--image',leftFile,'--out',rawRight).status,0);
  const raw=JSON.parse(invoke('pair','--left',rawLeft,'--right',rawRight).stdout);
  assert.equal(raw.mode,'raw');
  assert.equal(raw.comparison.full.pixels.maxError,0);
});
