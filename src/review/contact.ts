
import { guard, integer, object, parseRaster, tag, type Raster } from '../raster.js';
import { Bytes } from '../codec/bits.js';
import { type Profile, maxArchiveBytes } from '../codec/archive.js';
import { encode } from '../codec/schedule.js';
import { decode } from '../codec/decode.js';
import { compare } from './quality.js';

interface Shot {
  id:string;
  raster:Raster;
  weight:number;
}

interface Choice {
  packets:number;
  bytes:number;
  damage:number;
}

interface Prepared {
  shot:Shot;
  bytes:Uint8Array;
  choices:Choice[];
}

interface Node {
  bytes:number;
  damage:number;
  picks:Choice[];
}

export function readShots(value:unknown):Shot[] {
  guard(Array.isArray(value) && value.length>=1 && value.length<=12,'一次支持一至十二幅图像');
  const ids=new Set<string>();
  const shots=value.map(raw=>{
    const row=object(raw,'图像组');
    const id=tag(row.id,'图像');
    guard(!ids.has(id),'图像组编号重复');
    ids.add(id);
    return {id,raster:parseRaster(row.raster),weight:integer(row.weight??1,1,32,'weight')};
  });
  guard(shots.reduce((n,s)=>n+s.raster.width*s.raster.height,0)<=2_000_000,'图像组合计超过处理上限');
  return shots.sort((a,b)=>a.id.localeCompare(b.id,'en'));
}

function stagedIntervals(count:number):number[] {
  const marks=new Set([0,count]);
  for(const fraction of [.08,.16,.25,.4,.6,.8]) {
    marks.add(Math.floor(count*fraction));
  }
  return [...marks].sort((a,b)=>a-b);
}

function setup(shot:Shot,profile:Profile,budget:number):Prepared {
  const archive=encode(shot.raster,profile,budget,true);
  const choices=stagedIntervals(archive.packetCount).map(packets=>{
    const bytes=packets?archive.receipts[packets-1].end:archive.headerBytes;
    const partial=decode(archive.bytes.subarray(0,bytes));
    const metric=compare(shot.raster,partial.raster);
    const base=(metric.full.pixels.rootMeanSquaredError??0)**2;
    const region=metric.regions.reduce((n,current,i)=>{
      const error=current.pixels.rootMeanSquaredError??0;
      return n+error*error*shot.raster.regions[i].weight;
    },0);
    return {packets,bytes,damage:shot.weight*(base+region)};
  });
  return {shot,bytes:archive.bytes,choices};
}

function frontier(previous:Node[],choices:Choice[],budget:number):Node[] {
  const candidates:Node[]=[];
  for(const state of previous) {
    for(const choice of choices) {
      const bytes=state.bytes+choice.bytes;
      if(bytes<=budget) {
        candidates.push({bytes,damage:state.damage+choice.damage,picks:[...state.picks,choice]});
      }
    }
  }
  candidates.sort((a,b)=>a.bytes-b.bytes || a.damage-b.damage);
  const kept:Node[]=[];
  let best=Infinity;
  for(const item of candidates) {
    if(item.damage<best) {
      kept.push(item);
      best=item.damage;
      guard(kept.length<=50000,'候选组合过密，请分组打包');
    }
  }
  return kept;
}

export function distribute(shots:Shot[],profile:Profile,budget:number) {
  integer(budget,1,maxArchiveBytes,'total budget');
  const start=shots.map(shot=>setup(shot,profile,budget));
  const smallest=start.reduce((n,shot)=>n+shot.choices[0].bytes,0);
  guard(smallest<=budget,'总额度不足以容纳全部图像的有效位图');
  let combinations:Node[]=[{bytes:0,damage:0,picks:[]}];
  for(const shot of start) {
    combinations=frontier(combinations,shot.choices,budget);
  }
  const selected=combinations.at(-1)!;
  const output=new Bytes();
  const images=start.map((item,index)=>{
    const choice=selected.picks[index];
    const offset=output.length;
    output.append(item.bytes.subarray(0,choice.bytes));
    return {id:item.shot.id,offset,...choice,sampledChoices:item.choices};
  });
  return {bytes:output.join(),budget,used:output.length,images,damage:selected.damage};
}
