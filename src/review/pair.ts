import { guard, object, type Priority, type Raster } from '../raster.js';
import { ESTIMATED, MEASURED, MISSING, SATURATED, evidenceTable, kindNames,
  type Calibration, type CalibrationRef, type EvidenceTable } from './calibration.js';

export type CompressionStatus='none'|'measured'|'unknown';

export interface PairSide {
  raster:Raster;
  calibration:Calibration;
  compression:CompressionStatus;
  compressionError:Float64Array|null;
  compressionMax:number|null;
}

interface Reasons {
  estimated:number;
  saturated:number;
  missing:number;
}

class Bucket {
  count=0;
  sum=0;
  min=Infinity;
  max=-Infinity;
  readonly reasons:Reasons={estimated:0,saturated:0,missing:0};

  add(value:number,reason:number):void {
    this.count++;
    this.sum+=value;
    this.min=Math.min(this.min,value);
    this.max=Math.max(this.max,value);
    if(reason===ESTIMATED) {
      this.reasons.estimated++;
    } else if(reason===SATURATED) {
      this.reasons.saturated++;
    } else {
      this.reasons.missing++;
    }
  }

  report() {
    return {count:this.count,
      meanBrightness:this.count?this.sum/this.count:null,
      minBrightness:this.count?this.min:null,
      maxBrightness:this.count?this.max:null,
      otherSideReasons:this.reasons};
  }
}

class AreaStats {
  paired=0;
  unpairedLeft=0;
  unpairedRight=0;
  comparable=0;
  unbounded=0;
  explained=0;
  unexplained=0;
  private sumAbs=0;
  private sumSq=0;
  private peak=0;
  private ratio=0;
  private freeSum=0;
  private freePeak=0;
  readonly leftOnly=new Bucket();
  readonly rightOnly=new Bucket();
  private unsupported=0;
  private readonly pairs=new Map<string,number>();

  add(left:PairSide,right:PairSide,lt:EvidenceTable,rt:EvidenceTable,i:number):void {
    const lv=left.raster.valid[i]===1;
    const rv=right.raster.valid[i]===1;
    if(!lv || !rv) {
      this.unpairedLeft+=Number(lv);
      this.unpairedRight+=Number(rv);
      return;
    }
    this.paired++;
    const lc=left.raster.pixels[i];
    const rc=right.raster.pixels[i];
    const lk=lt.kind[lc];
    const rk=rt.kind[rc];
    if(lk===MEASURED && rk===MEASURED) {
      const diff=lt.a[lc]-rt.a[rc];
      const amount=Math.abs(diff);
      if(left.compression==='unknown' || right.compression==='unknown') {
        this.unbounded++;
        this.freeSum+=amount;
        this.freePeak=Math.max(this.freePeak,amount);
        return;
      }
      const tolerance=lt.b[lc]+rt.b[rc]+
        (left.compressionError?.[i]??0)+(right.compressionError?.[i]??0);
      this.comparable++;
      this.sumAbs+=amount;
      this.sumSq+=diff*diff;
      this.peak=Math.max(this.peak,amount);
      this.ratio=Math.max(this.ratio,amount/tolerance);
      if(amount<=tolerance+1e-9) {
        this.explained++;
      } else {
        this.unexplained++;
      }
      return;
    }
    if(lk===MEASURED) {
      this.leftOnly.add(lt.a[lc],rk);
      return;
    }
    if(rk===MEASURED) {
      this.rightOnly.add(rt.a[rc],lk);
      return;
    }
    this.unsupported++;
    const key=kindNames[lk]+'-'+kindNames[rk];
    this.pairs.set(key,(this.pairs.get(key)??0)+1);
  }

  report() {
    const reasonPairs:Record<string,number>={};
    for(const key of [...this.pairs.keys()].sort()) {
      reasonPairs[key]=this.pairs.get(key)!;
    }
    return {
      paired:this.paired,
      unpairedLeft:this.unpairedLeft,
      unpairedRight:this.unpairedRight,
      comparable:this.comparable,
      unbounded:this.unbounded,
      explained:this.explained,
      unexplained:this.unexplained,
      meanAbsDiff:this.comparable?this.sumAbs/this.comparable:null,
      rmsDiff:this.comparable?Math.sqrt(this.sumSq/this.comparable):null,
      maxAbsDiff:this.comparable?this.peak:null,
      maxToleranceRatio:this.comparable?this.ratio:null,
      unboundedMeanAbsDiff:this.unbounded?this.freeSum/this.unbounded:null,
      unboundedMaxAbsDiff:this.unbounded?this.freePeak:null,
      leftSupported:this.leftOnly.report(),
      rightSupported:this.rightOnly.report(),
      unsupported:{count:this.unsupported,reasonPairs},
    };
  }
}

export interface SegmentUse {
  from:number;
  to:number;
  kind:string;
  pixels:number;
  regions:string[];
}

