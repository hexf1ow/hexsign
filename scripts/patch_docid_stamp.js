#!/usr/bin/env node
/*
 * Makes the "HexSign DocumentId: <id>" page stamp idempotent.
 *
 * Problem: the client stamps the doc id in two separate flows (document open /
 * upload-prepare and signing completion). Each call mints its own 10-char id, so
 * the second pass draws a second id straight on top of the first — the header
 * then reads like "dkW5Z0JGw6LC9r5brnEO" and no reader can tell which id is real.
 *
 * Fix: mark the PDF's keyword metadata after the first stamp and skip any later
 * stamp on a document that already carries the marker. pdf-lib keeps keywords
 * through save/load, so the marker survives from the prepare pass to the signing
 * pass and the document ends up with exactly one id.
 *
 * usage: node patch_docid_stamp.js <path-to-main-*.js>
 */
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('usage: node patch_docid_stamp.js <bundle.js>');
  process.exit(2);
}

let src = fs.readFileSync(file, 'utf8');

if (src.includes('HEXSIGN-STAMPED')) {
  console.log('already patched, nothing to do');
  process.exit(0);
}

const start = 'pj=async(e,t,n)=>{';
const end = 'catch(e){console.log(`Err in embed docId on page`,r+1,e?.message)}}';

if (src.split(start).length - 1 !== 1) {
  console.error('anchor not found exactly once: ' + start);
  process.exit(3);
}
if (src.split(end).length - 1 !== 1) {
  console.error('anchor not found exactly once: ' + end);
  process.exit(4);
}

src = src.replace(
  start,
  start + 'try{if(t.getKeywords&&String(t.getKeywords()||``).includes(`HEXSIGN-STAMPED`))return}catch(_){}'
);
src = src.replace(
  end,
  end + 'try{t.setKeywords([`HEXSIGN-STAMPED`])}catch(_){}'
);

fs.writeFileSync(file, src);
console.log('patched: ' + file + ' (' + src.length + ' chars)');
