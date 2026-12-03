
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canopy } from './scene.js';
import { encode } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { layerOffsets } from '../src/codec/archive.js';
import { preview, progression } from '../src/review/inspect.js';
import { compare } from '../src/review/quality.js';
import { Catalog } from '../src/review/catalog.js';
import { plain } from '../src/raster.js';

const original=canopy(63,43,12);
const originalValid=original.valid.reduce((total,value)=>total+value,0);
const settings={levels:4,block:8};
const full=encode(original,settings);
const budget=Math.floor(full.bytes.length*.52);
const partial=encode(original,settings,budget);
const restored=decode(full.bytes);
assert.deepEqual(plain(restored.raster),plain(original));
assert.equal(full.full,true);
assert.equal(partial.full,false);
assert.ok(partial.bytes.length<=budget);
assert.deepEqual(decode(partial.bytes).raster.valid,original.valid);
const offsets=layerOffsets(partial.bytes);
const midpoint=Math.floor(partial.packetCount/2);
const through=partial.bytes.subarray(0,offsets[midpoint]);
const area={x:3,y:3,width:12,height:7};
assert.deepEqual(plain(preview(through,area)),plain(preview(partial.bytes,area,midpoint)));
const measurements=progression(partial.bytes,original,[0,midpoint,partial.packetCount]);
assert.equal(measurements[1].comparison.full.pixels.paired,originalValid);
assert.equal(compare(original,restored.raster).full.pixels.maxError,0);
const dir=mkdtempSync(join(tmpdir(),'canopy-demo-'));
try {
  const first=new Catalog(dir).add('night-a','林间模拟画格',partial.bytes);
  const reread=new Catalog(dir);
  assert.equal(Buffer.compare(reread.get('night-a').bytes,partial.bytes),0);
  assert.equal(reread.audit().unique,1);
  console.log(JSON.stringify({
    observed:originalValid,
    fullBytes:full.bytes.length,
    budget,
    deliveredBytes:partial.bytes.length,
    partialLayers:measurements.map(row=>({packets:row.packets,weightedRegionError:row.comparison.regions[0].pixels.meanAbsoluteError})),
    recoveredHash:first.sha256,
  },null,2));
} finally {
  rmSync(dir,{recursive:true,force:true});
}
