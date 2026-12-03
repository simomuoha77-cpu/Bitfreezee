// Cloudflare D1 adapter. This deployment has no MongoDB dependency or connection.
const crypto = require('crypto');
const footballData = require('./footballData');
const now = () => new Date().toISOString();
function DB() {
  const d = globalThis.__BITFREEZE_D1;
  if (!d) throw new Error('Cloudflare D1 binding DB is not available');
  return d;
}
async function run(sql, ...args) { return DB().prepare(sql).bind(...args).run(); }
async function first(sql, ...args) { return DB().prepare(sql).bind(...args).first(); }
async function all(sql, ...args) { const r = await DB().prepare(sql).bind(...args).all(); return r.results || []; }
const parse = (s, fallback=null) => { try { return JSON.parse(s); } catch { return fallback; } };
function rowMatch(r) {
  const m = parse(r.match_json, {});
  const odds = parse(r.odds_json);
  const live = parse(r.live_json);
  if (odds) Object.assign(m, odds);
  if (live) Object.assign(m, live);
  return m;
}
async function ensureMongo() { DB(); return true; }
async function saveFixtures(days, matches, sport='football') {
  const bucket = `${sport}:${days}`, stamp = now();
  const ids = new Set((matches || []).map(m => String(m.id)));
  const existing = await all('SELECT match_id, odds_json, live_json FROM fixtures WHERE bucket=?', bucket);
  const byId = new Map(existing.map(r => [r.match_id, r]));
  const stmts = [];
  for (const m of (matches || [])) {
    const old = byId.get(String(m.id));
    stmts.push(DB().prepare(`INSERT INTO fixtures (match_id,bucket,sport,match_json,odds_json,live_json,fetched_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(match_id,bucket) DO UPDATE SET
      sport=excluded.sport, match_json=excluded.match_json, fetched_at=excluded.fetched_at, updated_at=excluded.updated_at`)
      .bind(String(m.id), bucket, sport, JSON.stringify(m), old?.odds_json || null, old?.live_json || null, Date.now(), stamp));
  }
  if (stmts.length) await DB().batch(stmts);
  // Keep prior behavior: authoritative updates do not wipe odds/live fields.
}
async function getFixtures(days, sport='football') {
  const bucket = `${sport}:${days}`;
  const rows = await all('SELECT * FROM fixtures WHERE bucket=?', bucket);
  if (!rows.length) return null;
  const matches = rows.map(rowMatch);
  for (const m of matches) {
    if (m.minuteIsEstimated && ['IN_PLAY','PAUSED'].includes(m.status) && m.utcDate) {
      if (sport === 'basketball') {
        try { const b = require('./basketballData'); const c = b.estimateBasketballClock(m.utcDate); if (c) { m.minute=c.displayMinute; m.isHalftime=c.isBreak&&c.quarter===2; m.quarter=c.quarter; m.status=c.isBreak?'PAUSED':'IN_PLAY'; } } catch {}
      } else { const e=footballData.estimateMatchMinute(m.utcDate,m.htObservedAt||null); if(e){m.minute=e.minute;m.isHalftime=e.isHalftime;m.status=e.isHalftime?'PAUSED':'IN_PLAY';} }
    }
  }
  return { matches, fetchedAt: Math.max(...rows.map(r=>Number(r.fetched_at)||0)), updatedAt: rows.map(r=>r.updated_at).sort().at(-1) };
}
async function upsertMatchOdds(matchId, days, odds, scoreAtAnalysis) {
  const fields={aiOdds:odds,aiPrediction:odds.prediction,aiConfidence:odds.confidence,aiAnalysis:odds.analysis,aiXG:{home:odds.xgHome,away:odds.xgAway},aiValueBet:odds.valueBet,aiAnalyzedAt:Date.now(),aiAnalyzedAtScore:scoreAtAnalysis||null};
  const r=await run('UPDATE fixtures SET odds_json=?,updated_at=? WHERE match_id=? AND bucket=?',JSON.stringify(fields),now(),String(matchId),`football:${days}`);
  return (r.meta?.changes||0)>0;
}
async function upsertBigFootballLiveData(matchId, days, sport='football', events=[], odds=null) {
  const fields={bigFootballEvents:events||[],bigFootballOdds:odds||null,bigFootballUpdatedAt:now()};
  const r=await run('UPDATE fixtures SET live_json=?,updated_at=? WHERE match_id=? AND bucket=?',JSON.stringify(fields),now(),String(matchId),`${sport}:${days}`);
  return (r.meta?.changes||0)>0;
}
async function pruneMatchesNotIn(days,sport='football',keepIds=[]) {
  const bucket=`${sport}:${days}`;
  if (!keepIds.length) { const r=await run('DELETE FROM fixtures WHERE bucket=?',bucket); return r.meta?.changes||0; }
  const marks=keepIds.map(()=>'?').join(','); const r=await run(`DELETE FROM fixtures WHERE bucket=? AND match_id NOT IN (${marks})`,bucket,...keepIds.map(String)); return r.meta?.changes||0;
}
function randomToken(bytes=24){ const b=crypto.randomBytes(bytes); return b.toString('base64url'); }
async function getApiKeys(){return (await all('SELECT * FROM api_keys ORDER BY created_at DESC')).map(r=>({...r,id:Number(r.id),requests:Number(r.requests),active:!!r.active,createdAt:r.created_at,lastUsedAt:r.last_used_at}));}
async function addApiKey(name){const record={id:Date.now(),name:name||'Unnamed key',key:'jsk_'+randomToken(),createdAt:now(),requests:0,active:true};await run('INSERT INTO api_keys(id,name,key,created_at,requests,active) VALUES(?,?,?,?,?,1)',record.id,record.name,record.key,record.createdAt,0);return record;}
async function isValidApiKey(key){if(!key)return false;const r=await run('UPDATE api_keys SET requests=requests+1,last_used_at=? WHERE key=? AND active=1',now(),key);return (r.meta?.changes||0)>0;}
async function revokeApiKey(id){await run('DELETE FROM api_keys WHERE id=?',Number(id));}
function publicCredential(r){if(!r)return null;return {id:r.id,ownerId:r.owner_id||'admin',name:r.name,product:r.product,apiKey:r.api_key,status:r.status,scopes:parse(r.scopes_json,[r.product]),createdAt:r.created_at,updatedAt:r.updated_at,lastUsedAt:r.last_used_at||null,revokedAt:r.revoked_at||null,requestCount:Number(r.request_count)||0};}
async function getDeveloperCredentials(){return (await all('SELECT * FROM developer_credentials ORDER BY created_at DESC')).map(publicCredential);}
async function getDeveloperCredentialByKey(apiKey){const r=await first('SELECT * FROM developer_credentials WHERE api_key=?',apiKey);return r?{id:r.id,ownerId:r.owner_id,name:r.name,product:r.product,apiKey:r.api_key,secretHash:r.secret_hash,secretSalt:r.secret_salt,status:r.status,scopes:parse(r.scopes_json,[r.product]),createdAt:r.created_at,updatedAt:r.updated_at,lastUsedAt:r.last_used_at,revokedAt:r.revoked_at,requestCount:Number(r.request_count)||0}:null;}
function generateDeveloperCredential(product,name){const salt=crypto.randomBytes(16),secret='jss_'+product+'_'+randomToken(32);return {id:crypto.randomBytes(12).toString('hex'),ownerId:process.env.DEVELOPER_API_OWNER_ID||'admin',name:name||(product==='football'?'Football API':'Casino API'),product,apiKey:'jsk_'+product+'_'+randomToken(18),secretHash:crypto.scryptSync(secret,salt,64).toString('hex'),secretSalt:salt.toString('hex'),status:'active',scopes:[product],createdAt:now(),updatedAt:now(),secret};}
async function insertCredential(r){await run(`INSERT INTO developer_credentials(id,owner_id,name,product,api_key,secret_hash,secret_salt,status,scopes_json,created_at,updated_at,request_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)`,r.id,r.ownerId,r.name,r.product,r.apiKey,r.secretHash,r.secretSalt,r.status,JSON.stringify(r.scopes),r.createdAt,r.updatedAt);}
async function createDeveloperCredential(product,name){if(!['football','casino'].includes(product))throw new Error('product must be football or casino');const r=generateDeveloperCredential(product,name);await insertCredential(r);return {credential:publicCredential({...r,owner_id:r.ownerId,api_key:r.apiKey,scopes_json:JSON.stringify(r.scopes),created_at:r.createdAt,updated_at:r.updatedAt}),secret:r.secret};}
async function verifyDeveloperCredential(apiKey,secret,product){const r=await getDeveloperCredentialByKey(apiKey);if(!r||r.status!=='active'||r.product!==product)return null;try{const v=crypto.scryptSync(String(secret),Buffer.from(r.secretSalt,'hex'),64);if(!crypto.timingSafeEqual(v,Buffer.from(r.secretHash,'hex')))return null;}catch{return null;}const stamp=now();await run('UPDATE developer_credentials SET last_used_at=?,request_count=request_count+1 WHERE api_key=?',stamp,apiKey);return {...publicCredential({...r,owner_id:r.ownerId,api_key:r.apiKey,scopes_json:JSON.stringify(r.scopes),created_at:r.createdAt,updated_at:r.updatedAt,last_used_at:stamp,request_count:r.requestCount+1}),apiKey:r.apiKey};}
async function revokeDeveloperCredential(id){const r=await run("UPDATE developer_credentials SET status='revoked',revoked_at=?,updated_at=? WHERE id=? AND status='active'",now(),now(),String(id));return (r.meta?.changes||0)>0;}
async function rotateDeveloperCredential(id){const old=await first('SELECT * FROM developer_credentials WHERE id=?',String(id));if(!old||old.status!=='active')throw new Error('Credential not found or already revoked');const fresh=generateDeveloperCredential(old.product,old.name);await DB().batch([DB().prepare("UPDATE developer_credentials SET status='revoked',revoked_at=?,updated_at=? WHERE id=?").bind(now(),now(),String(id)),DB().prepare('INSERT INTO developer_credentials(id,owner_id,name,product,api_key,secret_hash,secret_salt,status,scopes_json,created_at,updated_at,request_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)').bind(fresh.id,fresh.ownerId,fresh.name,fresh.product,fresh.apiKey,fresh.secretHash,fresh.secretSalt,fresh.status,JSON.stringify(fresh.scopes),fresh.createdAt,fresh.updatedAt)]);return {credential:publicCredential({...fresh,owner_id:fresh.ownerId,api_key:fresh.apiKey,scopes_json:JSON.stringify(fresh.scopes),created_at:fresh.createdAt,updated_at:fresh.updatedAt}),secret:fresh.secret};}
async function saveWallet(apiKey,baseUrl,secret){const stamp=now();await run('INSERT INTO partner_wallets(api_key,base_url,secret,updated_at) VALUES(?,?,?,?) ON CONFLICT(api_key) DO UPDATE SET base_url=excluded.base_url,secret=excluded.secret,updated_at=excluded.updated_at',apiKey,baseUrl,secret,stamp);return {apiKey,baseUrl,secret,updatedAt:stamp};}
async function getWallet(apiKey){const r=await first('SELECT api_key,base_url,secret,updated_at FROM partner_wallets WHERE api_key=?',apiKey);return r?{apiKey:r.api_key,baseUrl:r.base_url,secret:r.secret,updatedAt:r.updated_at}:null;}
async function getAllWallets(){return (await all('SELECT api_key,base_url,secret,updated_at FROM partner_wallets')).map(r=>({apiKey:r.api_key,baseUrl:r.base_url,secret:r.secret,updatedAt:r.updated_at}));}
function getMongoStatus(){return {configured:!!globalThis.__BITFREEZE_D1,connected:!!globalThis.__BITFREEZE_D1,note:globalThis.__BITFREEZE_D1?'Cloudflare D1 connected':'Cloudflare D1 binding missing'};}
async function clearMatchOdds(matchId,days){const r=await first('SELECT match_json FROM fixtures WHERE match_id=? AND bucket=?',String(matchId),`football:${days}`);if(!r)return false;await run('UPDATE fixtures SET odds_json=NULL WHERE match_id=? AND bucket=?',String(matchId),`football:${days}`);return true;}
async function deduplicateExistingMatches(){return 0;}
async function expireOldMatches(){const cutoff=new Date(Date.now()-3*60*60*1000).toISOString();const r=await run("DELETE FROM fixtures WHERE json_extract(match_json,'$.status')='FINISHED' OR (json_extract(match_json,'$.utcDate') IS NOT NULL AND json_extract(match_json,'$.utcDate')<?) OR bucket GLOB '*:[34567]'",cutoff);return r.meta?.changes||0;}
// Store casino artwork in D1 in small chunks. This avoids requiring a separately
// provisioned R2 bucket and keeps each D1 value comfortably below row-size limits.
const IMAGE_CHUNK_SIZE = 60000;
const imageChunkName = (name, index) => `${name}__chunk_${String(index).padStart(5, '0')}`;
async function getSetting(name){
  const r=await first('SELECT value_json FROM settings WHERE name=?',name);
  if(!r)return null;
  const value=parse(r.value_json);
  if(value && value.__d1_chunks){
    const prefix=`${name}__chunk_`;
    const chunks=await all('SELECT name,value_json FROM settings WHERE substr(name,1,?)=? ORDER BY name',prefix.length,prefix);
    const parts=chunks.map(x=>parse(x.value_json,''));
    if(parts.length!==Number(value.count))throw new Error(`Stored image data is incomplete for ${name}`);
    return parts.join('');
  }
  // Older R2-backed records cannot be read after removing the missing R2 binding.
  if(value && value.__r2)throw new Error('This image was stored in the old R2 bucket. Upload it again in the casino settings.');
  return value;
}
async function setSetting(name,value){
  if(String(name).startsWith('casino_game_image_') && typeof value==='string' && value.startsWith('data:image/')){
    const match=value.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
    if(!match)throw new Error('Invalid casino artwork data URL');
    const previous=await first('SELECT value_json FROM settings WHERE name=?',name);
    const old=parse(previous?.value_json,{});
    const oldCount=Number(old?.count)||0;
    const chunks=[];
    for(let i=0;i<value.length;i+=IMAGE_CHUNK_SIZE)chunks.push(value.slice(i,i+IMAGE_CHUNK_SIZE));
    const stamp=now();
    const statements=[];
    for(let i=0;i<Math.max(oldCount,chunks.length);i++){
      const key=imageChunkName(name,i);
      if(i<chunks.length) statements.push(DB().prepare('INSERT INTO settings(name,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at').bind(key,JSON.stringify(chunks[i]),stamp));
      else statements.push(DB().prepare('DELETE FROM settings WHERE name=?').bind(key));
    }
    statements.push(DB().prepare('INSERT INTO settings(name,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at').bind(name,JSON.stringify({__d1_chunks:true,count:chunks.length,mime:match[1]}),stamp));
    await DB().batch(statements);
    return;
  }
  await run('INSERT INTO settings(name,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',name,JSON.stringify(value),now());
}
module.exports={saveFixtures,getFixtures,upsertMatchOdds,upsertBigFootballLiveData,pruneMatchesNotIn,clearMatchOdds,expireOldMatches,deduplicateExistingMatches,getApiKeys,addApiKey,isValidApiKey,revokeApiKey,getDeveloperCredentials,getDeveloperCredentialByKey,createDeveloperCredential,verifyDeveloperCredential,revokeDeveloperCredential,rotateDeveloperCredential,saveWallet,getWallet,getAllWallets,getMongoStatus,ensureMongo,getSetting,setSetting};
