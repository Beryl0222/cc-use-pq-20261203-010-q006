
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Priority extends Rect {
  id: string;
  weight: number;
}

export interface Raster {
  width: number;
  height: number;
  depth: number;
  pixels: Int32Array;
  valid: Uint8Array;
  regions: Priority[];
}

export class InputError extends Error {}

export function guard(ok: unknown, message: string): asserts ok {
  if (!ok) {
    throw new InputError(message);
  }
}

export function object(value: unknown, name: string): Record<string, unknown> {
  guard(value !== null && typeof value === 'object' && !Array.isArray(value), name+' 应为对象');
  return value as Record<string,unknown>;
}

export function integer(value: unknown, min: number, max: number, name: string): number {
  guard(typeof value==='number' && Number.isSafeInteger(value) && value>=min && value<=max,
    name+' 必须是 '+min+' 至 '+max+' 的整数');
  return value;
}

export function tag(value: unknown, name: string): string {
  guard(typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value),name+' 编号无效');
  return value;
}

export function dimensions(width:unknown,height:unknown,depth:unknown) {
  const w=integer(width,1,2048,'width');
  const h=integer(height,1,2048,'height');
  guard(w*h<=2_000_000,'单幅画格超过处理上限');
  return {width:w,height:h,depth:integer(depth,8,14,'depth')};
}

export function rect(input:unknown,width:number,height:number): Rect {
  const record=object(input,'范围');
  const x=integer(record.x,0,width-1,'x');
  const y=integer(record.y,0,height-1,'y');
  return {x,y,width:integer(record.width,1,width-x,'width'),height:integer(record.height,1,height-y,'height')};
}

export function parseRegions(input:unknown,width:number,height:number):Priority[] {
  guard(Array.isArray(input) && input.length<=32,'重点区域数量超过上限');
  const names=new Set<string>();
  return input.map(raw=>{
    const record=object(raw,'重点区域');
    const id=tag(record.id,'region');
    guard(!names.has(id),'重点区域编号重复');
    names.add(id);
    return {id,...rect(raw,width,height),weight:integer(record.weight,1,16,'weight')};
  }).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}

export function parseRaster(value:unknown):Raster {
  const record=object(value,'影像');
  const {width,height,depth}=dimensions(record.width,record.height,record.depth);
  const {pixels}=record;
  guard(Array.isArray(pixels) && pixels.length===width*height,'像素数量和影像尺寸不一致');
  const values=new Int32Array(pixels.length);
  const valid=new Uint8Array(pixels.length);
  const max=(1<<depth)-1;
  for (let i=0;i<pixels.length;i++) {
    if (pixels[i]!==null) {
      values[i]=integer(pixels[i],0,max,'pixel '+i);
      valid[i]=1;
    }
  }
  return {width,height,depth,pixels:values,valid,regions:parseRegions(record.regions??[],width,height)};
}

export function plain(raster:Raster) {
  return {
    width:raster.width,
    height:raster.height,
    depth:raster.depth,
    regions:raster.regions,
    pixels:Array.from(raster.pixels,(value,i)=>raster.valid[i]?value:null),
  };
}

export function intersects(a:Rect,b:Rect):boolean {
  return a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height;
}

export function overlap(a:Rect,b:Rect):Rect|null {
  const x=Math.max(a.x,b.x);
  const y=Math.max(a.y,b.y);
  const endX=Math.min(a.x+a.width,b.x+b.width);
  const endY=Math.min(a.y+a.height,b.y+b.height);
  return endX>x && endY>y ? {x,y,width:endX-x,height:endY-y} : null;
}

export function crop(source:Raster,area:Rect):Raster {
  const pixels=new Int32Array(area.width*area.height);
  const valid=new Uint8Array(pixels.length);
  for (let y=0;y<area.height;y++) {
    const start=(area.y+y)*source.width+area.x;
    pixels.set(source.pixels.subarray(start,start+area.width),y*area.width);
    valid.set(source.valid.subarray(start,start+area.width),y*area.width);
  }
  const regions=source.regions.flatMap(place=>{
    const clipped=overlap(place,area);
    return clipped ? [{...clipped,x:clipped.x-area.x,y:clipped.y-area.y,id:place.id,weight:place.weight}] : [];
  });
  return {width:area.width,height:area.height,depth:source.depth,pixels,valid,regions};
}

export function imageMask(raster:Raster): Uint8Array {
  const out=new Uint8Array(Math.ceil(raster.valid.length/8));
  for(let i=0;i<raster.valid.length;i++) {
    out[i>>3]|=raster.valid[i]<<(i&7);
  }
  return out;
}

export function maskGrid(bytes:Uint8Array,cells:number):Uint8Array {
  guard(bytes.length===Math.ceil(cells/8),'有效像素位图长度错误');
  if (cells%8!==0) {
    guard(bytes.at(-1)!>>(cells%8)===0,'有效像素位图的填充位非零');
  }
  return Uint8Array.from({length:cells},(_,i)=>(bytes[i>>3]>>(i&7))&1);
}

export function fillValues(raster:Raster):Int32Array {
  const out=raster.pixels.slice();
  // Invalid pixels never become observations. A deterministic neutral fill
  // from valid neighbors reduces the detail coefficients at missing edges.
  let all=0;
  let count=0;
  for(let i=0;i<out.length;i++) {
    if (raster.valid[i]) {
      all+=out[i];
      count++;
    }
  }
  const global=count?Math.round(all/count):0;
  for(let y=0;y<raster.height;y++) {
    let rowTotal=0;
    let rowCount=0;
    for(let x=0;x<raster.width;x++) {
      const i=y*raster.width+x;
      if(raster.valid[i]) {
        rowTotal+=out[i];
        rowCount++;
      }
    }
    const neutral=rowCount?Math.round(rowTotal/rowCount):global;
    for(let x=0;x<raster.width;x++) {
      const i=y*raster.width+x;
      if(!raster.valid[i]) {
        out[i]=neutral;
      }
    }
  }
  return out;
}

export function intersectSample(first:Raster,second:Raster,index:number):boolean {
  return first.valid[index]===1 && second.valid[index]===1;
}
