
import { guard, type Raster } from '../raster.js';
import { layout, transform } from '../transform/lifting.js';
import { partition, cursors, type Block } from '../transform/blocks.js';
import { applyPlane } from './planes.js';
import { type Archive, type Packet, unpack } from './archive.js';

interface BlockState {
  block:Block;
  values:Int32Array;
  first:number;
  last:number;
  packets:number;
  updates:number;
}

function next(state:BlockState|undefined,packet:Packet,block:Block):BlockState {
  const candidate=state??{
    block,
    values:new Int32Array(block.width*block.height),
    first:packet.plane,
    last:packet.plane+1,
    packets:0,
    updates:0,
  };
  guard(candidate.last-1===packet.plane,'块位平面重复或中断');
  const changed=applyPlane(packet.data,candidate.values,packet.plane);
  guard(candidate.packets!==0 || changed!==0,'块的起始位平面必须有有效系数');
  candidate.last=packet.plane;
  candidate.packets++;
  candidate.updates+=changed;
  return candidate;
}

export function readCoefficients(archive:Archive,packetLimit=archive.packets.length) {
  const {width,height,levels,block}=archive.header;
  const plan=layout(width,height,levels);
  const blocks=partition(plan,block);
  const state=new Map<number,BlockState>();
  guard(Number.isSafeInteger(packetLimit) && packetLimit>=0 && packetLimit<=archive.packets.length,
    '细化层数量越界');
  for(let i=0;i<packetLimit;i++) {
    const packet=archive.packets[i];
    const entry=blocks[packet.block];
    guard(entry,'封装存在未知系数块');
    state.set(packet.block,next(state.get(packet.block),packet,entry));
  }
  const coefficients=new Int32Array(width*height);
  for(const item of state.values()) {
    const offsets=cursors(item.block,width);
    offsets.forEach((offset,i)=>coefficients[offset]=item.values[i]);
  }
  return {plan,blocks,coefficients,state};
}

export interface Decoded {
  raster:Raster;
  clipped:number;
  packets:number;
  blockCount:number;
  activeBlocks:number;
  unfinishedBlocks:number;
}

export function fromArchive(archive:Archive,packetLimit=archive.packets.length):Decoded {
  const {plan,blocks,coefficients,state}=readCoefficients(archive,packetLimit);
  const output=transform(coefficients,plan,true);
  const max=(1<<archive.header.depth)-1;
  let clipped=0;
  for(let i=0;i<output.length;i++) {
    if(!archive.mask[i]) {
      output[i]=0;
    } else if(output[i]<0 || output[i]>max) {
      clipped++;
      output[i]=Math.max(0,Math.min(max,output[i]));
    }
  }
  const {width,height,depth,regions}=archive.header;
  return {raster:{width,height,depth,regions,pixels:output,valid:archive.mask.slice()},
    clipped,packets:packetLimit,blockCount:blocks.length,activeBlocks:state.size,
    unfinishedBlocks:[...state.values()].filter(item=>item.last>0).length};
}

export function decode(bytes:Uint8Array,packetLimit?:number):Decoded {
  return fromArchive(unpack(bytes),packetLimit);
}
