
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canopy } from './scene.js';
import { encode } from '../src/codec/schedule.js';
import { decode, fromArchive } from '../src/codec/decode.js';
import { layerOffsets, unpack } from '../src/codec/archive.js';
import { preview, progression } from '../src/review/inspect.js';
import { compare } from '../src/review/quality.js';
import { atomic, Catalog } from '../src/review/catalog.js';
import { parseRaster, plain } from '../src/raster.js';
import { CalibrationStore } from '../src/review/calibration.js';
import { attachPrevious, pairReview, type PairSide } from '../src/review/pair.js';
import { choose } from '../src/review/profile.js';

const original=canopy(63,43,12);
const originalValid=original.valid.reduce((total,value)=>total+value,0);
const settings={levels:4,block:8};
const full=encode(original,settings);
const budget=Math.floor(full.bytes.length*.52);
const partial=encode(original,settings,budget);
const restored=decode(full.bytes);
assert.deepEqual(plain(restored.raster),plain(original));
assert.equal(full.full,true);
assert.equal(partial.full,false);
assert.ok(partial.bytes.length<=budget);
assert.deepEqual(decode(partial.bytes).raster.valid,original.valid);
const offsets=layerOffsets(partial.bytes);
const midpoint=Math.floor(partial.packetCount/2);
const through=partial.bytes.subarray(0,offsets[midpoint]);
const area={x:3,y:3,width:12,height:7};
assert.deepEqual(plain(preview(through,area)),plain(preview(partial.bytes,area,midpoint)));
const measurements=progression(partial.bytes,original,[0,midpoint,partial.packetCount]);
assert.equal(measurements[1].comparison.full.pixels.paired,originalValid);
assert.equal(compare(original,restored.raster).full.pixels.maxError,0);
const dir=mkdtempSync(join(tmpdir(),'canopy-demo-'));
const summary:Record<string,unknown>={};
try {
  const first=new Catalog(dir).add('night-a','林间模拟画格',partial.bytes);
  const reread=new Catalog(dir);
  assert.equal(Buffer.compare(reread.get('night-a').bytes,partial.bytes),0);
  assert.equal(reread.audit().unique,1);
  Object.assign(summary,{
    observed:originalValid,
    fullBytes:full.bytes.length,
    budget,
    deliveredBytes:partial.bytes.length,
    partialLayers:measurements.map(row=>({packets:row.packets,weightedRegionError:row.comparison.regions[0].pixels.meanAbsoluteError})),
    recoveredHash:first.sha256,
  });
} finally {
  rmSync(dir,{recursive:true,force:true});
}

