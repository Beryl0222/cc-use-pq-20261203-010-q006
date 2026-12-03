
import { guard } from '../raster.js';
import { BitReader, BitWriter, ByteReader, Bytes } from './bits.js';

export interface EncodedPlane {
  data:Uint8Array;
  updates:number;
  newlySignificant:number;
  distortionDrop:number;
}

export const maxPlane=20;
const dense=0;
const sparse=1;

function signedBits(value:number,plane:number):number {
  return (Math.abs(value)>>>plane)&1;
}

export function encodePlane(values:Int32Array,plane:number):EncodedPlane {
  guard(plane>=0 && plane<=maxPlane,'位平面超限');
  const denseBits=new BitWriter();
  const sparseBits=new Bytes();
  let previous=-1;
  let distortionDrop=0;
  let updates=0;
  let newlySignificant=0;
  const tail=2**plane;
  for(let i=0;i<values.length;i++) {
    const value=values[i];
    const one=signedBits(value,plane);
    denseBits.bit(one);
    if(!one) {
      continue;
    }
    updates++;
    const fresh=Math.abs(value)<2*tail;
    const sign=value<0?1:0;
    newlySignificant+=Number(fresh);
    if(fresh) {
      denseBits.bit(sign);
    }
    sparseBits.variable((i-previous-1)*2+(fresh?sign:0));
    previous=i;
    const priorError=Math.abs(value)%(2*tail);
    const residual=priorError-tail;
    distortionDrop+=priorError*priorError-residual*residual;
  }
  const raw=denseBits.finish();
  const runs=sparseBits.join();
  const result=new Bytes();
  if(runs.length<raw.length) {
    result.u8(sparse);
    result.append(runs);
  } else {
    result.u8(dense);
    result.append(raw);
  }
  return {data:result.join(),updates,newlySignificant,distortionDrop};
}

type Add=(index:number,negative:boolean)=>void;

function denseDecode(source:Uint8Array,prior:Int32Array,add:Add):void {
  const bits=new BitReader(source);
  for(let i=0;i<prior.length;i++) {
    if(bits.bit()) {
      add(i,prior[i]===0?bits.bit()===1:prior[i]<0);
    }
  }
  bits.end();
}

function sparseDecode(source:Uint8Array,prior:Int32Array,add:Add):void {
  const gaps=new ByteReader(source);
  let cursor=-1;
  while(gaps.remaining) {
    const packed=gaps.variable(prior.length*2-1);
    cursor+=1+Math.floor(packed/2);
    guard(cursor<prior.length,'位平面位置超出块');
    const sign=packed%2===1;
    guard(prior[cursor]===0 || !sign,'重复记录显著位符号');
    add(cursor,prior[cursor]===0?sign:prior[cursor]<0);
  }
}

export function applyPlane(data:Uint8Array,values:Int32Array,plane:number):number {
  guard(plane>=0 && plane<=maxPlane,'位平面超限');
  guard(data.length>0,'缺少位平面编码');
  const magnitude=2**plane;
  let updates=0;
  const pending:{index:number;value:number}[]=[];
  const add:Add=(index,negative)=>{
    const before=values[index];
    guard(Math.abs(before)%(magnitude*2)===0,'块内细化顺序冲突');
    pending.push({index,value:before+(negative?-magnitude:magnitude)});
    updates++;
  };
  const payload=data.subarray(1);
  switch(data[0]) {
    case dense:
      denseDecode(payload,values,add);
      break;
    case sparse:
      sparseDecode(payload,values,add);
      break;
    default:
      guard(false,'未知的位平面编码');
  }
  for(const point of pending) {
    values[point.index]=point.value;
  }
  return updates;
}
