
import assert from 'node:assert/strict';
import test from 'node:test';
import { canopy } from './scene.js';
import { BitWriter, BitReader, ByteReader, Bytes, crc32 } from '../src/codec/bits.js';
import { applyPlane, encodePlane } from '../src/codec/planes.js';
import { layerOffsets, prefix, unpack, wire } from '../src/codec/archive.js';
import { readCoefficients, decode } from '../src/codec/decode.js';
import { encode } from '../src/codec/schedule.js';
import { plain } from '../src/raster.js';
import { compare } from '../src/review/quality.js';
import { inspect, preview, progression } from '../src/review/inspect.js';

const cfg={levels:3,block:4};

test('byte encoding preserves canonical variable integers and checks the standard CRC vector',()=>{
  const writer=new Bytes();
  const values=[0,1,127,128,16383,16384,230000];
  for(const value of values) {
    writer.variable(value);
  }
  const reader=new ByteReader(writer.join());
  assert.deepEqual(values.map(()=>reader.variable(250000)),values);
  assert.equal(reader.remaining,0);
  assert.throws(()=>new ByteReader(Uint8Array.of(128,0)).variable(20),/非规范/);
  assert.throws(()=>new ByteReader(Uint8Array.of(129,1)).variable(120),/溢出/);
  assert.equal(crc32(new TextEncoder().encode('123456789')),0xcbf43926);
});

test('bit reader rejects extra bytes and nonzero padding',()=>{
  const writer=new BitWriter();
  writer.low(23,5);
  writer.bit(1);
  assert.equal(writer.length,6);
  const reader=new BitReader(writer.finish());
  assert.equal(reader.low(5),23);
  assert.equal(reader.bit(),1);
  reader.end();
  const extra=new BitReader(Uint8Array.of(3,0));
  assert.equal(extra.low(2),3);
  assert.throws(()=>extra.end(),/多余字节/);
  const pad=new BitReader(Uint8Array.of(128));
  assert.equal(pad.low(1),0);
  assert.throws(()=>pad.end(),/填充错误/);
});

test('dense and sparse planes retain effective sign and monotonically reduce coefficient error',()=>{
  const dense=Int32Array.from({length:53},(_,i)=>i%2 ? i*27 : -i*19);
  const sparse=Int32Array.from({length:255},(_,i)=>i===0?-2047:i===254?1990:0);
  for(const source of [dense,sparse]) {
    let prior=Infinity;
    const output=new Int32Array(source.length);
    for(let plane=12;plane>=0;plane--) {
      const encoded=encodePlane(source,plane);
      assert.equal(applyPlane(encoded.data,output,plane),encoded.updates);
      const remaining=source.reduce((sum,n,i)=>sum+(n-output[i])**2,0);
      assert.ok(remaining<=prior);
      if(prior!==Infinity) {
        assert.equal(prior-remaining,encoded.distortionDrop);
      }
      prior=remaining;
    }
    assert.deepEqual(output,source);
  }
  assert.equal(encodePlane(sparse,10).data[0],1);
  assert.equal(encodePlane(dense,5).data[0],0);
});

test('malformed dense and sparse bit planes leave the input coefficients unchanged',()=>{
  const values=new Int32Array([0,-8,8]);
  assert.throws(()=>applyPlane(Uint8Array.of(0,31),values,2),/填充|重复/);
  assert.deepEqual([...values],[0,-8,8]);
  assert.throws(()=>applyPlane(Uint8Array.of(1,2,6),values,2),/块|溢出/);
  assert.deepEqual([...values],[0,-8,8]);
  assert.throws(()=>applyPlane(Uint8Array.of(1,3),values,2),/重复记录/);
  assert.deepEqual([...values],[0,-8,8]);
  assert.throws(()=>applyPlane(Uint8Array.of(2,0),values,2),/未知/);
});

test('a full archive recovers every originally observed pixel at each depth and block layout',()=>{
  for(const depth of [8,10,12,14]) {
    const source=canopy(21,25,depth);
    for(const levels of [1,3,6]) {
      const detail=encode(source,{levels,block:7});
      assert.equal(detail.full,true);
      const result=decode(detail.bytes);
      assert.deepEqual(plain(result.raster),plain(source));
      assert.equal(result.unfinishedBlocks,0);
      assert.equal(result.clipped,0);
    }
  }
});

