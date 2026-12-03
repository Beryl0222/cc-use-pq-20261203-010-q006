
import { compare } from './quality.js';
import { guard, integer, overlap, type Raster, type Rect } from '../raster.js';

interface Component {
  rect:Rect;
  count:number;
  signedSum:number;
  absolute:number;
  squared:number;
  peak:number;
  missing:number;
  unexpected:number;
  first:number;
  regions:string[];
}

const categories=['stable','darkened','brightened','missing','unexpected','unobserved'] as const;
type Category=typeof categories[number];

interface Event {
  kind:Exclude<Category,'stable'|'unobserved'>;
  delta:number;
}

function detector(first:Raster,second:Raster,index:number,threshold:number):Event|null {
  if(first.valid[index]) {
    if(!second.valid[index]) {
      return {kind:'missing',delta:0};
    }
    const delta=second.pixels[index]-first.pixels[index];
    return Math.abs(delta)>=threshold ? {kind:delta>0?'brightened':'darkened',delta} : null;
  }
  return second.valid[index]?{kind:'unexpected',delta:0}:null;
}

function extended(previous:Rect,x:number,y:number):Rect {
  const left=Math.min(previous.x,x);
  const top=Math.min(previous.y,y);
  return {x:left,y:top,width:Math.max(previous.x+previous.width,x+1)-left,
    height:Math.max(previous.y+previous.height,y+1)-top};
}

function firstMember(index:number,width:number):Component {
  return {rect:{x:index%width,y:Math.floor(index/width),width:1,height:1},count:0,
    signedSum:0,absolute:0,squared:0,peak:0,missing:0,unexpected:0,first:index,regions:[]};
}

function accept(component:Component,index:number,width:number,event:Event):void {
  component.rect=extended(component.rect,index%width,Math.floor(index/width));
  component.count++;
  component.signedSum+=event.delta;
  component.absolute+=Math.abs(event.delta);
  component.squared+=event.delta*event.delta;
  component.peak=Math.max(component.peak,Math.abs(event.delta));
  component.missing+=Number(event.kind==='missing');
  component.unexpected+=Number(event.kind==='unexpected');
}

function neighborhood(width:number,height:number,index:number,diagonal:boolean):number[] {
  const x=index%width;
  const y=Math.floor(index/width);
  const result:number[]=[];
  if(x>0) {
    result.push(index-1);
  }
  if(x+1<width) {
    result.push(index+1);
  }
  if(y>0) {
    result.push(index-width);
    if(diagonal && x>0) {
      result.push(index-width-1);
    }
    if(diagonal && x+1<width) {
      result.push(index-width+1);
    }
  }
  if(y+1<height) {
    result.push(index+width);
    if(diagonal && x>0) {
      result.push(index+width-1);
    }
    if(diagonal && x+1<width) {
      result.push(index+width+1);
    }
  }
  return result;
}

function acquire(first:Raster,second:Raster,threshold:number) {
  const labels=new Uint8Array(first.pixels.length);
  const diffs=new Int32Array(labels.length);
  const counts={stable:0,darkened:0,brightened:0,missing:0,unexpected:0,unobserved:0};
  for(let index=0;index<labels.length;index++) {
    const event=detector(first,second,index,threshold);
    if(event) {
      labels[index]=categories.indexOf(event.kind);
      diffs[index]=event.delta;
      counts[event.kind]++;
    } else {
      counts[first.valid[index]?'stable':'unobserved']++;
    }
  }
  return {labels,diffs,counts};
}

function consume(first:Raster,map:ReturnType<typeof acquire>,queue:Int32Array,
                 start:number,diagonal:boolean):Component {
  const group=map.labels[start];
  const kind=categories[group] as Event['kind'];
  const component=firstMember(start,first.width);
  const covering=new Set<string>();
  let tail=1;
  queue[0]=start;
  map.labels[start]=0;
  for(let head=0;head<tail;head++) {
    const index=queue[head];
    accept(component,index,first.width,{kind,delta:map.diffs[index]});
    const x=index%first.width;
    const y=Math.floor(index/first.width);
    for(const region of first.regions) {
      if(region.x<=x && x<region.x+region.width && region.y<=y && y<region.y+region.height) {
        covering.add(region.id);
      }
    }
    for(const neighbor of neighborhood(first.width,first.height,index,diagonal)) {
      if(map.labels[neighbor]===group) {
        map.labels[neighbor]=0;
        queue[tail++]=neighbor;
      }
    }
  }
  component.regions=[...covering].sort();
  return component;
}

interface Options {
  threshold:number;
  minimumSize:number;
  diagonal:boolean;
  limit:number;
}

export function errorZones(first:Raster,second:Raster,options:Partial<Options>={}) {
  guard(first.width===second.width && first.height===second.height && first.depth===second.depth,
    '差异区要求两个规格相同的影像');
  const threshold=integer(options.threshold??8,1,(1<<first.depth)-1,'误差阈值');
  const minimumSize=integer(options.minimumSize??1,1,first.pixels.length,'差异区最小大小');
  const limit=integer(options.limit??50,1,1000,'差异区返回上限');
  const map=acquire(first,second,threshold);
  const queue=new Int32Array(map.labels.length);
  const componentCounts={darkened:0,brightened:0,missing:0,unexpected:0};
  const kept:(Component & {kind:Event['kind']})[]=[];
  const order=(a:Component,b:Component)=>Number(b.missing+b.unexpected>0)-Number(a.missing+a.unexpected>0)
    || b.regions.length-a.regions.length || b.peak-a.peak || b.count-a.count || a.first-b.first;
  let omitted=0;
  let suppressed=0;
  for(let i=0;i<map.labels.length;i++) {
    const kind=categories[map.labels[i]];
    if(kind==='stable' || kind==='unobserved') {
      continue;
    }
    const here=consume(first,map,queue,i,options.diagonal??false);
    componentCounts[kind]++;
    if(here.count<minimumSize && kind!=='missing' && kind!=='unexpected') {
      suppressed++;
      continue;
    }
    // Keep the evidence after traversal so the public limit doesn't alter
    // whether a neighboring pixel belongs to a component.
    kept.push({...here,kind});
    if(kept.length===limit*2+1) {
      kept.sort(order);
      omitted+=kept.length-limit;
      kept.length=limit;
    }
  }
  kept.sort(order);
  const zones=kept.slice(0,limit).map(row=>({
    kind:row.kind,range:row.rect,pixels:row.count,regions:row.regions,
    boundingOverlap:first.regions.filter(region=>overlap(row.rect,region)).map(region=>region.id),
    maxError:row.peak,meanError:row.signedSum/row.count,
    rms:Math.sqrt(row.squared/row.count),
  }));
  return {threshold,counts:map.counts,componentCounts,suppressed,remaining:omitted+kept.length-zones.length,
    zones,metrics:compare(first,second)};
}
