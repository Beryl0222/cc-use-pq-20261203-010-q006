import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { guard, integer, object, tag, type Raster, type Rect } from '../raster.js';
import { atomic, smallFile } from './catalog.js';

// A calibration document maps stored integer code values of one bit depth to
// physical brightness. Every code in [0, 2^depth) belongs to exactly one
// segment, so a reviewer can verify coverage directly from the document:
// - measured: linear brightness ramp across the code range plus an absolute
//   uncertainty, both in brightness units;
// - estimated: only an estimated brightness interval remains;
// - saturated: the instrument saturated, only a lower bound is known;
// - missing: no data was recorded for those codes.
export type SegmentKind='measured'|'estimated'|'saturated'|'missing';

export interface Segment {
  from:number;
  to:number;
  kind:SegmentKind;
  low:number|null;
  high:number|null;
  uncertainty:number|null;
  floor:number|null;
}

export interface Calibration {
  id:string;
  version:string;
  depth:number;
  segments:Segment[];
  sha256:string;
}

export interface CalibrationRef {
  id:string;
  version:string;
  sha256:string;
}

export const MEASURED=0;
export const ESTIMATED=1;
export const SATURATED=2;
export const MISSING=3;
export const kindNames=['measured','estimated','saturated','missing'] as const;

const maxBrightness=1e9;

function brightness(value:unknown,name:string):number {
  guard(typeof value==='number' && Number.isFinite(value) && value>=0 && value<=maxBrightness,
    name+' 应为有限非负亮度');
  return value;
}

function range(value:unknown,name:string):[number,number] {
  guard(Array.isArray(value) && value.length===2,name+' 应为 [下限, 上限] 亮度区间');
  const low=brightness(value[0],name+'下限');
  const high=brightness(value[1],name+'上限');
  guard(high>=low,name+'上限不能低于下限');
  return [low,high];
}

function segment(raw:unknown,max:number):Segment {
  const row=object(raw,'标定段');
  const from=integer(row.from,0,max,'标定段起点');
  const to=integer(row.to,from,max,'标定段终点');
  const kind=row.kind;
  guard(typeof kind==='string'&&(kindNames as readonly string[]).includes(kind),'未知标定段类型 '+String(kind));
  const allowed:Record<SegmentKind,string[]>={
    measured:['from','to','kind','brightness','uncertainty'],
    estimated:['from','to','kind','brightness'],
    saturated:['from','to','kind','brightnessFloor'],
    missing:['from','to','kind'],
  };
  for(const key of Object.keys(row)) {
    guard(allowed[kind as SegmentKind].includes(key),'标定段存在多余字段 '+key);
  }
  if(kind==='measured') {
    const [low,high]=range(row.brightness,'实测亮度区间');
    guard(from<to || low===high,'单灰度实测段的亮度区间必须退化为一点');
    const uncertainty=row.uncertainty;
    guard(typeof uncertainty==='number' && Number.isFinite(uncertainty) && uncertainty>0 &&
      uncertainty<=maxBrightness,'实测段不确定度应为正有限数');
    return {from,to,kind,low,high,uncertainty,floor:null};
  }
  if(kind==='estimated') {
    const [low,high]=range(row.brightness,'估测亮度区间');
    return {from,to,kind,low,high,uncertainty:null,floor:null};
  }
  if(kind==='saturated') {
    return {from,to,kind,low:null,high:null,uncertainty:null,floor:brightness(row.brightnessFloor,'饱和下限')};
  }
  return {from,to,kind:'missing',low:null,high:null,uncertainty:null,floor:null};
}

