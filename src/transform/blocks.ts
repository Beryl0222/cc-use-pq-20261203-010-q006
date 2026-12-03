
import { type Band, type Layout, stencil } from './lifting.js';
import { integer, intersects, type Priority, type Rect } from '../raster.js';

export interface Block extends Rect {
  id:number;
  band:Band;
  support:Rect;
}

export function partition(plan:Layout,edge:number):Block[] {
  integer(edge,4,64,'block');
  const blocks:Block[]=[];
  for(const band of plan.bands) {
    for(let y=0;y<band.height;y+=edge) {
      for(let x=0;x<band.width;x+=edge) {
        const width=Math.min(edge,band.width-x);
        const height=Math.min(edge,band.height-y);
        const low=stencil(band,x,y,plan.width,plan.height);
        const high=stencil(band,x+width-1,y+height-1,plan.width,plan.height);
        const support={x:low.x,y:low.y,width:high.x+high.width-low.x,height:high.y+high.height-low.y};
        blocks.push({id:blocks.length,band,x,y,width,height,support});
      }
    }
  }
  return blocks;
}

export function cursors(block:Block,stride:number):number[] {
  const result=new Array<number>(block.width*block.height);
  const offset=(block.band.y+block.y)*stride+block.band.x+block.x;
  let p=0;
  for(let y=0;y<block.height;y++) {
    for(let x=0;x<block.width;x++) {
      result[p++]=offset+y*stride+x;
    }
  }
  return result;
}

export interface BlockSummary {
  block:number;
  coefficients:number;
  peak:number;
  energy:number;
  nonzero:number;
  meanAbs:number;
  protectedBy:string[];
  multiplier:number;
}

export function impact(block:Block,regions:Priority[]) {
  const matches=regions.filter(area=>intersects(area,block.support));
  return {protectedBy:matches.map(area=>area.id),multiplier:Math.max(1,...matches.map(area=>area.weight))};
}

export function summarize(block:Block,stride:number,coefficients:Int32Array,regions:Priority[]):BlockSummary {
  let peak=0;
  let energy=0;
  let nonzero=0;
  let absolute=0;
  const points=cursors(block,stride);
  for(const offset of points) {
    const value=Math.abs(coefficients[offset]);
    peak=Math.max(peak,value);
    energy+=value*value;
    absolute+=value;
    nonzero+=Number(value!==0);
  }
  return {block:block.id,coefficients:points.length,peak,energy,nonzero,meanAbs:absolute/points.length,...impact(block,regions)};
}

export function topBit(value:number):number {
  return value===0?-1:31-Math.clz32(value);
}

export function regionEnergy(blocks:Block[],summaries:BlockSummary[],regions:Priority[]) {
  return regions.map(region=>{
    const levels=new Map<string,{band:string;blocks:number;energy:number;nonzero:number}>();
    let coefficients=0;
    for(const block of blocks) {
      if(!intersects(region,block.support)) {
        continue;
      }
      const row=summaries[block.id];
      const label=block.band.orientation+block.band.level;
      const previous=levels.get(label)??{band:label,blocks:0,energy:0,nonzero:0};
      previous.blocks++;
      previous.energy+=row.energy;
      previous.nonzero+=row.nonzero;
      coefficients+=row.coefficients;
      levels.set(label,previous);
    }
    return {region:region.id,weight:region.weight,coefficients,bands:[...levels.values()]};
  });
}
