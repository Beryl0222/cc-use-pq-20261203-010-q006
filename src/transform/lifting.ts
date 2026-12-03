
import { guard, integer, type Rect } from '../raster.js';

export type Orientation='LL'|'HL'|'LH'|'HH';
export interface Band extends Rect {
  level:number;
  orientation:Orientation;
  index:number;
}

interface Level {
  width:number;
  height:number;
  lowWidth:number;
  lowHeight:number;
}
export interface Layout {
  width:number;
  height:number;
  levels:Level[];
  bands:Band[];
}

export function layout(width:number,height:number,requested:number):Layout {
  integer(requested,1,6,'levels');
  const levels:Level[]=[];
  const detail:Omit<Band,'index'>[]=[];
  let w=width;
  let h=height;
  for(let level=1;level<=requested && (w>1 || h>1);level++) {
    const lowWidth=Math.ceil(w/2);
    const lowHeight=Math.ceil(h/2);
    levels.push({width:w,height:h,lowWidth,lowHeight});
    const highWidth=w-lowWidth;
    const highHeight=h-lowHeight;
    if(highWidth) {
      detail.push({level,orientation:'HL',x:lowWidth,y:0,width:highWidth,height:lowHeight});
    }
    if(highHeight) {
      detail.push({level,orientation:'LH',x:0,y:lowHeight,width:lowWidth,height:highHeight});
    }
    if(highWidth && highHeight) {
      detail.push({level,orientation:'HH',x:lowWidth,y:lowHeight,width:highWidth,height:highHeight});
    }
    w=lowWidth;
    h=lowHeight;
  }
  const coarse={level:levels.length,orientation:'LL' as const,x:0,y:0,width:w,height:h};
  const bands=[coarse,...detail.sort((a,b)=>b.level-a.level)].map((band,index)=>({...band,index}));
  return {width,height,levels,bands};
}

export function forwardLine(source:Int32Array,size:number,out:Int32Array):void {
  if(size<=1) {
    out[0]=source[0];
    return;
  }
  const low=Math.ceil(size/2);
  const high=size-low;
  for(let j=0;j<high;j++) {
    const previous=source[2*j];
    const next=source[Math.min(2*j+2,2*(low-1))];
    out[low+j]=source[2*j+1]-Math.floor((previous+next)/2);
  }
  for(let j=0;j<low;j++) {
    const left=out[low+Math.max(0,j-1)];
    const right=out[low+Math.min(j,high-1)];
    out[j]=source[2*j]+Math.floor((left+right+2)/4);
  }
}

export function inverseLine(source:Int32Array,size:number,out:Int32Array):void {
  if(size<=1) {
    out[0]=source[0];
    return;
  }
  const low=Math.ceil(size/2);
  const high=size-low;
  for(let j=0;j<low;j++) {
    const left=source[low+Math.max(0,j-1)];
    const right=source[low+Math.min(j,high-1)];
    out[2*j]=source[j]-Math.floor((left+right+2)/4);
  }
  for(let j=0;j<high;j++) {
    const previous=out[2*j];
    const next=out[Math.min(2*j+2,2*(low-1))];
    out[2*j+1]=source[low+j]+Math.floor((previous+next)/2);
  }
}

type Operation=typeof forwardLine;
class Workspace {
  private readonly input:Int32Array;
  private readonly output:Int32Array;
  constructor(private readonly values:Int32Array,private readonly stride:number,side:number) {
    this.input=new Int32Array(side);
    this.output=new Int32Array(side);
  }

  apply(start:number,step:number,length:number,operation:Operation):void {
    for(let index=start,i=0;i<length;i++,index+=step) {
      this.input[i]=this.values[index];
    }
    operation(this.input,length,this.output);
    for(let index=start,i=0;i<length;i++,index+=step) {
      this.values[index]=this.output[i];
    }
  }

  rows(level:Level,operation:Operation):void {
    for(let y=0;y<level.height;y++) {
      this.apply(y*this.stride,1,level.width,operation);
    }
  }

  columns(level:Level,operation:Operation):void {
    for(let x=0;x<level.width;x++) {
      this.apply(x,this.stride,level.height,operation);
    }
  }
}

export function transform(source:Int32Array,plan:Layout,inverse=false):Int32Array {
  guard(source.length===plan.width*plan.height,'变换输入大小不匹配');
  const values=source.slice();
  const workspace=new Workspace(values,plan.width,Math.max(plan.width,plan.height));
  if(inverse) {
    for(let index=plan.levels.length-1;index>=0;index--) {
      const level=plan.levels[index];
      workspace.columns(level,inverseLine);
      workspace.rows(level,inverseLine);
    }
  } else {
    for(const level of plan.levels) {
      workspace.rows(level,forwardLine);
      workspace.columns(level,forwardLine);
    }
  }
  return values;
}

export function stencil(band:Band,u:number,v:number,width:number,height:number):Rect {
  const stride=1<<band.level;
  const centerX=u*stride+(band.orientation[0]==='H'?stride/2:0);
  const centerY=v*stride+(band.orientation[1]==='H'?stride/2:0);
  const margin=3*(stride-1);
  const x=Math.floor(Math.max(0,centerX-margin));
  const y=Math.floor(Math.max(0,centerY-margin));
  const endX=Math.min(width,Math.ceil(centerX+margin+1));
  const endY=Math.min(height,Math.ceil(centerY+margin+1));
  return {x,y,width:Math.max(0,endX-x),height:Math.max(0,endY-y)};
}