test('limited budgets are enforced by actual encoded bytes with deterministic results',()=>{
  const source=canopy(46,51);
  const headerBytes=prefix(source,cfg).length;
  const complete=encode(source,cfg).bytes.length;
  assert.throws(()=>encode(source,cfg,headerBytes-1),/额度/);
  for(const budget of [headerBytes,headerBytes+11,headerBytes+400,Math.floor((headerBytes+complete)/2)]) {
    const item=encode(source,cfg,budget,true);
    assert.ok(item.bytes.length<=budget);
    assert.deepEqual(item.bytes,encode(source,cfg,budget).bytes);
    const offsets=layerOffsets(item.bytes);
    assert.deepEqual(offsets.slice(1),item.receipts.map(row=>row.end));
    assert.equal(item.packetCount,offsets.length-1);
    assert.deepEqual(decode(item.bytes).raster.valid,source.valid);
    for(const point of item.receipts) {
      assert.equal(Number.isInteger(point.gain),true);
      assert.ok(point.end<=budget);
    }
  }
});

test('splitting at any whole packet preserves the same preview as packet-limited decoding',()=>{
  const source=canopy(15,17);
  const packed=encode(source,cfg,65536);
  const offsets=layerOffsets(packed.bytes);
  for(const cut of [0,1,5,Math.floor(packed.packetCount/2),packed.packetCount]) {
    assert.deepEqual(decode(packed.bytes.slice(0,offsets[cut])),decode(packed.bytes,cut));
  }
  const tracked=progression(packed.bytes,source,[0,2,packed.packetCount]);
  assert.equal(tracked[0].bytes,packed.headerBytes);
  assert.equal(tracked.at(-1)!.comparison.full.pixels.exact,source.valid.reduce((n,v)=>n+v,0));
  assert.throws(()=>progression(packed.bytes,source,[2,1]),/层次必须递增/);
});

test('checksum errors, broken packet framing and unknown coefficient blocks are separate failures',()=>{
  const source=canopy(19,23);
  const archive=encode(source,cfg);
  const header=prefix(source,cfg);
  const brokenMask=archive.bytes.slice();
  brokenMask[header.length-5]^=2;
  assert.throws(()=>unpack(brokenMask),/校验失败/);
  const broken=archive.bytes.slice();
  broken[broken.length-5]^=16;
  assert.throws(()=>unpack(broken),/编码段校验失败/);
  assert.throws(()=>unpack(archive.bytes.slice(0,-1)),/长度/);
  const malformed=new Bytes();
  malformed.append(header);
  malformed.append(wire({block:140000,plane:2,data:Uint8Array.of(1,0)}));
  assert.throws(()=>decode(malformed.join()),/未知系数块/);
});

test('a duplicate or skipped refinement cannot be obscured by a valid packet checksum',()=>{
  const source=canopy(21,19);
  const good=unpack(encode(source,cfg).bytes);
  const item=good.packets[0];
  assert.ok(item.plane>1);
  const builder=new Bytes();
  builder.append(prefix(source,cfg));
  builder.append(wire(item));
  builder.append(wire({...item,plane:item.plane-2}));
  assert.throws(()=>decode(builder.join()),/重复或中断/);
  const duplicate=new Bytes();
  duplicate.append(prefix(source,cfg));
  duplicate.append(wire(item));
  duplicate.append(wire(item));
  assert.throws(()=>decode(duplicate.join()),/重复或中断/);
});

test('local preview has exactly the same samples as a crop from the full selected layer',()=>{
  const source=canopy(21,19);
  const packed=encode(source,cfg);
  const area={x:2,y:4,width:9,height:9};
  const cut=Math.floor(packed.packetCount/4);
  const full=decode(packed.bytes,cut).raster;
  const local=preview(packed.bytes,area,cut);
  for(let y=0;y<local.height;y++) {
    for(let x=0;x<local.width;x++) {
      const i=y*local.width+x;
      const j=(y+area.y)*full.width+x+area.x;
      assert.equal(local.pixels[i],full.pixels[j]);
      assert.equal(local.valid[i],full.valid[j]);
    }
  }
  const info=inspect(packed.bytes,area);
  assert.ok(info.local!.some(item=>item.knownPlanes>0));
  assert.equal(info.bands.reduce((n,b)=>n+b.packetCount,0),packed.packetCount);
  assert.equal(readCoefficients(unpack(packed.bytes),0).state.size,0);
  assert.equal(compare(source,decode(packed.bytes).raster).full.pixels.maxError,0);
});
