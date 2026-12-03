
import { type Priority, type Raster, type Rect } from '../raster.js';

interface Range {
  start:number;
  end:number;
}

function runs(start:number,end:number,has:(i:number)=>boolean):Range[] {
  const result:Range[]=[];
  let first=-1;
  for(let index=start;index<=end;index++) {
    const empty=index<end && !has(index);
    if(empty && first===-1) {
      first=index;
    } else if(!empty && first>=0) {
      result.push({start:first,end:index});
      first=-1;
    }
  }
  return result;
}

interface Bounds {
  row:number;
  column:number;
  length:number;
}

interface Survey {
  total:number;
  observed:number;
  fullRows:number;
  emptyRows:number;
  fullColumns:number;
  emptyColumns:number;
  horizontalGaps:number;
  verticalGaps:number;
  longestHorizontal:Bounds|null;
  longestVertical:Bounds|null;
  measuredBorder:number;
}

function record(area:Rect,mask:Uint8Array,stride:number):Survey {
  const data:Survey={
    total:area.width*area.height,observed:0,fullRows:0,emptyRows:0,fullColumns:0,emptyColumns:0,
    horizontalGaps:0,verticalGaps:0,longestHorizontal:null,longestVertical:null,measuredBorder:0,
  };
  for(let y=area.y;y<area.y+area.height;y++) {
    const row=runs(area.x,area.x+area.width,x=>mask[y*stride+x]===1);
    const missing=row.reduce((n,gap)=>n+gap.end-gap.start,0);
    data.observed+=area.width-missing;
    data.fullRows+=Number(missing===0);
    data.emptyRows+=Number(missing===area.width);
    data.horizontalGaps+=row.length;
    for(const gap of row) {
      const length=gap.end-gap.start;
      if(!data.longestHorizontal || length>data.longestHorizontal.length) {
        data.longestHorizontal={row:y,column:gap.start,length};
      }
    }
  }
  for(let x=area.x;x<area.x+area.width;x++) {
    const column=runs(area.y,area.y+area.height,y=>mask[y*stride+x]===1);
    const missing=column.reduce((n,gap)=>n+gap.end-gap.start,0);
    data.fullColumns+=Number(missing===0);
    data.emptyColumns+=Number(missing===area.height);
    data.verticalGaps+=column.length;
    for(const gap of column) {
      const length=gap.end-gap.start;
      if(!data.longestVertical || length>data.longestVertical.length) {
        data.longestVertical={row:gap.start,column:x,length};
      }
    }
    const bottom=area.y+area.height-1;
    data.measuredBorder+=mask[area.y*stride+x]+(bottom!==area.y?mask[bottom*stride+x]:0);
  }
  for(let y=area.y+1;y<area.y+area.height-1;y++) {
    const right=area.x+area.width-1;
    data.measuredBorder+=mask[y*stride+area.x]+(right!==area.x?mask[y*stride+right]:0);
  }
  return data;
}

function result(data:Survey) {
  const body={...data,ratio:data.observed/data.total};
  const missing=data.total-data.observed;
  const pattern=missing===0?'intact':data.observed===0?'empty':
    data.emptyRows>0 || data.emptyColumns>0?'band-missing':'scattered';
  return {...body,missing,pattern};
}

function summarize(area:Priority,mask:Uint8Array,stride:number) {
  return {id:area.id,area:{x:area.x,y:area.y,width:area.width,height:area.height},
    weight:area.weight,...result(record(area,mask,stride))};
}

export function coverage(raster:Raster) {
  const full={x:0,y:0,width:raster.width,height:raster.height};
  return {full:result(record(full,raster.valid,raster.width)),
    regions:raster.regions.map(region=>summarize(region,raster.valid,raster.width))};
}