function segmentUse(side:PairSide,table:EvidenceTable,regions:readonly Priority[]):SegmentUse[] {
  const counts=new Map<number,number>();
  const hits=new Map<number,Set<string>>();
  const {width,valid,pixels}=side.raster;
  for(let i=0;i<valid.length;i++) {
    if(!valid[i] || table.kind[pixels[i]]===MEASURED) {
      continue;
    }
    const seg=table.segment[pixels[i]];
    counts.set(seg,(counts.get(seg)??0)+1);
    const x=i%width;
    const y=Math.floor(i/width);
    for(const region of regions) {
      if(x>=region.x && x<region.x+region.width && y>=region.y && y<region.y+region.height) {
        let set=hits.get(seg);
        if(!set) {
          hits.set(seg,set=new Set());
        }
        set.add(region.id);
      }
    }
  }
  return [...counts.keys()].sort((a,b)=>a-b).map(seg=>{
    const source=side.calibration.segments[seg];
    return {from:source.from,to:source.to,kind:source.kind,pixels:counts.get(seg)!,
      regions:[...(hits.get(seg)??[])].sort()};
  });
}

export interface PairReport {
  mode:'calibrated';
  left:CalibrationRef&{depth:number;compression:CompressionStatus;compressionMaxError:number|null};
  right:CalibrationRef&{depth:number;compression:CompressionStatus;compressionMaxError:number|null};
  verdict:'compatible'|'discrepancy'|'insufficient-evidence';
  full:ReturnType<AreaStats['report']>;
  regions:({id:string}&ReturnType<AreaStats['report']>)[];
  insufficientEvidence:{left:SegmentUse[];right:SegmentUse[]};
}

function sideReport(side:PairSide) {
  const {id,version,sha256,depth}=side.calibration;
  return {id,version,sha256,depth,compression:side.compression,compressionMaxError:side.compressionMax};
}

// Compares two decoded frames in physical brightness. Only pixel pairs where
// both sides fall in measured calibration segments enter the common error
// pool; pairs where exactly one side still has support are reported
// independently per side, and pairs with no support are only counted with
// their reasons, so weak evidence can never hide inside a shared average.
export function pairReview(left:PairSide,right:PairSide):PairReport {
  guard(left.raster.width===right.raster.width && left.raster.height===right.raster.height,
    '成对复核需要相同尺寸的画格');
  const lt=evidenceTable(left.calibration);
  const rt=evidenceTable(right.calibration);
  const {width,height}=left.raster;
  const areas=[{id:'frame',x:0,y:0,width,height},
    ...left.raster.regions.map(region=>({id:region.id,x:region.x,y:region.y,
      width:region.width,height:region.height}))];
  const reports=areas.map(area=>{
    const stats=new AreaStats();
    for(let y=area.y;y<area.y+area.height;y++) {
      for(let x=area.x;x<area.x+area.width;x++) {
        stats.add(left,right,lt,rt,y*width+x);
      }
    }
    return stats.report();
  });
  const full=reports[0];
  const verdict=full.unexplained>0?'discrepancy':
    full.comparable===0 || full.unbounded>0?'insufficient-evidence':'compatible';
  return {
    mode:'calibrated',
    left:sideReport(left),
    right:sideReport(right),
    verdict,
    full,
    regions:reports.slice(1).map((report,index)=>({id:areas[index+1].id,...report})),
    insufficientEvidence:{
      left:segmentUse(left,lt,left.raster.regions),
      right:segmentUse(right,rt,right.raster.regions),
    },
  };
}

// Maps the actual compression error of a decoded frame into brightness units
// using the local calibration scale, so the reviewer can see whether an
// observed difference is explained by compression plus calibration error.
export function compressionDelta(original:Raster,decoded:Raster,calibration:Calibration):
  {error:Float64Array;max:number} {
  guard(original.width===decoded.width && original.height===decoded.height &&
    original.depth===decoded.depth,'原图与解码画格的尺寸或位深不一致');
  const table=evidenceTable(calibration);
  const error=new Float64Array(original.pixels.length);
  let max=0;
  for(let i=0;i<original.pixels.length;i++) {
    if(!original.valid[i] || !decoded.valid[i]) {
      continue;
    }
    const delta=Math.abs(original.pixels[i]-decoded.pixels[i]);
    if(delta && table.kind[decoded.pixels[i]]===MEASURED) {
      error[i]=delta*table.scale[decoded.pixels[i]];
      max=Math.max(max,error[i]);
    }
  }
  return {error,max};
}

interface PreviousShape {
  verdict:string;
  leftSha256:string;
  rightSha256:string;
}

function previousShape(value:unknown):PreviousShape {
  const row=object(value,'既往复核结论');
  guard(row.mode==='calibrated','既往结论不是标定复核报告');
  const left=object(row.left,'既往左侧标定');
  const right=object(row.right,'既往右侧标定');
  const sha=(v:unknown)=> {
    guard(typeof v==='string' && /^[a-f0-9]{64}$/.test(v),'既往结论的标定摘要无效');
    return v;
  };
  guard(typeof row.verdict==='string','既往结论缺少判定');
  return {verdict:row.verdict,leftSha256:sha(left.sha256),rightSha256:sha(right.sha256)};
}

// Attaches a previously confirmed report without altering it. If the current
// review uses different calibration content, the change is stated explicitly
// instead of silently reusing the old conclusion.
export function attachPrevious<T extends PairReport>(report:T,raw:unknown):
  T&{previous:PreviousShape;calibrationChanged:boolean;verdictChanged:boolean} {
  const previous=previousShape(raw);
  const calibrationChanged=previous.leftSha256!==report.left.sha256 ||
    previous.rightSha256!==report.right.sha256;
  return {...report,previous,calibrationChanged,verdictChanged:previous.verdict!==report.verdict};
}
