
import { dimensions, guard, type Raster } from '../raster.js';

const ascii=new TextEncoder();
const tags=new TextDecoder('ascii');

function whitespace(byte:number) {
  return byte===32 || byte===9 || byte===10 || byte===13 || byte===11 || byte===12;
}

class Lexer {
  private offset=0;

  constructor(private readonly data:Uint8Array) {}

  private skip():void {
    for(;this.offset<this.data.length;) {
      if(whitespace(this.data[this.offset])) {
        this.offset++;
      } else if(this.data[this.offset]===35) {
        while(this.offset<this.data.length && this.data[this.offset]!==10 && this.data[this.offset]!==13) {
          this.offset++;
        }
      } else {
        break;
      }
    }
  }

  token():string|null {
    this.skip();
    if(this.offset===this.data.length) {
      return null;
    }
    const first=this.offset;
    while(this.offset<this.data.length && !whitespace(this.data[this.offset]) && this.data[this.offset]!==35) {
      this.offset++;
      guard(this.offset-first<=32,'PGM 字段过长');
    }
    return tags.decode(this.data.subarray(first,this.offset));
  }

  required():string {
    const word=this.token();
    guard(word!==null,'PGM 提前结束');
    return word;
  }

  body():Uint8Array {
    guard(whitespace(this.data[this.offset]),'PGM 二进制头后需要分隔字节');
    if(this.data[this.offset]===13 && this.data[this.offset+1]===10) {
      this.offset+=2;
    } else {
      this.offset++;
    }
    return this.data.subarray(this.offset);
  }
}

function natural(content:string):number {
  guard(/^\d{1,8}$/.test(content),'PGM 数值无效');
  return Number(content);
}

function formatDepth(max:number):number {
  guard(max>=1 && max<=16383,'PGM 最大灰度超出支持范围');
  return Math.max(8,Math.ceil(Math.log2(max+1)));
}

function binary(bytes:Uint8Array,pixels:Int32Array,max:number) {
  const size=max>255?2:1;
  guard(bytes.length===pixels.length*size,'PGM 像素区字节数不一致');
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  for(let i=0;i<pixels.length;i++) {
    const value=size===1?data.getUint8(i):data.getUint16(i*2);
    guard(value<=max,'PGM 读数超过声明最大值');
    pixels[i]=value;
  }
}

function text(reader:Lexer,pixels:Int32Array,max:number) {
  for(let i=0;i<pixels.length;i++) {
    const value=natural(reader.required());
    guard(value<=max,'PGM 读数超过声明最大值');
    pixels[i]=value;
  }
  guard(reader.token()===null,'PGM 像素过多');
}

export function importPgm(contents:Uint8Array):Raster {
  const reader=new Lexer(contents);
  const format=reader.required();
  guard(format==='P5' || format==='P2','仅支持灰度 PGM P2 和 P5');
  const width=natural(reader.required());
  const height=natural(reader.required());
  const max=natural(reader.required());
  const dim=dimensions(width,height,formatDepth(max));
  const pixels=new Int32Array(width*height);
  if(format==='P5') {
    binary(reader.body(),pixels,max);
  } else {
    text(reader,pixels,max);
  }
  return {...dim,pixels,valid:new Uint8Array(pixels.length).fill(1),regions:[]};
}

export function emitPgm(raster:Raster,kind:'image'|'mask'):Uint8Array {
  const max=kind==='mask'?255:(1<<raster.depth)-1;
  const header=ascii.encode('P5\n'+raster.width+' '+raster.height+'\n'+max+'\n');
  const unit=max>255?2:1;
  const result=new Uint8Array(header.length+raster.pixels.length*unit);
  result.set(header);
  const binary=new DataView(result.buffer,header.length);
  for(let i=0;i<raster.pixels.length;i++) {
    const value=kind==='mask'?raster.valid[i]*255:raster.valid[i]?raster.pixels[i]:0;
    if(unit===1) {
      binary.setUint8(i,value);
    } else {
      binary.setUint16(i*2,value);
    }
  }
  return result;
}

export function applyMask(raster:Raster,mask:Raster):Raster {
  guard(raster.width===mask.width && raster.height===mask.height,'有效位图和图像尺寸不同');
  const pixels=raster.pixels.slice();
  const valid=raster.valid.slice();
  const maximum=(1<<mask.depth)-1;
  for(let i=0;i<valid.length;i++) {
    const bit=mask.pixels[i];
    guard(mask.valid[i]===1 && (bit===0 || bit===maximum),'有效位图需只含黑白值');
    if(!bit) {
      valid[i]=0;
      pixels[i]=0;
    }
  }
  return {...raster,valid,pixels};
}