export function parseCalibration(value:unknown):Omit<Calibration,'sha256'> {
  const row=object(value,'标定');
  const id=tag(row.id,'标定');
  const version=tag(row.version,'标定版本');
  const depth=integer(row.depth,8,14,'depth');
  const max=(1<<depth)-1;
  guard(Array.isArray(row.segments) && row.segments.length>=1 && row.segments.length<=64,'标定段数量无效');
  const segments=row.segments.map(item=>segment(item,max));
  guard(segments[0].from===0,'标定必须从灰度 0 开始');
  for(let i=1;i<segments.length;i++) {
    guard(segments[i].from===segments[i-1].to+1,'标定段必须连续且不重叠');
  }
  guard(segments.at(-1)!.to===max,'标定必须覆盖到灰度上限');
  return {id,version,depth,segments};
}

export function canonical(calibration:Omit<Calibration,'sha256'>):string {
  const segments=calibration.segments.map(seg=>{
    const base={from:seg.from,to:seg.to,kind:seg.kind};
    if(seg.kind==='measured') {
      return {...base,brightness:[seg.low,seg.high],uncertainty:seg.uncertainty};
    }
    if(seg.kind==='estimated') {
      return {...base,brightness:[seg.low,seg.high]};
    }
    if(seg.kind==='saturated') {
      return {...base,brightnessFloor:seg.floor};
    }
    return base;
  });
  return JSON.stringify({id:calibration.id,version:calibration.version,
    depth:calibration.depth,segments})+'\n';
}

export function hashCalibration(calibration:Omit<Calibration,'sha256'>):string {
  return createHash('sha256').update(canonical(calibration)).digest('hex');
}

// Per-code lookup table so pair review does not rescan segments per pixel.
export interface EvidenceTable {
  kind:Uint8Array;
  a:Float64Array;
  b:Float64Array;
  scale:Float64Array;
  segment:Int32Array;
}

export function evidenceTable(calibration:{depth:number;segments:Segment[]}):EvidenceTable {
  const size=1<<calibration.depth;
  const kind=new Uint8Array(size).fill(MISSING);
  const a=new Float64Array(size);
  const b=new Float64Array(size);
  const scale=new Float64Array(size);
  const owner=new Int32Array(size).fill(-1);
  calibration.segments.forEach((seg,index)=>{
    for(let code=seg.from;code<=seg.to;code++) {
      owner[code]=index;
      if(seg.kind==='measured') {
        const span=seg.to-seg.from;
        const t=span===0?0:(code-seg.from)/span;
        kind[code]=MEASURED;
        a[code]=seg.low!+(seg.high!-seg.low!)*t;
        b[code]=seg.uncertainty!;
        scale[code]=span===0?0:(seg.high!-seg.low!)/span;
      } else if(seg.kind==='estimated') {
        kind[code]=ESTIMATED;
        a[code]=seg.low!;
        b[code]=seg.high!;
      } else if(seg.kind==='saturated') {
        kind[code]=SATURATED;
        a[code]=seg.floor!;
      }
    }
  });
  return {kind,a,b,scale,segment:owner};
}

export interface Support {
  pixels:number;
  measured:number;
  estimated:number;
  saturated:number;
  missing:number;
}

export function support(raster:Raster,table:EvidenceTable,area?:Rect):Support {
  const box=area??{x:0,y:0,width:raster.width,height:raster.height};
  const result:Support={pixels:0,measured:0,estimated:0,saturated:0,missing:0};
  for(let y=box.y;y<box.y+box.height;y++) {
    for(let x=box.x;x<box.x+box.width;x++) {
      const i=y*raster.width+x;
      if(!raster.valid[i]) {
        continue;
      }
      result.pixels++;
      switch(table.kind[raster.pixels[i]]) {
        case MEASURED: result.measured++; break;
        case ESTIMATED: result.estimated++; break;
        case SATURATED: result.saturated++; break;
        default: result.missing++;
      }
    }
  }
  return result;
}

interface StoreEntry {
  id:string;
  version:string;
  sha256:string;
  depth:number;
  importedAt:string;
}

interface StoreIndex {
  schema:1;
  calibrations:StoreEntry[];
}

function digest(value:unknown):string {
  guard(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'摘要格式无效');
  return value;
}