// 标定演示：两台相机夜里用不同增益拍摄同一段树皮。左机 10 位、码值=2×亮度，
// 右机 12 位、码值=8×亮度，存储数字不同但物理亮度相容。山脊区域亮度
// 430–478：旧标定 v1 实测只到 450，新标定 v2 实测到 470，都只能覆盖一部分。
const calDir=mkdtempSync(join(tmpdir(),'canopy-cal-demo-'));
try {
  const store=new CalibrationStore(join(calDir,'store'));
  const calAv1=store.import({id:'bark-left',version:'v1',depth:10,segments:[
    {from:0,to:15,kind:'missing'},
    {from:16,to:900,kind:'measured',brightness:[8,450],uncertainty:1.2},
    {from:901,to:960,kind:'estimated',brightness:[450,480]},
    {from:961,to:1023,kind:'saturated',brightnessFloor:480},
  ]},new Date('2026-12-04T23:00:00Z'));
  const calBv1=store.import({id:'bark-right',version:'v1',depth:12,segments:[
    {from:0,to:63,kind:'missing'},
    {from:64,to:3760,kind:'measured',brightness:[8,470],uncertainty:0.6},
    {from:3761,to:3900,kind:'estimated',brightness:[470,487.5]},
    {from:3901,to:4095,kind:'saturated',brightnessFloor:487.5},
  ]},new Date('2026-12-04T23:00:00Z'));
  const width=40;
  const height=24;
  const regions=[
    {id:'ridge',x:24,y:8,width:16,height:8,weight:8},
    {id:'floor',x:2,y:2,width:20,height:20,weight:3},
  ];
  const brightnessAt=(x:number,y:number)=>x>=24&&y>=8&&y<16?
    430+((x*5+y*11)%49):26+Math.floor(0.3*x+0.2*y)+((x*7+y*13)%17);
  const noise=(x:number,y:number)=>((x*3+y*5)%3)-1;
  const pixelsA:number[]=[];
  const pixelsB:number[]=[];
  for(let y=0;y<height;y++) {
    for(let x=0;x<width;x++) {
      pixelsA.push(2*brightnessAt(x,y));
      pixelsB.push(8*(brightnessAt(x,y)+noise(x,y)));
    }
  }
  const rasterA=parseRaster({width,height,depth:10,pixels:pixelsA,regions});
  const rasterB=parseRaster({width,height,depth:12,pixels:pixelsB,regions});
  const profile={levels:4,block:8};
  const binding=(entry:{id:string;version:string;sha256:string})=>
    ({id:entry.id,version:entry.version,sha256:entry.sha256});
  const archiveA1=encode(rasterA,profile,undefined,false,binding(calAv1)).bytes;
  const archiveB=encode(rasterB,profile,undefined,false,binding(calBv1)).bytes;
  const catalog=new Catalog(join(calDir,'catalog'));
  catalog.add('bark-a','左机 10 位夜拍（标定 v1）',archiveA1);
  catalog.add('bark-b','右机 12 位夜拍（标定 v1）',archiveB);
  const pairFromStore=(left:Uint8Array,right:Uint8Array)=>{
    const sideOf=(bytes:Uint8Array):PairSide=>{
      const archive=unpack(bytes);
      const calibration=store.resolve(archive.header.calibration!);
      return {raster:fromArchive(archive).raster,calibration,
        compression:'none',compressionError:null,compressionMax:0};
    };
    return pairReview(sideOf(left),sideOf(right));
  };
  const regionOf=(report:ReturnType<typeof pairReview>,id:string)=>
    report.regions.find(region=>region.id===id)!;
  const reportV1=pairFromStore(archiveA1,archiveB);
  assert.equal(reportV1.verdict,'compatible');
  const ridgeV1=regionOf(reportV1,'ridge');
  assert.ok(ridgeV1.comparable>0 && ridgeV1.rightSupported.count>0 && ridgeV1.unsupported.count>0);
  const reportFile=join(calDir,'review-v1.json');
  atomic(reportFile,JSON.stringify(reportV1,null,2)+'\n');
  const before=readFileSync(reportFile);

  // 导入新标定 v2（实测延伸到亮度 470），旧版本在库中保持不变。
  const calAv2=store.import({id:'bark-left',version:'v2',depth:10,segments:[
    {from:0,to:15,kind:'missing'},
    {from:16,to:940,kind:'measured',brightness:[8,470],uncertainty:1.2},
    {from:941,to:985,kind:'estimated',brightness:[470,492]},
    {from:986,to:1023,kind:'saturated',brightnessFloor:492},
  ]},new Date('2026-12-05T08:00:00Z'));
  const archiveA2=encode(rasterA,profile,undefined,false,binding(calAv2)).bytes;
  catalog.add('bark-a-v2','左机 10 位夜拍（标定 v2）',archiveA2);
  const reportV2=pairFromStore(archiveA2,archiveB);
  const ridgeV2=regionOf(reportV2,'ridge');
  assert.equal(reportV2.verdict,'compatible');
  assert.ok(ridgeV2.comparable>ridgeV1.comparable);
  assert.ok(ridgeV2.rightSupported.count<ridgeV1.rightSupported.count);
  // 新增的可比点对全部来自原先仅右机有证据的点；右机无证据的点数与左机标定版本无关。
  assert.equal(ridgeV2.comparable-ridgeV1.comparable,
    ridgeV1.rightSupported.count-ridgeV2.rightSupported.count);
  assert.equal(ridgeV2.unsupported.count+ridgeV2.leftSupported.count,
    ridgeV1.unsupported.count+ridgeV1.leftSupported.count);
  const compared=attachPrevious(reportV2,JSON.parse(readFileSync(reportFile,'utf-8')));
  assert.equal(compared.calibrationChanged,true);
  assert.equal(compared.verdictChanged,false);
  assert.equal(Buffer.compare(readFileSync(reportFile),before),0);

  // 配置试算：山脊区域在两版标定下都只有部分实测支持，任何配置都不能
  // 通过剔除困难点获得推荐；v2 支持更多，罚分相应下降。
  const options=[{name:'fine',levels:4,block:8},{name:'coarse',levels:2,block:16}];
  const trialV1=choose(rasterA,options,200000,{},store.get('bark-left','v1'));
  const trialV2=choose(rasterA,options,200000,{},store.get('bark-left','v2'));
  assert.equal(trialV1.recommended,null);
  assert.equal(trialV2.recommended,null);
  const ridgeSupport=(trial:typeof trialV1)=>trial.trials[0].support!.regions.find(row=>row.id==='ridge')!;
  assert.ok(ridgeSupport(trialV2).measured>ridgeSupport(trialV1).measured);
  assert.ok(trialV2.trials[0].weightedLoss!<trialV1.trials[0].weightedLoss!);
  assert.ok(trialV1.trials[0].reasons.some(reason=>reason.includes('标定支持不足 ridge')));

  // 重新打开原保存版本：图集字节未变，v1 标定仍在库中，复核结论逐字节一致。
  const reopened=new Catalog(join(calDir,'catalog'));
  const restoredA=reopened.get('bark-a').bytes;
  const restoredB=reopened.get('bark-b').bytes;
  assert.deepEqual(pairFromStore(restoredA,restoredB),reportV1);
  assert.deepEqual(plain(decode(restoredA).raster),plain(rasterA));
  Object.assign(summary,{calibrationDemo:{
    leftCalibration:calAv1.sha256.slice(0,12),
    rightCalibration:calBv1.sha256.slice(0,12),
    updatedLeftCalibration:calAv2.sha256.slice(0,12),
    verdictV1:reportV1.verdict,
    verdictV2:reportV2.verdict,
    ridgeV1:{comparable:ridgeV1.comparable,rightSupported:ridgeV1.rightSupported.count,
      unsupported:ridgeV1.unsupported.count},
    ridgeV2:{comparable:ridgeV2.comparable,rightSupported:ridgeV2.rightSupported.count,
      unsupported:ridgeV2.unsupported.count},
    trialWeightedLossV1:trialV1.trials[0].weightedLoss,
    trialWeightedLossV2:trialV2.trials[0].weightedLoss,
    reopenedIdentical:true,
  }});
} finally {
  rmSync(calDir,{recursive:true,force:true});
}
console.log(JSON.stringify(summary,null,2));
