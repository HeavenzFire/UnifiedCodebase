'use strict';
const crypto=require('node:crypto');
const zlib=require('node:zlib');
const field=require('./729-field.cjs');
const MIRROR=369, STATES=729, FRAME=963, HEADER=55, MAGIC=Buffer.from('H369');
function reverseBlocks(b){const o=Buffer.alloc(b.length);for(let s=0;s<b.length;s+=MIRROR){const e=Math.min(s+MIRROR,b.length);for(let l=s,r=e-1;l<=r;l++,r--){o[l]=b[r];o[r]=b[l];}}return o;}
function encode(input){
 if(!Buffer.isBuffer(input))throw new TypeError('input must be a Buffer');
 if(input.length>0xffffffff)throw new RangeError('input exceeds v1 length limit');
 const compressed=zlib.deflateRawSync(input,{level:9});
 if(compressed.length>0xffffffff)throw new RangeError('compressed stream exceeds v1 length limit');
 const mirrored=reverseBlocks(compressed);
 const packed=field.packIndices(Array.from(mirrored));
 const digest=crypto.createHash('sha256').update(input).digest();
 const frames=Math.ceil(packed.length/FRAME), h=Buffer.alloc(HEADER);
 MAGIC.copy(h);h.writeUInt8(1,4);h.writeUInt16BE(MIRROR,5);h.writeUInt16BE(STATES,7);h.writeUInt16BE(FRAME,9);
 h.writeUInt32BE(input.length,11);h.writeUInt32BE(compressed.length,15);digest.copy(h,19);h.writeUInt32BE(frames,51);
 const parts=[h];for(let p=0;p<packed.length;p+=FRAME){const f=packed.subarray(p,Math.min(p+FRAME,packed.length)),n=Buffer.alloc(2);n.writeUInt16BE(f.length);parts.push(n,f);}
 const wire=Buffer.concat(parts);
 return {wire,metrics:Object.freeze({inputBytes:input.length,deflateBytes:compressed.length,fieldBytes:packed.length,wireBytes:wire.length,ratio:wire.length?input.length/wire.length:1,savedFraction:input.length?1-wire.length/input.length:0,sourceSha256:digest.toString('hex')})};
}
function decode(wire,{maxOutputBytes=64*1024*1024}={}){
 if(!Buffer.isBuffer(wire))throw new TypeError('wire must be a Buffer');
 if(!Number.isSafeInteger(maxOutputBytes)||maxOutputBytes<0)throw new RangeError('invalid maxOutputBytes');
 if(wire.length<HEADER)throw new RangeError('truncated header');
 if(!wire.subarray(0,4).equals(MAGIC))throw Error('invalid magic');
 if(wire.readUInt8(4)!==1||wire.readUInt16BE(5)!==MIRROR||wire.readUInt16BE(7)!==STATES||wire.readUInt16BE(9)!==FRAME)throw Error('unsupported carrier parameters');
 const original=wire.readUInt32BE(11),count=wire.readUInt32BE(15),digest=wire.subarray(19,51),frames=wire.readUInt32BE(51);
 if(original>maxOutputBytes)throw RangeError('declared output exceeds configured limit');
 const packedLen=Math.ceil(count*field.BITS_PER_STATE/8),expectedFrames=Math.ceil(packedLen/FRAME);
 if(frames!==expectedFrames)throw RangeError('noncanonical frame count');
 const parts=[];let pos=HEADER,total=0;
 for(let i=0;i<frames;i++){if(pos+2>wire.length)throw RangeError('truncated frame length');const n=wire.readUInt16BE(pos);pos+=2;const want=Math.min(FRAME,packedLen-total);if(!n||n!==want)throw RangeError('noncanonical frame length');if(pos+n>wire.length)throw RangeError('truncated frame');parts.push(wire.subarray(pos,pos+n));pos+=n;total+=n;}
 if(pos!==wire.length||total!==packedLen)throw RangeError('trailing or missing carrier bytes');
 const symbols=field.unpackIndices(Buffer.concat(parts),count);
 if(symbols.some(x=>x>255))throw RangeError('field symbol is not a byte');
 const compressed=reverseBlocks(Buffer.from(symbols));
 const output=zlib.inflateRawSync(compressed,{maxOutputLength:maxOutputBytes});
 if(output.length!==original)throw Error('decoded length mismatch');
 const actual=crypto.createHash('sha256').update(output).digest();
 if(!crypto.timingSafeEqual(actual,digest))throw Error('source SHA-256 mismatch');
 return output;
}
module.exports=Object.freeze({MIRROR_BLOCK_BYTES:MIRROR,FIELD_STATES:STATES,CARRIER_FRAME_BYTES:FRAME,reverseBlocks,encode,decode});