function storeEntry(raw:unknown):StoreEntry {
  const row=object(raw,'标定条目');
  const importedAt=row.importedAt;
  guard(typeof importedAt==='string' && Number.isFinite(Date.parse(importedAt)),'导入时间无效');
  return {id:tag(row.id,'标定'),version:tag(row.version,'标定版本'),
    sha256:digest(row.sha256),depth:integer(row.depth,8,14,'depth'),importedAt};
}

function parseIndex(value:unknown):StoreIndex {
  const row=object(value,'标定目录');
  guard(row.schema===1 && Array.isArray(row.calibrations) && row.calibrations.length<=1000,'不支持的标定目录');
  const entries=row.calibrations.map(storeEntry);
  guard(new Set(entries.map(item=>item.id+' '+item.version)).size===entries.length,'标定目录存在重复版本');
  return {schema:1,calibrations:entries};
}

// Content-addressed, append-only calibration store. A given id@version can
// never be redefined: re-importing identical content is idempotent, different
// content under the same version is rejected, so updating a calibration means
// adding a new version and previously bound frames keep their evidence chain.
export class CalibrationStore {
  readonly directory:string;
  private readonly indexFile:string;

  constructor(directory:string) {
    this.directory=resolve(directory);
    this.indexFile=join(this.directory,'index.json');
  }

  private load():StoreIndex {
    try {
      return parseIndex(JSON.parse(smallFile(this.indexFile,4*1024*1024).toString('utf-8')));
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==='ENOENT') {
        return {schema:1,calibrations:[]};
      }
      throw error;
    }
  }

  private file(sha256:string):string {
    return join(this.directory,'calibrations',digest(sha256)+'.json');
  }

  private read(entry:StoreEntry):Calibration {
    const bytes=smallFile(this.file(entry.sha256),1024*1024);
    guard(createHash('sha256').update(bytes).digest('hex')===entry.sha256,'标定文件与目录摘要不一致');
    let value:unknown;
    try {
      value=JSON.parse(bytes.toString('utf-8'));
    } catch {
      guard(false,'标定文件内容无效 '+entry.id);
    }
    const parsed=parseCalibration(value);
    guard(parsed.id===entry.id && parsed.version===entry.version && parsed.depth===entry.depth,
      '标定文件与目录记录不符');
    return {...parsed,sha256:entry.sha256};
  }

  import(value:unknown,now=new Date()):StoreEntry&{segments:number} {
    const parsed=parseCalibration(value);
    const sha256=hashCalibration(parsed);
    mkdirSync(join(this.directory,'calibrations'),{recursive:true});
    const current=this.load();
    const prior=current.calibrations.find(item=>item.id===parsed.id && item.version===parsed.version);
    if(prior) {
      guard(prior.sha256===sha256,'标定版本已存在且内容不同 '+parsed.id+'@'+parsed.version);
      this.read(prior);
      return {...prior,segments:parsed.segments.length};
    }
    guard(current.calibrations.length<1000,'标定目录已满');
    const target=this.file(sha256);
    if(!existsSync(target)) {
      atomic(target,canonical(parsed));
    }
    const entry:StoreEntry={id:parsed.id,version:parsed.version,sha256,depth:parsed.depth,
      importedAt:now.toISOString()};
    current.calibrations.push(entry);
    atomic(this.indexFile,JSON.stringify(current,null,2)+'\n');
    return {...entry,segments:parsed.segments.length};
  }

  list():StoreEntry[] {
    return this.load().calibrations;
  }

  get(id:string,version:string):Calibration {
    const entry=this.load().calibrations.find(item=>item.id===id && item.version===version);
    guard(entry,'标定不存在 '+id+'@'+version);
    return this.read(entry);
  }

  resolve(ref:CalibrationRef):Calibration {
    const calibration=this.get(ref.id,ref.version);
    guard(calibration.sha256===ref.sha256,'画格绑定的标定摘要与库中内容不一致');
    return calibration;
  }
}
