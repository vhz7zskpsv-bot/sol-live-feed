#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');

// Read-only recent-signature backfill for Tensor program activity.
// This is a diagnostic only: it does not create orders or submit transactions.
const PROGRAMS = [
  { name: 'Tensor Marketplace', id: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp' },
  { name: 'Tensor AMM', id: 'TAMM6ub33ij1mbetoMyVBLeKY5iP41i4UPUJQGkhfsg' }
];
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const LIMIT = Math.min(50, Math.max(10, Number(process.env.TENSOR_BACKFILL_LIMIT) || 30));
const TX_LIMIT = Math.min(16, Math.max(4, Number(process.env.TENSOR_BACKFILL_TX_LIMIT) || 12));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function rpc(method, params) {
  let error;
  for (let i=0;i<4;i++) {
    try {
      const response=await fetch(RPC_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:method,method,params}),signal:AbortSignal.timeout(15000)});
      const body=await response.json();
      if(response.status===429 || /rate.?limit|too many requests/i.test(body.error?.message||'')) throw Object.assign(new Error(body.error?.message||'RPC rate limited'),{retry:true});
      if(!response.ok || body.error) throw new Error(body.error?.message||'RPC HTTP '+response.status);
      return body.result;
    } catch(e) { error=e; if(i===3 || !e.retry) break; await sleep(1000*2**i); }
  }
  throw error;
}
function decodeBase58(value) {
  const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number=0n;
  for(const char of value){const digit=alphabet.indexOf(char);if(digit<0)throw new Error('Invalid base58');number=number*58n+BigInt(digit);}
  const bytes=[];
  while(number>0n){bytes.unshift(Number(number&255n));number>>=8n;}
  let zeros=0;while(zeros<value.length&&value[zeros]==='1')zeros++;
  return Buffer.from([...Array(zeros).fill(0),...bytes]);
}
function encodeBase58(buffer) {
  let number=0n;for(const byte of buffer)number=(number<<8n)+BigInt(byte);
  let encoded='';const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  while(number>0n){const digit=Number(number%58n);encoded=alphabet[digit]+encoded;number/=58n;}
  let zeros=0;while(zeros<buffer.length&&buffer[zeros]===0)zeros++;
  return '1'.repeat(zeros)+(encoded||'');
}
function instructionNames(logs=[]) {
  return [...new Set(logs.map(line=>line.match(/Program log: Instruction: ([A-Za-z0-9_]+)/)?.[1]).filter(Boolean))];
}
function tokenDeltas(meta) {
  const m=new Map();
  for(const b of meta?.preTokenBalances||[]) m.set(b.accountIndex+':'+b.mint,{mint:b.mint,owner:b.owner||null,before:Number(b.uiTokenAmount?.uiAmountString||0),after:0});
  for(const b of meta?.postTokenBalances||[]) { const k=b.accountIndex+':'+b.mint; const x=m.get(k)||{mint:b.mint,owner:b.owner||null,before:0,after:0}; x.after=Number(b.uiTokenAmount?.uiAmountString||0); x.owner=x.owner||b.owner||null; m.set(k,x); }
  return [...m.values()].map(x=>({mint:x.mint,owner:x.owner,delta:Number((x.after-x.before).toFixed(9))})).filter(x=>x.delta!==0).slice(0,16);
}
async function main(){
  const collected=[];
  for(const p of PROGRAMS){
    try{
      const sigs=await rpc('getSignaturesForAddress',[p.id,{limit:LIMIT,commitment:'confirmed'}]);
      const rows=(sigs||[]).map(x=>({...x,program:p.name,programId:p.id}));
      collected.push(...rows);
      console.log(JSON.stringify({stage:'recent-signatures',program:p.name,requested:LIMIT,returned:rows.length,failed:rows.filter(x=>x.err).length,oldestBlockTime:rows.at(-1)?.blockTime||null,newest:rows[0]?.signature||null}));
    }catch(e){console.log(JSON.stringify({stage:'recent-signatures',program:p.name,error:e.message}));}
    await sleep(700);
  }
  const unique=[...new Map(collected.map(x=>[x.signature,x])).values()];
  const perProgram=Math.max(2,Math.floor((TX_LIMIT-2)/PROGRAMS.length));
  // Known real trade signatures captured in earlier successful live runs.
  // Keep these as regression fixtures so both event decoders stay exercised
  // even when the newest public-RPC window is dominated by bids/edits.
  const fixtures=[
    {signature:'4buLVsRkknzyRQ2EntCzHDGRkTsgFDw2YfUGGCbVai47Vm1t6KZyXW7F1ydwxhdbXJSuU5YE3kf7ck9zo4NSkRCA',program:'Tensor Marketplace',programId:PROGRAMS[0].id,fixture:true},
    {signature:'46Be13BgmZKNbwGV4kWJVbLdXUV2orcLT1f796E2ttLsVBMMYTpqimjxRMKQkyByx1ppbsZq8vYutRjh4FuB9igF',program:'Tensor AMM',programId:PROGRAMS[1].id,fixture:true}
  ];
  const selected=[...new Map([
    ...PROGRAMS.flatMap(p=>unique.filter(x=>x.program===p.name&&!x.err).slice(0,perProgram)),
    ...fixtures
  ].map(x=>[x.signature,x])).values()];
  let ok=0,missing=0,errors=0,fixturePassed=0,fixtureFailures=0;
  for(const s of selected){
    await sleep(600);
    try{
      const tx=await rpc('getTransaction',[s.signature,{commitment:'confirmed',encoding:'jsonParsed',maxSupportedTransactionVersion:1}]);
      if(!tx){missing++;continue;}
      ok++;
      const logs=tx.meta?.logMessages||[];
      const names=instructionNames(logs);
      const allIx=[...(tx.transaction?.message?.instructions||[]),...(tx.meta?.innerInstructions||[]).flatMap(x=>x.instructions||[])];
      const keys=(tx.transaction?.message?.accountKeys||[]).map(x=>typeof x==='string'?x:x.pubkey);
      const invoked=[...new Set(allIx.map(ix=>ix.programId||keys[ix.programIdIndex]||'').filter(Boolean))];
      const nativeLamportDeltas=(tx.meta?.postBalances||[]).map((after,i)=>({
        account:keys[i]||null,deltaLamports:after-(tx.meta?.preBalances?.[i]||0)
      })).filter(x=>x.deltaLamports!==0).sort((a,b)=>Math.abs(b.deltaLamports)-Math.abs(a.deltaLamports)).slice(0,12);
      const solTransfers=(tx.meta?.innerInstructions||[]).flatMap(group=>group.instructions||[])
        .filter(ix=>ix.program==='system'&&ix.parsed?.type==='transfer')
        .map(ix=>({source:ix.parsed.info?.source,destination:ix.parsed.info?.destination,lamports:Number(ix.parsed.info?.lamports||0)}))
        .filter(ix=>ix.lamports>0).slice(0,20);
      const candidateIx=allIx.filter(ix=>ix.programId===PROGRAMS.find(p=>p.name===s.program)?.id);
      const noopDiscriminator=crypto.createHash('sha256').update('global:tamm_noop').digest().subarray(0,8);
      const ammEvents=allIx.filter(ix=>ix.programId===PROGRAMS[1].id&&typeof ix.data==='string').map(ix=>{
        try {
          const raw=decodeBase58(ix.data);
          if(raw.length<41 || !raw.subarray(0,8).equals(noopDiscriminator)) return null;
          const variant=raw.readUInt8(8);
          if(variant!==0) return {variant,recognized:true};
          return {variant,event:'BuySellEvent',
            currentPriceLamports:Number(raw.readBigUInt64LE(9)),
            takerFeeLamports:Number(raw.readBigUInt64LE(17)),
            marketMakerFeeLamports:Number(raw.readBigUInt64LE(25)),
            creatorsFeeLamports:Number(raw.readBigUInt64LE(33)),
            currentPriceSOL:Number(raw.readBigUInt64LE(9))/1e9};
        } catch { return null; }
      }).filter(Boolean).slice(0,12);
      const tcompDiscriminator=crypto.createHash('sha256').update('global:tcomp_noop').digest().subarray(0,8);
      const marketplaceEvents=allIx.filter(ix=>ix.programId===PROGRAMS[0].id&&typeof ix.data==='string').map(ix=>{
        try {
          const raw=decodeBase58(ix.data);
          if(raw.length<9 || !raw.subarray(0,8).equals(tcompDiscriminator)) return null;
          const variant=raw.readUInt8(8);
          if(variant!==1) return {variant,event:'Maker'};
          let offset=9;
          const taker=encodeBase58(raw.subarray(offset,offset+32)); offset+=32;
          const bidTag=raw.readUInt8(offset++); let bidId=null;
          if(bidTag===1){bidId=encodeBase58(raw.subarray(offset,offset+32));offset+=32;} else if(bidTag!==0) return null;
          const targetVariant=raw.readUInt8(offset++);
          const targetId=encodeBase58(raw.subarray(offset,offset+32)); offset+=32;
          const fieldTag=raw.readUInt8(offset++); let fieldVariant=null;
          if(fieldTag===1){fieldVariant=raw.readUInt8(offset++);} else if(fieldTag!==0) return null;
          const fieldIdTag=raw.readUInt8(offset++); let fieldId=null;
          if(fieldIdTag===1){fieldId=encodeBase58(raw.subarray(offset,offset+32));offset+=32;} else if(fieldIdTag!==0) return null;
          if(raw.length<offset+8+4+8*4+1) return null;
          const amount=raw.readBigUInt64LE(offset); offset+=8;
          const quantity=raw.readUInt32LE(offset); offset+=4;
          const tcompFee=raw.readBigUInt64LE(offset); offset+=8;
          const takerBrokerFee=raw.readBigUInt64LE(offset); offset+=8;
          const makerBrokerFee=raw.readBigUInt64LE(offset); offset+=8;
          const creatorFee=raw.readBigUInt64LE(offset); offset+=8;
          const currencyTag=raw.readUInt8(offset++); let currency=null;
          if(currencyTag===1){currency=encodeBase58(raw.subarray(offset,offset+32));offset+=32;} else if(currencyTag!==0) return null;
          const assetTag=raw.readUInt8(offset++); let assetId=null;
          if(assetTag===1){assetId=encodeBase58(raw.subarray(offset,offset+32));offset+=32;} else if(assetTag!==0) return null;
          return {variant,event:'Taker',taker,bidId,targetVariant,targetId,fieldVariant,fieldId,
            amountLamports:Number(amount),amountSOL:Number(amount)/1e9,quantity,
            tcompFeeLamports:Number(tcompFee),takerBrokerFeeLamports:Number(takerBrokerFee),
            makerBrokerFeeLamports:Number(makerBrokerFee),creatorFeeLamports:Number(creatorFee),currency,assetId};
        } catch { return null; }
      }).filter(Boolean).slice(0,12);
      if(s.fixture){
        const passed=s.program==='Tensor Marketplace'
          ? marketplaceEvents.some(e=>e.event==='Taker'&&e.amountLamports>0&&e.assetId)
          : ammEvents.some(e=>e.event==='BuySellEvent'&&e.currentPriceLamports>0);
        if(passed)fixturePassed++;else fixtureFailures++;
      }
      console.log(JSON.stringify({
        stage:'backfill-transaction',signature:s.signature,fixture:!!s.fixture,slot:tx.slot,blockTime:tx.blockTime||s.blockTime||null,
        sourcePrograms:unique.filter(x=>x.signature===s.signature).map(x=>x.program),
        transactionError:tx.meta?.err||null,
        tensorPrograms:PROGRAMS.filter(p=>invoked.includes(p.id)).map(p=>p.name),
        instructionNames:names,
        relevantLogs:logs.filter(line=>/BuySell|Program data|Program log/.test(line)).slice(-30),
        ammEvents,
        marketplaceEvents,
        candidateInstructionAccounts:candidateIx.filter(ix=>names.some(n=>/^(buy|buySpl|buyNft|buyNftCore|buyT22|buyWns|buyCore|takeBid|takeBidMetaHash|takeBidFullMeta|takeBidLegacy|takeBidT22|takeBidWns|takeBidCore|sellNftTokenPool|sellNftTradePool)/i.test(n))).map(ix=>({
          programId:ix.programId||keys[ix.programIdIndex]||null,
          accounts:(ix.accounts||[]).map((a,i)=>({index:i,pubkey:typeof a==='string'?a:(a.pubkey||null)}))
        })),
        tokenBalanceDeltas:tokenDeltas(tx.meta),
        nativeLamportDeltas,
        systemTransfers:solTransfers,
        feeLamports:tx.meta?.fee??null
      }));
    }catch(e){errors++;console.log(JSON.stringify({stage:'backfill-transaction',signature:s.signature,error:e.message}));}
  }
  console.log(JSON.stringify({stage:'backfill-summary',uniqueSignatures:unique.length,attempted:selected.length,lookedUp:ok,missing,errors,fixturePassed,fixtureFailures,verdict:ok&&fixtureFailures===0&&fixturePassed===2?'RECENT_BACKFILL_AND_TRADE_DECODERS_OK':'BACKFILL_OR_TRADE_FIXTURE_CHECK_FAILED'}));
  if(!collected.some(x=>x.program==='Tensor Marketplace')||!collected.some(x=>x.program==='Tensor AMM')||fixtureFailures>0||fixturePassed!==2) process.exitCode=1;
}
main().catch(e=>{console.error('BACKFILL_FAILED',e.stack||e.message);process.exitCode=1;});
