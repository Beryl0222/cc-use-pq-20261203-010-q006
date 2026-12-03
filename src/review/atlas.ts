
import { compare } from './quality.js';
import { guard, integer, intersectSample, type Raster, type Rect } from '../raster.js';
import { emitPgm } from './pgm.js';

interface Tile extends Rect {
  paired:number;
  absent:number;
  unexpected:number;
  delta:number;
  squared:number;
  peak:number;
  texture:number;
  originalVariation:number;
}

function geometry(width:number,height:number,edge:number):Rect[] {
  const tiles:Rect[]=[];
  for(let y=0;y<height;y+=edge) {
    for(let x=0;x<width;x+=edge) {
      tiles.push({x,y,width:Math.min(edge,width-x),height:Math.min(edge,height-y)});
    }
  }
  return tiles;
}

function gridStats(source:Raster,observed:Raster,area:Rect):Tile {
  const data:Tile={...area,paired:0,absent:0,unexpected:0,delta:0,squared:0,peak:0,texture:0,originalVariation:0};
  const edges=[
    {shift:1,has:(x:number,y:number)=>x+1<area.x+area.width},
    {shift:source.width,has:(x:number,y:number)=>y+1<area.y+area.height},
  ];
  for(let y=area.y;y<area.y+area.height;y++) {
    for(let x=area.x;x<area.x+area.width;x++) {
      const i=y*source.width+x;
      if(!intersectSample(source,observed,i)) {
        data.absent+=Number(source.valid[i]===1);
        data.unexpected+=Number(observed.valid[i]===1);
        continue;
      }
      const difference=observed.pixels[i]-source.pixels[i];
      data.paired++;
      data.delta+=difference;
      data.squared+=difference*difference;
      data.peak=Math.max(data.peak,Math.abs(difference));
      for(const edge of edges) {
        if(edge.has(x,y) && intersectSample(source,observed,i+edge.shift)) {
          const first=source.pixels[i+edge.shift]-source.pixels[i];
          const second=observed.pixels[i+edge.shift]-observed.pixels[i];
          data.texture+=Math.abs(first-second);
          data.originalVariation+=Math.abs(first);
        }
      }
    }
  }
  return data;
}

function amplitude(rms:number,max:number):number {
  return Math.min(255,Math.round(255*Math.log1p(rms)/Math.log1p(max)));
}

export function atlas(source:Raster,observed:Raster,edge:number) {
  guard(source.width===observed.width && source.height===observed.height && source.depth===observed.depth,
    '差异图需要同样的图像规格');
  integer(edge,2,128,'tile edge');
  const shapes=geometry(source.width,source.height,edge);
  const width=Math.ceil(source.width/edge);
  const height=Math.ceil(source.height/edge);
  const pixels=new Int32Array(shapes.length);
  const valid=new Uint8Array(shapes.length);
  const worst=shapes.map((area,index)=>{
    const tile=gridStats(source,observed,area);
    const rms=tile.paired?Math.sqrt(tile.squared/tile.paired):null;
    valid[index]=tile.paired>0?1:0;
    pixels[index]=rms===null?0:amplitude(rms,(1<<source.depth)-1);
    return {gridX:index%width,gridY:Math.floor(index/width),rect:area,paired:tile.paired,absent:tile.absent,
      unexpected:tile.unexpected,rms,mean:tile.paired?tile.delta/tile.paired:null,peak:tile.peak,
      edgeChange:tile.originalVariation?tile.texture/tile.originalVariation:null};
  });
  const grid:Raster={width,height,depth:8,pixels,valid,regions:[]};
  return {pgm:emitPgm(grid,'image'),mask:emitPgm(grid,'mask'),width,height,edge,
    tiles:worst,overall:compare(source,observed).full};
}
