
import { guard } from '../raster.js';

export class BitWriter {
  private bytes:number[]=[];
  private current=0;
  private used=0;
  length=0;

  bit(value:number):void {
    this.current|=(value&1)<<this.used;
    this.used++;
    this.length++;
    if(this.used===8) {
      this.bytes.push(this.current);
      this.used=0;
      this.current=0;
    }
  }

  low(value:number,count:number):void {
    for(let i=0;i<count;i++) {
      this.bit(value>>i);
    }
  }

  finish():Uint8Array {
    return Uint8Array.from(this.used ? [...this.bytes,this.current] : this.bytes);
  }
}

export class BitReader {
  index=0;
  constructor(private readonly source:Uint8Array) {}

  bit():number {
    guard(this.index<this.source.length*8,'位流提前结束');
    const i=this.index++;
    return (this.source[i>>3]>>(i&7))&1;
  }

  low(count:number):number {
    let reached=0;
    for(let bit=0;bit<count;bit++) {
      reached|=this.bit()<<bit;
    }
    return reached;
  }

  end():void {
    const pad=this.source.length*8-this.index;
    guard(pad>=0 && pad<8,'位流存在多余字节');
    if(pad) {
      guard(this.low(pad)===0,'位流尾部填充错误');
    }
  }
}

export class Bytes {
  private readonly parts:Uint8Array[]=[];
  length=0;

  append(chunk:Uint8Array):void {
    this.parts.push(chunk);
    this.length+=chunk.length;
  }

  u8(value:number):void {
    this.append(Uint8Array.of(value));
  }

  u32(value:number):void {
    const bytes=new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0,value,true);
    this.append(bytes);
  }

  variable(value:number):void {
    do {
      const digit=value%128;
      value=Math.floor(value/128);
      this.u8(digit+(value?128:0));
    } while(value);
  }

  join():Uint8Array {
    const out=new Uint8Array(this.length);
    let offset=0;
    for(const part of this.parts) {
      out.set(part,offset);
      offset+=part.length;
    }
    return out;
  }
}

export class ByteReader {
  private index=0;
  constructor(private readonly bytes:Uint8Array) {}

  get remaining():number {
    return this.bytes.length-this.index;
  }

  take(length:number):Uint8Array {
    guard(Number.isSafeInteger(length) && length>=0 && length<=this.remaining,'数据长度与封装不一致');
    const result=this.bytes.subarray(this.index,this.index+length);
    this.index+=length;
    return result;
  }

  u8():number {
    return this.take(1)[0];
  }

  u32():number {
    const bytes=this.take(4);
    return new DataView(bytes.buffer,bytes.byteOffset,4).getUint32(0,true);
  }

  variable(limit:number):number {
    let result=0;
    for(let i=0;i<4;i++) {
      const value=this.u8();
      result+=(value&127)*2**(i*7);
      guard(result<=limit,'变长整数溢出');
      if(value<128) {
        guard(i===0 || value!==0,'存在非规范变长整数');
        return result;
      }
    }
    guard(false,'变长整数过长');
  }
}

const table=Uint32Array.from({length:256},(_,i)=>{
  for(let j=0;j<8;j++) {
    i=(i>>>1)^((i&1)?0xedb88320:0);
  }
  return i;
});

export function crc32(bytes:Uint8Array):number {
  let value=0xffffffff;
  for(const byte of bytes) {
    value=table[(value^byte)&255]^(value>>>8);
  }
  return (value^0xffffffff)>>>0;
}
