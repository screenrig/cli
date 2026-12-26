import path from "node:path";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { writeFile, readFile, rm } from "node:fs/promises";
import { Writable, Readable } from "node:stream";
import { run } from "./main.js";
import { processRuntime } from "./runtime.js";
import { preparePlaylist, editablePlaylist, shortApplicationPageWarning, targetDimensions } from "./playlist-authoring.js";
import { FakeTransport, fakeSessionJwt, memoryBackend } from "./transport/fake.js";
import { parseArgv } from "./argv.js";
import { publishScreen } from "./screen-publish.js";
import { ApiClient } from "./client.js";
import { networkError } from "./problems.js";
import { testTemp } from "./test-temp.js";
const media = [{ id: "med_IMAGE", primitive: "image", state: "ready" }, { id: "med_VIDEO", primitive: "video", state: "ready" }];
const document = () => preparePlaylist({ name: "Lobby", content: media, width: 1080, height: 1920, durationMs: 8000, fit: "contain" });
const response = (body: unknown) => ({ status: 200, headers: {}, body });

test("publish assigns data-only and civil-time visibility without a timezone override", async t => {
 for (const civil of [false, true]) {
  const dir = await testTemp("publish-data-"); t.after(() => rm(dir, { recursive: true, force: true }));
  const authored = document();
  authored.pages[1].visibility = { enabled: true, data: { key: "agenda", equals: false }, ...(civil ? { from: "2026-10-27T09:00" } : {}) };
  let assigned = false;
  const transport = new FakeTransport()
   .on("GET", "/api/project", () => response({ id: "prj_TEST" }))
   .on("GET", "/api/screens/scr_TEST", () => response({ id: "scr_TEST", revision: assigned ? 2 : 1, ...(assigned ? { playlist_id: "pl_TEST" } : {}) }))
   .on("POST", "/api/playlists", req => { assert.deepEqual(req.body, authored); return response({ id: "pl_TEST", revision: 1 }); })
   .on("PATCH", "/api/screens/scr_TEST", () => { assigned = true; return response({ id: "scr_TEST", revision: 2, playlist_id: "pl_TEST" }); });
  const options = { client: new ApiClient({ transport, token: "test-token" }), runtime: processRuntime(), configPath: dir + "/config.json", apiUrl: "https://api.screenrig.ai", screenId: "scr_TEST", document: authored };
  // Civil-time bounds read the screen's effective timezone, so no override is needed.
  assert.equal((await publishScreen(options)).assignment_verified, true);
  assert.equal(assigned, true);
 }
});

test("init preserves media order, portrait geometry and video completion", () => {
 const result = document();
 assert.equal(result.pages[0].canvas.height, 1920);
 assert.equal(result.pages[0].primitives[0].selector.media_id, "med_IMAGE");
 assert.deepEqual(result.pages[1].advance, { mode: "media_end" });
 assert.equal(result.pages[1].primitives[0].muted, true);
 assert.throws(() => targetDimensions({ observation: { surfaces: [{width:1,height:2},{width:2,height:1}] } }));
 assert.deepEqual(targetDimensions(undefined, 1920, 1080), {width:1920,height:1080});
 assert.throws(() => targetDimensions(undefined, 1920));
});

test("init gives video pages sound only when asked", () => {
 const silent = document();
 assert.equal(silent.pages[1].primitives[0].muted, true);
 const loud = preparePlaylist({ name: "Lobby", content: media, width: 1080, height: 1920, durationMs: 8000, fit: "contain", sound: true });
 assert.equal(loud.pages[1].primitives[0].muted, false);
 assert.deepEqual(loud.pages[1].advance, { mode: "media_end" });
 assert.equal("muted" in loud.pages[0].primitives[0], false, "an image page has no muted");
});

test("editable projection preserves dynamic selectors, schedules, motion and application pins", () => {
 const authored = document();
 authored.pages[0].primitives[0].selector = { by: "tag", tag: "lobby", one_at_a_time: true };
 authored.pages[0].primitives[0].motion = { type: "spin", direction: "cw", speed: "slow" };
 authored.pages[0].visibility = { enabled: true, from: "2026-09-10T09:00" };
 const app = structuredClone(authored.pages[1]); app.id = "app";
 app.advance = { mode: "application", max_ms: 10000 };
 app.primitives = [{id:"app",primitive:"application",controller:true,application_id:"app_TEST",release_id:"rel_TEST",rect:{x:0,y:0,width:1080,height:1920},layer:0,content_fit:"fill"}];
 authored.pages.push(app);
 const iframe = structuredClone(app); iframe.id="web"; iframe.advance={mode:"duration",after_ms:8000};
 iframe.primitives=[{id:"web",primitive:"iframe",src:"https://example.com",title:"Example",rect:{x:0,y:0,width:1080,height:1920},layer:0,content_fit:"fill"}];
 authored.pages.push(iframe);
 const resolved = structuredClone(authored);
 resolved.id="pl_TEST"; resolved.revision=3; resolved.comments={ note:"kept separately" };
 resolved.pages[0].primitives[0].resolved_media=[];
 resolved.pages[1].primitives[0].resolved_media=[];
 resolved.pages[1].primitives[0].selector.one_at_a_time=false;
 resolved.pages[1].advance.max_ms=12000;
 // The server reads back controller on every primitive and page comments.
 for (const page of resolved.pages) for (const primitive of page.primitives) primitive.controller ??= false;
 resolved.pages[0].comments={ note:"page note" };
 assert.deepEqual(editablePlaylist(resolved), authored);
 assert.equal(resolved.pages[1].advance.max_ms,12000);
 resolved.pages[0].unknown="unexpected";
 assert.throws(() => editablePlaylist(resolved));
});

test("init turns ready audio into the soundtrack and edits keep it", () => {
 const withAudio = preparePlaylist({ name: "Lobby", content: [media[0]!, { id: "med_SONG", primitive: "audio", state: "ready" }, media[1]!, { id: "med_BED", primitive: "audio", state: "ready" }], width: 1920, height: 1080, durationMs: 8000, fit: "contain" });
 assert.equal(withAudio.pages.length, 2);
 assert.deepEqual(withAudio.audio, { tracks: [{ id: "track_1", media_id: "med_SONG" }, { id: "track_2", media_id: "med_BED" }] });
 assert.throws(() => preparePlaylist({ name: "Only audio", content: [{ id: "med_SONG", primitive: "audio", state: "ready" }], width: 1920, height: 1080, durationMs: 8000, fit: "contain" }), /at least one page/);
 const read: Record<string, any> = { ...structuredClone(withAudio), id: "pl_TEST", revision: 2, audio: { ...withAudio.audio, loop: true, volume: 1 } };
 read.pages[0].audio_cue = { track: "track_2", restart: false };
 const editable = editablePlaylist(read);
 assert.deepEqual(editable.audio, { tracks: withAudio.audio.tracks, loop: true, volume: 1 });
 assert.deepEqual(editable.pages[0].audio_cue, { track: "track_2", restart: false });
});

test("edits keep a cued soundtrack and drop the server's max_ms from an audio_end page", () => {
 const authored = preparePlaylist({ name: "Album", content: [media[0]!, { id: "med_SONG", primitive: "audio", state: "ready" }], width: 1920, height: 1080, durationMs: 8000, fit: "contain" });
 const read: Record<string, any> = { ...structuredClone(authored), id: "pl_TEST", revision: 4, audio: { ...authored.audio, loop: true, volume: 1, cued: true } };
 read.pages[0].audio_cue = { track: "track_1", restart: true };
 read.pages[0].advance = { mode: "audio_end", max_ms: 214000 };
 const editable = editablePlaylist(read);
 assert.deepEqual(editable.audio, { tracks: authored.audio.tracks, loop: true, volume: 1, cued: true });
 assert.deepEqual(editable.pages[0].advance, { mode: "audio_end" });
 assert.deepEqual(editable.pages[0].audio_cue, { track: "track_1", restart: true });
 assert.equal(read.pages[0].advance.max_ms, 214000);
});

test("editable stream preserves sources and fallback without resolved media", () => {
 const authored = document();
 authored.pages = [authored.pages[0]];
 authored.pages[0].primitives = [{ id: "live", primitive: "stream",
   sources: [{ protocol: "udp-mpegts", group: "239.10.0.1", port: 5000 }, { protocol: "hls", url: "https://example.com/live.m3u8" }],
   fallback_media_id: "med_IMAGE", muted: true,
   rect: { x: 0, y: 0, width: 1080, height: 1920 }, layer: 0, content_fit: "contain" }];
 const resolved = structuredClone(authored);
 resolved.pages[0].primitives[0].resolved_media = [{ media_id: "med_IMAGE" }];
 assert.deepEqual(editablePlaylist(resolved), authored);
 assert.equal(resolved.pages[0].primitives[0].resolved_media.length, 1);
});

test("the revision guard is --expect-rev only", () => {
 assert.equal(parseArgv(["playlist","update","pl_TEST","x.json","--expect-rev","3"]).flags["expect-rev"], "3");
 assert.equal(parseArgv(["playlist","update","pl_TEST","x.json","--expect-rev=3"]).flags["expect-rev"], "3");
 assert.throws(()=>parseArgv(["playlist","update","pl_TEST","x.json","--if-match","3"]), /does not accept --if-match/);
});

test("stdin validation and editable output need no jq or metadata stripping", async t => {
 const dir=await testTemp('playlist-workflows-'); t.after(()=>rm(dir,{recursive:true,force:true}));
 const config=dir+'/config.json'; await writeFile(config,JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}),{mode:0o600});
 async function invoke(argv:string[], transport=new FakeTransport(), input=JSON.stringify(document())) {
  let out=''; const code=await run({...processRuntime(),argv:['--config',config,...argv],settings:{},cwd:()=>dir,transport,stdin:Readable.from([input]),isStdinTty:()=>false,stdout:new Writable({write(c,_e,done){out+=c;done();}}),stderr:new Writable({write(_c,_e,done){done();}})});
  return {code,body:JSON.parse(out)};
 }
 assert.equal((await invoke(['playlist','validate','-'])).code,0);
 assert.equal((await invoke(['playlist','validate','-'],undefined,'secret invalid JSON')).code,2);
 // Shaped like the server's read: resolved media and controller on every primitive.
 const read=document();
 for (const page of read.pages) for (const primitive of page.primitives) Object.assign(primitive,{controller:false,resolved_media:[{media_id:primitive.selector.media_id,intrinsic_size:{width:1080,height:1920}}]});
 const transport=new FakeTransport().on('GET','/api/playlists/pl_TEST',()=>response({...read,id:'pl_TEST',revision:4}));
 // An empty file left by an interrupted run does not block the retry.
 await writeFile(dir+'/editable.json','');
 const result=await invoke(['playlist','show','pl_TEST','--output','editable.json'],transport);
 assert.equal(result.code,0); assert.equal(result.body.data.revision,4);
 assert.deepEqual(JSON.parse(await readFile(dir+'/editable.json','utf8')),document());
 assert.equal((await invoke(['playlist','validate','editable.json'])).code,0);
 assert.equal((await invoke(['playlist','show','pl_TEST','--output','editable.json'],transport)).code,2);
});

for (const prefix of ["", "development_", "qa_", "stage_"]) for (const revision of [undefined, '7']) for (const failure of ['create','assign','verify']) test(`publish ${prefix || "production"} revision ${revision} resumes an ambiguous ${failure} without duplicating resources`, async t => {
 const dir=await testTemp('publish-workflows-'); t.after(()=>rm(dir,{recursive:true,force:true}));
 let created=false, assigned=false, failed=false, reads=0;
 const createKeys:string[]=[],assignKeys:string[]=[];
 const transport=new FakeTransport()
 .on('GET','/api/project',()=>response({id:`${prefix}prj_TEST`}))
 .on('GET',`/api/screens/${prefix}scr_TEST`,()=>{
  reads++; if(failure==='verify'&&assigned&&!failed){failed=true;throw networkError('Test connection failure');}
  return response({id:`${prefix}scr_TEST`,revision:assigned?8:7,playlist_id:assigned?`${prefix}pl_TEST`:undefined});
 })
 .on('POST','/api/playlists',req=>{
  createKeys.push(req.headers!['idempotency-key']!); created=true;
  if(failure==='create'&&!failed){failed=true;throw networkError('Test connection failure');}
  return response({id:`${prefix}pl_TEST`,revision:1});
 })
 .on('PATCH',`/api/screens/${prefix}scr_TEST`,req=>{
  assert.equal(req.headers!['if-match'],revision ? '"7"' : undefined);assignKeys.push(req.headers!['idempotency-key']!);assigned=true;
  if(failure==='assign'&&!failed){failed=true;throw networkError('Test connection failure');}
  return response({id:`${prefix}scr_TEST`,revision:8,playlist_id:`${prefix}pl_TEST`});
 });
 const options={client:new ApiClient({transport,token:'test-token'}),runtime:processRuntime(),configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:`${prefix}scr_TEST`,revision,document:document()};
 await assert.rejects(()=>publishScreen(options));
 const result=await publishScreen(options);
 assert.equal(result.assignment_verified,true); assert.equal(result.playback_verified,false);
 assert.equal(new Set(createKeys).size,1);assert.equal(new Set(assignKeys).size,1);
 await publishScreen(options);
 assert.equal(createKeys.length,failure==='create'?2:1);
 // A resumed assignment that already landed is recognized from the screen, not sent again.
 assert.equal(assignKeys.length,1);
 assert.ok(created&&assigned);
});

{
 const upgrade=(state:string,active:string|null,extra:Record<string,unknown>={})=>({desired_revision:'man_NEW',active_revision:active==='pl_TEST'?'man_NEW':active?'man_OLD':null,
  desired_playlist:{id:'pl_TEST',name:'Lobby',revision:1},active_playlist:active?{id:active,name:'Lobby',revision:1}:null,
  state,code:null,attempt:null,retry_at:null,missing_page_count:null,state_since:null,reported_at:null,...extra});
 const screen=(manifest_upgrade:unknown,extra:Record<string,unknown>={})=>({id:'scr_TEST',revision:8,playlist_id:'pl_TEST',online:true,
  effective_playlist:{id:'pl_TEST',source:'default'},manifest_upgrade,...extra});
 const cases:[string,unknown[],Record<string,unknown>][]=[
  ['plays once the Player acknowledges it',[screen(upgrade('pending','pl_OLD')),screen(upgrade('downloading','pl_OLD')),screen(upgrade('current','pl_TEST'))],{playing:true,state:'current',reads:3}],
  ['plays with missing pages when only part fits',[screen(upgrade('partial','pl_TEST',{missing_page_count:2}))],{playing:true,state:'partial',missing_page_count:2,reads:1}],
  ['stops at once for an offline screen',[screen(upgrade('pending','pl_OLD'),{online:false})],{playing:false,reason:'screen_offline',reads:1}],
  ['stops at once while a takeover shows another playlist',[screen(upgrade('current','pl_OLD'),{effective_playlist:{id:'pl_TAKEOVER',source:'takeover'}})],{playing:false,reason:'playlist_not_effective',effective_playlist_id:'pl_TAKEOVER',reads:1}],
  ['stops when the upgrade failed',[screen(upgrade('pending','pl_OLD')),screen(upgrade('failed','pl_OLD',{code:'storage_full'}))],{playing:false,reason:'playback_failed',code:'storage_full',reads:2}],
  ['reports the last state when the wait runs out',[screen(upgrade('downloading','pl_OLD'))],{playing:false,reason:'playback_pending',state:'downloading',waited_ms:10000}],
 ];
 for (const [name,reads,expected] of cases) test(`publish wait ${name}`,async t=>{
  const dir=await testTemp('publish-wait-'); t.after(()=>rm(dir,{recursive:true,force:true}));
  let read=0,assigned=false,clock=0; const stages:string[]=[];
  const transport=new FakeTransport()
   .on('GET','/api/project',()=>response({id:'prj_TEST'}))
   .on('GET','/api/screens/scr_TEST',()=>response(assigned?reads[Math.min(read++,reads.length-1)]:{id:'scr_TEST',revision:7}))
   .on('POST','/api/playlists',()=>response({id:'pl_TEST',revision:1}))
   .on('PATCH','/api/screens/scr_TEST',()=>{assigned=true;return response({id:'scr_TEST',revision:8,playlist_id:'pl_TEST'});});
  const runtime={...processRuntime(),now:()=>new Date(clock),sleep:async(ms:number)=>{clock+=ms;}};
  const result=await publishScreen({client:new ApiClient({transport,token:'test-token'}),runtime,configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',document:document(),
   wait:{timeoutMs:10000,pollMs:2000},progress:(stage,state)=>stages.push(`${stage}${state?`:${state}`:''}`)});
  const {reads:expectedReads,playing,...playback}=expected;
  assert.equal(result.stage,playing?'playing':'assigned'); assert.equal(result.playback_verified,playing);
  for (const [key,value] of Object.entries(playback)) assert.deepEqual((result.playback as any)[key],value,key);
  if (expectedReads!==undefined) assert.equal(read,expectedReads);
  assert.equal(stages.at(-1)?.startsWith(playing?'playing':'assigned'),true,stages.join());
 });
}

test("publish --no-wait returns after assignment and a wait warning explains the next step",async t=>{
 const dir=await testTemp('publish-cli-'); t.after(()=>rm(dir,{recursive:true,force:true}));
 const config=dir+'/config.json'; await writeFile(config,JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}),{mode:0o600});
 await writeFile(dir+'/lobby.json',JSON.stringify(document()));
 let assigned=false;
 const transport=new FakeTransport()
  .on('GET','/api/project',()=>response({id:'prj_TEST'}))
  .on('GET','/api/screens/scr_TEST',()=>response(assigned?{id:'scr_TEST',revision:8,playlist_id:'pl_TEST',online:false}:{id:'scr_TEST',revision:7}))
  .on('POST','/api/playlists',()=>response({id:'pl_TEST',revision:1}))
  .on('PATCH','/api/screens/scr_TEST',()=>{assigned=true;return response({id:'scr_TEST',revision:8,playlist_id:'pl_TEST'});});
 async function invoke(...extra:string[]) {
  let out='',err='';const code=await run({...processRuntime(),argv:['--config',config,'screen','publish','scr_TEST','lobby.json',...extra],settings:{XDG_CONFIG_HOME:dir},cwd:()=>dir,transport,sleep:async()=>{},
   stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(c,_e,d){err+=c;d();}})});
  return {code,body:JSON.parse(out),err};
 }
 const offline=await invoke();
 assert.equal(offline.code,0); assert.equal(offline.body.data.stage,'assigned');
 assert.deepEqual(offline.body.warnings.map((w:any)=>w.code),['screen_offline']);
 assert.match(offline.body.warnings[0].message,/Rerun the identical publish command/);
 assert.match(offline.err,/"event":"publish_stage","stage":"assigned"/);
 const unwaited=await invoke('--no-wait','--no-progress');
 assert.equal(unwaited.body.data.playback.reason,'not_waited'); assert.deepEqual(unwaited.body.warnings,[]); assert.equal(unwaited.err,'');
});

test("an identical publish rerun reports a finished publish, and starts fresh once the screen moved on",async t=>{
 const dir=await testTemp('publish-rerun-');t.after(()=>rm(dir,{recursive:true,force:true}));
 let screen:{id:string;revision:number;playlist_id?:string}={id:'scr_TEST',revision:7};
 let created=0;
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response(screen))
  .on('POST','/api/playlists',()=>response({id:`pl_TEST${++created}`,revision:1}))
  .on('PATCH','/api/screens/scr_TEST',req=>{screen={...screen,revision:screen.revision+1,playlist_id:(req.body as any).playlist_id};return response(screen);});
 const options={client:new ApiClient({transport}),runtime:processRuntime(),configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',document:document()};
 const first=await publishScreen(options);
 assert.equal(first.playlist_id,'pl_TEST1');
 const again=await publishScreen(options);
 assert.equal((again as any).already_published,true);
 assert.equal(created,1);
 assert.equal(transport.calls.filter(c=>c.method==='PATCH').length,1,'a finished publish is reported, not replayed');
 screen={...screen,revision:screen.revision+1,playlist_id:'pl_OTHER'};
 const fresh=await publishScreen(options);
 assert.equal(fresh.playlist_id,'pl_TEST2','the screen moved on, so the rerun publishes afresh');
 assert.equal((fresh as any).already_published,undefined);
 assert.equal(screen.playlist_id,'pl_TEST2');
});

test("a resumed publish never replays an assignment whose expected revision is stale",async t=>{
 const dir=await testTemp('publish-stale-');t.after(()=>rm(dir,{recursive:true,force:true}));
 let revision=7, patches=0;
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response({id:'scr_TEST',revision}))
  .on('POST','/api/playlists',()=>response({id:'pl_TEST',revision:1}))
  .on('PATCH','/api/screens/scr_TEST',()=>{patches++;throw networkError('Assignment response lost');});
 const options={client:new ApiClient({transport}),runtime:processRuntime(),configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',revision:'7',document:document()};
 await assert.rejects(()=>publishScreen(options));
 assert.equal(patches,1);
 revision=9;
 await assert.rejects(()=>publishScreen(options),(e:any)=>e.problem.code==='revision_conflict'&&e.exitCode===6&&e.problem.current_revision===9);
 assert.equal(patches,1,'the stale assignment is not sent again');
 assert.equal(transport.calls.filter(c=>c.method==='POST').length,1);
});

test("publish checks the expected screen revision before creating a playlist",async t=>{
 const dir=await testTemp('publish-conflict-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response({id:'scr_TEST',revision:9}));
 await assert.rejects(()=>publishScreen({client:new ApiClient({transport}),runtime:processRuntime(),configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',revision:'7',document:document()}),
  (e:any)=>e.problem.code==='revision_conflict'&&e.problem.status===412&&e.exitCode===6&&e.problem.current_revision===9);
 assert.equal(transport.calls.some(c=>c.method!=='GET'),false);
});

test("init CLI writes a reusable document", async t => {
 const dir=await testTemp('authoring-commands-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const config=dir+'/config.json';await writeFile(config,JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}),{mode:0o600});
 const transport=new FakeTransport().on('GET','/api/media',()=>response({items:[...media].reverse()}));
 async function invoke(argv:string[], input?:string) {
  let out=''; const code=await run({...processRuntime(),argv:['--config',config,...argv],settings:{},cwd:()=>dir,transport,stdin:Readable.from([input??'']),isStdinTty:()=>false,stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  return {code,data:JSON.parse(out)};
 }
 const initialized=await invoke(['playlist','init','med_IMAGE','med_VIDEO','--name','Lobby','--output','lobby.json','--target-width','1080','--target-height','1920']);
 assert.equal(initialized.code,0,JSON.stringify(initialized.data));
 assert.equal(initialized.data.data.page_count,2);
 assert.deepEqual(transport.calls.map(call => [call.path,call.query]), [['/api/media',{ids:'med_IMAGE,med_VIDEO'}]]);
 assert.deepEqual(JSON.parse(await readFile(dir+'/lobby.json','utf8')),document());
 assert.equal((await invoke(['playlist','validate','lobby.json'])).code,0);
});

test("expired ambiguous publish journals never retry writes", async t => {
 const dir=await testTemp('publish-expiry-');t.after(()=>rm(dir,{recursive:true,force:true}));
 let now=Date.now();
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response({id:'scr_TEST',revision:7})).on('POST','/api/playlists',()=>{throw networkError('Test interruption');});
 const options={client:new ApiClient({transport}),runtime:{...processRuntime(),now:()=>new Date(now)},configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',revision:'7',document:document()};
 await assert.rejects(()=>publishScreen(options));now+=24*60*60*1000;
 await assert.rejects(()=>publishScreen(options),/replay window has expired/);
 assert.equal(transport.calls.filter(c=>c.method==='POST').length,1);
});

test("assignment conflicts retain the created playlist and never create another on retry",async t=>{
 const dir=await testTemp('publish-assignment-conflict-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response({id:'scr_TEST',revision:7}))
 .on('POST','/api/playlists',()=>response({id:'pl_TEST',revision:1}))
 .on('PATCH','/api/screens/scr_TEST',()=>({status:409,headers:{},body:{code:'revision_conflict',title:'Conflict',status:409,detail:'Screen changed',current_revision:8}}));
 const options={client:new ApiClient({transport}),runtime:processRuntime(),configPath:dir+'/config.json',apiUrl:'https://api.screenrig.ai',screenId:'scr_TEST',revision:'7',document:document()};
 for(let i=0;i<2;i++) await assert.rejects(()=>publishScreen(options),(e:any)=>{
  assert.equal(e.problem.errors.at(-1).playlist_id,'pl_TEST');
  assert.deepEqual(e.problem.next.argv,['screen','show','scr_TEST','--config',options.configPath,'--api-url',options.apiUrl]);
  assert.deepEqual(e.problem.next.after_inspection.argv,['screen','assign','scr_TEST','--playlist-id','pl_TEST','--expect-rev','<REVIEWED_REVISION>','--config',options.configPath,'--api-url',options.apiUrl]);
  assert.match(e.problem.next.reason,/Do not rerun publish with a new revision/);
  assert.match(e.problem.next.after_inspection.reason,/Only if this assignment is still intended/);
  // The placeholder cannot accidentally execute a write before reconciliation.
  assert.throws(()=>parseArgv(e.problem.next.after_inspection.argv));
  const reconciled=e.problem.next.after_inspection.argv.map((arg:string)=>arg==='<REVIEWED_REVISION>'?'8':arg);
  assert.equal(parseArgv(reconciled).flags['expect-rev'],'8');
  return true;
 });
 assert.equal(transport.calls.filter(c=>c.method==='POST').length,1);
 // The first run reads the screen before creating; the resume reads it again before assigning.
 assert.equal(transport.calls.filter(c=>c.method==='GET'&&c.path==='/api/screens/scr_TEST').length,2);
 for(const call of transport.calls.filter(c=>c.method==='PATCH')) assert.equal(call.headers?.['if-match'],'"7"');
});

test("publish recovery arguments preserve paths with spaces without exposing URL credentials",async t=>{
 const dir=await testTemp('publish guidance-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const transport=new FakeTransport().on('GET','/api/project',()=>response({id:'prj_TEST'})).on('GET','/api/screens/scr_TEST',()=>response({id:'scr_TEST',revision:7}))
 .on('POST','/api/playlists',()=>response({id:'pl_TEST',revision:1}))
 .on('PATCH','/api/screens/scr_TEST',()=>({status:409,headers:{},body:{code:'revision_conflict',title:'Conflict',status:409,detail:'Screen changed',next:{command:'retry',reason:'Try again'}}}));
 const options={client:new ApiClient({transport,token:'private-test-token'}),runtime:processRuntime(),configPath:dir+'/selected config.json',apiUrl:'https://user:password@api.screenrig.ai/prefix?secret=value#private',screenId:'scr_TEST',revision:'7',document:document()};
 await assert.rejects(()=>publishScreen(options),(e:any)=>{
  for(const args of [e.problem.next.argv,e.problem.next.after_inspection.argv]) {
   assert.equal(args[args.indexOf('--config')+1],options.configPath);
   assert.equal(args[args.indexOf('--api-url')+1],'https://api.screenrig.ai/prefix');
  }
  assert.doesNotMatch(JSON.stringify(e.problem.next),/password|secret=value|private-test-token/);
  assert.equal(e.problem.next.after_inspection.argv.includes('7'),false);
  return true;
 });
});

for (const prefix of ["", "development_", "qa_", "stage_"]) test(`mixed preparation ${prefix || "production"} carries IDs unchanged`, async t => {
 const dir = await testTemp('prepare mixed-'); t.after(() => rm(dir, {recursive:true,force:true}));
 const config = dir + '/config.json';
 await writeFile(config, JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}), {mode:0o600});
 let mediaState = "ready", targetId = `${prefix}scr_TEST`;
 const transport = new FakeTransport()
  .on('GET',`/api/screens/${prefix}scr_TEST`,()=>response({id:targetId,revision:7,observation:{surfaces:[{width:1080,height:1920}]}}))
  .on('GET','/api/media/med_IMAGE',()=>response({...media[0],state:mediaState}));
 async function invoke(inputs:string[], output='prepared.json', extra:string[]=[]) {
  let out=''; const code = await run({...processRuntime(),argv:['--config',config,'playlist','init',...inputs,'--name','Lobby','--screen-id',`${prefix}scr_TEST`,'--output',output,...extra],settings:{},cwd:()=>dir,transport,
   stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  return {code,body:JSON.parse(out)};
 }
 const result = await invoke(['med_IMAGE',`${prefix}rel_TEST`,'https://example.com/board']);
 assert.equal(result.code,0,JSON.stringify(result.body));
 assert.equal(result.body.data.screen_id,`${prefix}scr_TEST`); assert.equal(result.body.data.screen_revision,7);
 const doc = JSON.parse(await readFile(dir+'/prepared.json','utf8'));
 assert.deepEqual(Object.keys(doc).sort(),['name','pages']);
 assert.deepEqual(doc.pages.map((p:any)=>p.primitives[0].primitive),['image','application','iframe']);
 assert.equal(doc.pages[1].primitives[0].release_id,`${prefix}rel_TEST`);
 assert.equal(doc.pages[1].primitives[0].content_fit,'fill');
 // An application holds for the contract maximum; images and iframes keep 8 s.
 assert.deepEqual(doc.pages[1].advance,{mode:'duration',after_ms:86400000});
 assert.deepEqual(doc.pages[0].advance,{mode:'duration',after_ms:8000});
 assert.deepEqual(doc.pages[2].advance,{mode:'duration',after_ms:8000});
 assert.deepEqual(result.body.warnings,[]);
 assert.equal(doc.pages[2].primitives[0].src,'https://example.com/board');
 const publish=parseArgv(result.body.data.publish.argv);
 assert.equal(publish.flags['expect-rev'],undefined); assert.equal(publish.positionals[3],dir+'/prepared.json');
 // An explicit --duration-ms applies to every non-video page and warns for the short application page, never blocks.
 const timed=await invoke(['med_IMAGE',`${prefix}rel_TEST`],'timed.json',['--duration-ms','8000']);
 assert.equal(timed.code,0,JSON.stringify(timed.body));
 assert.deepEqual(JSON.parse(await readFile(dir+'/timed.json','utf8')).pages.map((p:any)=>p.advance.after_ms),[8000,8000]);
 assert.deepEqual(timed.body.warnings.map((w:any)=>w.code),['application_page_short']);
 assert.match(timed.body.warnings[0].message,/page_2 \(8000 ms\)/);
 const longer=await invoke(['med_IMAGE',`${prefix}rel_TEST`],'longer.json',['--duration-ms','60000']);
 assert.equal(longer.code,0); assert.deepEqual(longer.body.warnings,[]);
 assert.equal(result.body.data.preview,undefined);
 // A sign shows LAN pages over http and pages behind a login, stored as authored.
 for (const [src, output] of [['http://user:secret@192.168.1.20:8080/status','lan.json'],['http://printer.local/','local.json']] as const) {
  const lan = await invoke([src], output);
  assert.equal(lan.code,0,JSON.stringify(lan.body));
  assert.equal(JSON.parse(await readFile(`${dir}/${output}`,'utf8')).pages[0].primitives[0].src,src);
 }
 // Screen tokens in the path, query and fragment are kept as written (a URL parser would encode the braces); a token elsewhere is refused.
 for (const [src, output] of [['https://maps.example.com/{screen.id}/map?kiosk={screen.field.kiosk_id}#at={screen.location.name}','token-a.json'],['https://Maps.example.com/{screen.field.level}?k={screen.id}','token-b.json']] as const) {
  const templated = await invoke([src], output);
  assert.equal(templated.code,0,JSON.stringify(templated.body));
  assert.equal(JSON.parse(await readFile(`${dir}/${output}`,'utf8')).pages[0].primitives[0].src,src);
 }
 for (const src of ['https://{screen.field.host}/x','https://example.com:{screen.field.port}/x','https://www.youtube.com/watch?v={screen.id}']) assert.equal((await invoke([src],'token-bad.json')).code,2,src);
 assert.equal((await invoke(['ftp://example.com/'],'bad.json')).code,2);
 assert.equal((await invoke(['med_IMAGE'])).code,2);
 mediaState = 'processing';
 assert.equal((await invoke(['med_IMAGE'],'not-ready.json')).code,2);
 targetId = 'scr_OTHER';
 assert.equal((await invoke([`${prefix}rel_TEST`],'wrong-target.json')).code,2);
 assert.equal(transport.calls.some(c=>c.method!=='GET'),false);
});

async function prepareInputs(t: TestContext, transport: FakeTransport, flags: string[] = [], token = "test-token") {
 const dir = await testTemp("prepare-files-");
 t.after(() => rm(dir, { recursive: true, force: true }));
 const config = path.join(dir, "config.json");
 await writeFile(config, JSON.stringify({ api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
  project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token }), { mode: 0o600 });
 let attempt = 0;
 return async (...sources: string[]) => {
  for (const source of new Set(sources)) if (source.endsWith(".png")) await writeFile(path.resolve(dir, source), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  transport.calls.length = 0;
  const output = path.join(dir, `prepared-${++attempt}.json`);
  let out = "", puts = 0;
  const code = await run({ ...processRuntime(), argv: ["--config", config, ...flags,
   "playlist", "init", ...sources, "--name", "Lobby", "--output", output, "--target-width", "1920", "--target-height", "1080",
   "--no-transcode", "--no-progress"], settings: {}, cwd: () => dir, transport, signedRawPut: async () => { puts++; return { status: 200 }; },
   stdout: new Writable({ write(c, _e, done) { out += c; done(); } }), stderr: new Writable({ write(_c, _e, done) { done(); } }),
  });
  return { code, body: JSON.parse(out), output, puts };
 };
}

test("init batches supplied ids within both query limits and keeps every page and track in input order", async t => {
 const transport = new FakeTransport()
  .on("GET", "/api/screens/scr_TEST", () => response({ id: "scr_TEST", revision: 7 }))
  .on("GET", "/api/media", req => {
   const ids = req.query!.ids!.split(",");
   return response({ items: ids.reverse().map(id => ({ id, primitive: Number(id.slice(4)) < 100 ? "image" : "audio", state: "ready" })) });
  });
 const invoke = await prepareInputs(t, transport);
 for (const [n, width, batches] of [[60, 32, 1], [61, 32, 1], [228, 32, 3], [228, 3, 2]] as const) {
  const ids = Array.from({ length: n }, (_, i) => `med_${String(i).padStart(width, "0")}`);
  const { code, body, output } = await invoke(...ids, "--screen-id", "scr_TEST");
  assert.equal(code, 0, JSON.stringify(body));
  assert.deepEqual(body.data.media_ids, ids);
  assert.deepEqual(transport.calls.map(req => req.path), ["/api/screens/scr_TEST", ...Array(batches).fill("/api/media")]);
  const queries = transport.calls.slice(1).map(req => req.query!.ids!);
  assert.ok(queries.every(ids => ids.length <= 4096 && ids.split(",").length <= 200));
  assert.deepEqual(queries.flatMap(ids => ids.split(",")), ids);
  const doc = JSON.parse(await readFile(output, "utf8"));
  assert.deepEqual(doc.pages.map((page: any) => page.primitives[0].selector.media_id), ids.slice(0, 100));
  assert.deepEqual((doc.audio?.tracks ?? []).map((track: any) => track.media_id), ids.slice(100));
 }
});

test("init batches Library misses and reads an omitted or repeated id only once", async t => {
 const library = { id: "med_TRACK", primitive: "audio", state: "ready", library: true };
 const transport = new FakeTransport()
  .on("GET", "/api/media", req => response({ items: req.query?.library ? [library] : [media[0]] }))
  .on("GET", "/api/media/med_VIDEO", () => response({ ...media[1], library: true }))
  .on("GET", "/api/media/med_TRACK", () => response(library));
 const invoke = await prepareInputs(t, transport);
 const ids = ["med_TRACK", "med_VIDEO", "med_IMAGE", "med_VIDEO", "med_TRACK"];
 const { code, body, output } = await invoke(...ids);
 assert.equal(code, 0, JSON.stringify(body));
 assert.deepEqual(body.data.media_ids, ids);
 const doc = JSON.parse(await readFile(output, "utf8"));
 assert.deepEqual(doc.pages.map((page: any) => page.primitives[0].selector.media_id), ["med_VIDEO", "med_IMAGE", "med_VIDEO"]);
 assert.deepEqual(doc.audio.tracks.map((track: any) => track.media_id), ["med_TRACK", "med_TRACK"]);
 assert.deepEqual(transport.calls.map(req => [req.path, req.query]), [
  ["/api/media", { ids: "med_TRACK,med_VIDEO,med_IMAGE" }], ["/api/media", { ids: "med_TRACK,med_VIDEO", library: "true" }],
  ["/api/media/med_VIDEO", undefined],
 ]);
 assert.equal((await invoke("med_IMAGE", "med_TRACK")).code, 0);
 assert.deepEqual(transport.calls.map(req => req.path), ["/api/media", "/api/media/med_TRACK"]);
 assert.equal((await invoke("med_VIDEO", "med_VIDEO")).code, 0);
 assert.deepEqual(transport.calls.map(req => req.path), ["/api/media/med_VIDEO"]);
});

test("init scopes both lists to the sole granted project and keeps 61 Library inputs in order", async t => {
 const project = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
 const token = fakeSessionJwt({ exp: 4102444800, projects: { [project]: ["content"] } });
 const ids = Array.from({ length: 61 }, (_, i) => `med_${String(i).padStart(32, "0")}`);
 const transport = new FakeTransport().on("GET", "/api/media", req => {
  const items = req.query?.library ? [...ids].reverse().map(id => ({ id, primitive: "image", state: "ready", library: true })) : [];
  return response({ items });
 });
 const invoke = await prepareInputs(t, transport, [], token);
 const { code, body, output } = await invoke(...ids);
 assert.equal(code, 0, JSON.stringify(body));
 assert.deepEqual(body.data.media_ids, ids);
 assert.deepEqual(JSON.parse(await readFile(output, "utf8")).pages.map((page: any) => page.primitives[0].selector.media_id), ids);
 assert.deepEqual(transport.calls.map(req => req.query), [
  { project, ids: ids.join(",") }, { project, ids: ids.join(","), library: "true" },
 ]);
});

test("init keeps global detail reads across grants even with a selected project", async t => {
 const a = "prj_AAAAAAAAAAAAAAAAAAAAAAAA", b = "prj_BBBBBBBBBBBBBBBBBBBBBBBB";
 const token = fakeSessionJwt({ exp: 4102444800, projects: { [a]: ["content"], [b]: ["content"] } });
 const transport = new FakeTransport()
  .on("GET", "/api/media/med_IMAGE", () => response({ ...media[0], project_id: a }))
  .on("GET", "/api/media/med_VIDEO", () => response({ ...media[1], project_id: b }));
 const invoke = await prepareInputs(t, transport, [], token);
 const ids = ["med_IMAGE", "med_VIDEO", "med_IMAGE"];
 const { code, body } = await invoke(...ids);
 assert.equal(code, 0, JSON.stringify(body));
 assert.deepEqual(body.data.media_ids, ids);
 assert.deepEqual(transport.calls.map(req => [req.path, req.query]), [["/api/media/med_IMAGE", undefined], ["/api/media/med_VIDEO", undefined]]);
});

test("playlist init handles a drive-qualified input as a file, not an iframe URL", async t => {
 const invoke = await prepareInputs(t, memoryBackend());
 // A Windows drive path is a single filename on POSIX. On Windows use the actual temp drive.
 const source = process.platform === "win32" ? path.join(await testTemp("poster-"), "poster.png") : "C:\\pics\\poster.png";
 const result = await invoke(source);
 assert.equal(result.code, 0, JSON.stringify(result.body));
 assert.equal(result.puts, 1);
 assert.equal(result.body.data.uploads[0].source, source);
 assert.equal(JSON.parse(await readFile(result.output, "utf8")).pages[0].primitives[0].primitive, "image");
});

test("init fails at the first bad input, without writing files or trying a later batch", async t => {
 const transport = new FakeTransport()
  .on("GET", "/api/media", () => response({ items: [media[0], { ...media[1], id: "med_OTHER" }, { ...media[1], primitive: "iframe" }] }))
  .on("GET", "/api/media/med_VIDEO", () => response(media[0]));
 const invoke = await prepareInputs(t, transport);
 for (const [inputs, paths, code, detail] of [
  [["med_!", "med_IMAGE", "med_MISSING"], [], 2, /Each input/],
  [["med_IMAGE", "missing.jpg", "med_MISSING"], ["/api/media"], 2, /Each input/],
  [["med_IMAGE", "med_MISSING", "missing.jpg"], ["/api/media", "/api/media/med_MISSING"], 4, /med_MISSING/],
  [["med_MISSING", ...Array.from({ length: 111 }, (_, i) => `med_${String(i).padStart(32, "0")}`)], ["/api/media", "/api/media", "/api/media/med_MISSING"], 4, /med_MISSING/],
  [["menu.png", "med_VIDEO", "med_IMAGE"], ["/api/media", "/api/media/med_VIDEO"], 2, /identity/],
 ] as const) {
  const result = await invoke(...inputs);
  assert.equal(result.code, code, JSON.stringify(result.body));
  assert.match(result.body.error.detail, detail);
  assert.deepEqual(transport.calls.map(req => req.path), paths);
  assert.equal(result.puts, 0);
  await assert.rejects(readFile(result.output), { code: "ENOENT" });
 }
});

test("init propagates a filtered list refusal without retrying the ids", async t => {
 const transport = new FakeTransport().on("GET", "/api/media", () => ({
  status: 429, headers: { "retry-after": "19" }, body: { status: 429, code: "rate_limited", title: "Rate limited", detail: "Try later." },
 }));
 const invoke = await prepareInputs(t, transport);
 const result = await invoke("menu.png", "med_IMAGE", "med_VIDEO");
 assert.equal(result.code, 7, JSON.stringify(result.body));
 assert.equal(result.body.error.retry_after_seconds, 19);
 assert.deepEqual(transport.calls.map(req => req.path), ["/api/media"]);
 assert.equal(result.puts, 0);
 await assert.rejects(readFile(result.output), { code: "ENOENT" });
});

test("a rerun of the largest playlist init finds every earlier upload in the newest rows the lookup reads", async t => {
 const sources = Array.from({ length: 100 }, (_, i) => `still${i}.png`);
 const ready: Record<string, unknown>[] = [];
 const transport = new FakeTransport()
  // The newest rows first, as many as the lookup asks for.
  .on("GET", "/api/media", req => response({ items: [...ready].reverse().slice(0, Number(req.query!.limit ?? 1000)), next_cursor: "older" }))
  .on("POST", "/api/media/uploads", req => {
   const body = req.body as { source_filename: string };
   const id = sources.indexOf(body.source_filename);
   ready.push({ ...body, id: `med_${id}`, operation_id: `op_${id}`, state: "ready", primitive: "image" });
   return { status: 201, headers: { "cache-control": "private, no-store" }, body: {
    id: `upload_${id}`, operation: { id: `op_${id}` }, method: "PUT", headers: {},
    upload_url: `https://storage.example.invalid/upload/${id}`, expires_at: "2099-01-01T00:00:00Z",
   } };
  })
  .on("POST", /^\/api\/media\/uploads\/upload_\d+\/commit$/, req =>
   response({ id: req.path.split("/").at(-2)!.replace("upload_", "op_"), state: "queued" }))
  .on("GET", /^\/api\/operations\/op_\d+$/, req => {
   const id = req.path.split("/").at(-1)!;
   return response({ id, state: "succeeded", result: { media_id: id.replace("op_", "med_") } });
  })
  .on("GET", /^\/api\/media\/med_\d+$/, req => response(ready.find(row => row.id === req.path.split("/").at(-1))));
 const invoke = await prepareInputs(t, transport);
 for (const reused of [false, true]) {
  const { code, body, puts } = await invoke(...sources);
  assert.equal(code, 0, JSON.stringify(body));
  assert.deepEqual(transport.calls.filter(c => c.path === "/api/media").map(c => c.query), [{ limit: "128", primitive: "image" }]);
  assert.equal(body.data.uploads.filter((upload: { reused: boolean }) => upload.reused === reused).length, 100);
  assert.equal(puts, reused ? 0 : 100, "the rerun uploads nothing again");
  // Other images uploaded since sit above the earlier run's rows.
  for (let i = 0; i < 20; i += 1) ready.push({ id: `med_LATER${i}`, operation_id: `op_LATER${i}`, state: "ready", primitive: "image", sha256: "0".repeat(64) });
 }
});

test("playlist init shares one library page across thirteen uploads and reads each ready record once", async t => {
 const sources = Array.from({ length: 13 }, (_, i) => `poster${i}.png`);
 const ready = new Map<string, Record<string, unknown>>();
 const transport = new FakeTransport()
  .on("GET", "/api/media", () => response({ items: [...ready.values()], next_cursor: "older" }))
  .on("POST", "/api/media/uploads", req => {
   const body = req.body as { source_filename: string };
   const id = sources.indexOf(body.source_filename);
   ready.set(`med_${id}`, { ...body, id: `med_${id}`, operation_id: `op_${id}`, state: "ready", primitive: "image" });
   return { status: 201, headers: { "cache-control": "private, no-store" }, body: {
    id: `upload_${id}`, operation: { id: `op_${id}` }, method: "PUT", headers: {},
    upload_url: `https://storage.example.invalid/upload/${id}`, expires_at: "2099-01-01T00:00:00Z",
   } };
  })
  .on("POST", /^\/api\/media\/uploads\/upload_\d+\/commit$/, req =>
   response({ id: req.path.split("/").at(-2)!.replace("upload_", "op_"), state: "queued" }))
  .on("GET", /^\/api\/operations\/op_\d+$/, req => {
   const id = req.path.split("/").at(-1)!;
   return response({ id, state: "succeeded", result: { media_id: id.replace("op_", "med_") } });
  })
  .on("GET", /^\/api\/media\/med_\d+$/, req => response(ready.get(req.path.split("/").at(-1)!)));
 const invoke = await prepareInputs(t, transport);
 for (const reused of [false, true]) {
  const { code, body, output, puts } = await invoke(...sources);
  assert.equal(code, 0, JSON.stringify(body));
  const data = body.data;
  const ids = sources.map((_, i) => `med_${i}`);
  assert.deepEqual(data.media_ids, ids);
  assert.deepEqual(data.uploads.map(({ timing, ...upload }: any) => upload), sources.map((source, i) => ({ source, media_id: ids[i], reused })));
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")).pages.map((page: any) => page.primitives[0].selector.media_id), ids);
  assert.equal(puts, reused ? 0 : 13);
  assert.deepEqual(transport.calls.filter(c => c.path === "/api/media").map(c => c.query), [{ limit: "128", primitive: "image" }]);
  assert.equal(transport.calls.filter(c => c.path.startsWith("/api/operations/")).length, 13);
  assert.deepEqual(transport.calls.filter(c => c.path.startsWith("/api/media/med_")).map(c => c.path).sort(), ids.map(id => `/api/media/${id}`).sort());
  assert.equal(transport.calls.filter(c => !c.path.startsWith("/api/operations/")).length, reused ? 14 : 40);
 }
});

test("init stops on a refused media lookup, then recovers a completed upload after the limit resets", async t => {
 const backend = memoryBackend();
 let refuse: RegExp | undefined;
 const transport = new FakeTransport().on("GET", /.*/, req => {
  if (!refuse?.test(req.path)) return backend.request(req);
  return { status: 429, headers: { "retry-after": "19" }, body: { status: 429, code: "rate_limited", title: "Rate limited", detail: "Try later." } };
 }).on("POST", /.*/, req => backend.request(req));
 const invoke = await prepareInputs(t, transport, ["--idempotency-key", "prepare-retry-test"]);
 for (const { route, sources, puts } of [
  { route: /^\/api\/media$/, sources: ["menu.png", "menu.png"], puts: 0 },
  { route: /^\/api\/media\/med_/, sources: ["menu.png"], puts: 1 },
  { route: /^\/api\/operations\//, sources: ["menu.png"], puts: 0 },
  { route: /^\/api\/media\/med_/, sources: ["menu.png"], puts: 0 },
 ]) {
  refuse = route;
  const result = await invoke(...sources);
  assert.equal(result.code, 7, JSON.stringify(result.body));
  assert.equal(result.body.error.retry_after_seconds, 19);
  assert.equal(transport.calls.filter(c => route.test(c.path)).length, 1);
  assert.equal(result.puts, puts);
  assert.equal(transport.calls.filter(c => c.method === "POST").length, 2 * puts);
  await assert.rejects(readFile(result.output), { code: "ENOENT" });
 }
 refuse = undefined;
 const result = await invoke("menu.png");
 assert.equal(result.code, 0, JSON.stringify(result.body));
 assert.equal(result.body.data.uploads[0].reused, true);
 assert.equal(result.puts, 0);
 assert.equal(transport.calls.some(c => c.method === "POST"), false);
});

test("init recovers a lost read-back and rechecks a cached match before using it", async t => {
 const backend = memoryBackend();
 let reads = 0;
 const transport = new FakeTransport()
  .on("GET", /^\/api\/media\/med_/, async req => {
   if (++reads === 1) throw networkError("Lost read-back");
   const current = await backend.request(req);
   // On the next invocation the listed file was replaced after the list was read.
   if (reads === 3) return response({ ...current.body as object, sha256: "0".repeat(64) });
   return current;
  })
  .on("GET", /.*/, req => backend.request(req))
  .on("POST", /.*/, req => backend.request(req));
 const invoke = await prepareInputs(t, transport);
 const first = await invoke("menu.png");
 assert.equal(first.code, 0, JSON.stringify(first.body));
 assert.equal(first.puts, 1);
 assert.equal(reads, 2);
 const changed = await invoke("menu.png");
 assert.equal(changed.code, 0, JSON.stringify(changed.body));
 assert.equal(changed.body.data.uploads[0].reused, false);
 assert.equal(changed.puts, 1);
 assert.equal(reads, 4);
});

test("file preparation uses upload readiness and protects existing output before remote writes", async t => {
 const dir=await testTemp('prepare-upload-'); t.after(()=>rm(dir,{recursive:true,force:true}));
 const config=dir+'/config.json'; await writeFile(config,JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}),{mode:0o600});
 await writeFile(dir+'/poster.mp4',Buffer.from([0,0,0,24,102,116,121,112]));
 const transport=memoryBackend();
 let puts=0;
 async function invoke() {
  let out='';const code=await run({...processRuntime(),argv:['--config',config,'playlist','init','./poster.mp4','rel_TEST','--name','Lobby','--output','prepared.json','--target-width','1920','--target-height','1080','--no-transcode','--no-progress'],settings:{},cwd:()=>dir,transport,sleep:async()=>{},signedRawPut:async()=>{puts++;return {status:200};},
   stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  return {code,body:JSON.parse(out)};
 }
 const result=await invoke();assert.equal(result.code,0,JSON.stringify(result.body));
 const doc=JSON.parse(await readFile(dir+'/prepared.json','utf8'));
 assert.equal(doc.pages[0].primitives[0].selector.media_id,'med_AAAAAAAAAAAAAAAAAAAAAAAA');
 assert.equal(doc.pages[1].primitives[0].release_id,'rel_TEST');
 assert.equal(result.body.data.publish,undefined); assert.equal(puts,1);
 assert.ok(transport.calls.some(c=>c.path.startsWith('/api/operations/')));
 assert.equal(transport.calls.some(c=>c.path==='/api/playlists'),false);
 const writes=transport.calls.filter(c=>c.method!=='GET').length;
 assert.equal((await invoke()).code,2);assert.equal(puts,1);
 assert.equal(transport.calls.filter(c=>c.method!=='GET').length,writes);
 await rm(dir+'/prepared.json');
 await rm(dir+'/poster.mp4');
 assert.equal((await invoke()).code,2);
 await assert.rejects(readFile(dir+'/prepared.json'));
});

test("file preparation recovers from an interrupted run: empty output is replaced and uploaded media is reused", async t => {
 const dir=await testTemp('prepare-resume-'); t.after(()=>rm(dir,{recursive:true,force:true}));
 const config=dir+'/config.json'; await writeFile(config,JSON.stringify({api_url:'https://api.screenrig.ai',project_id:'prj_AAAAAAAAAAAAAAAAAAAAAAAA',project_name:'Screens',organization_id:'org_AAAAAAAAAAAAAAAAAAAAAAAA',organization_name:'Example organization',token:'test-token'}),{mode:0o600});
 await writeFile(dir+'/poster.mp4',Buffer.from([0,0,0,24,102,116,121,112]));
 // What an interrupted run of an earlier version left behind.
 await writeFile(dir+'/prepared.json','');
 const transport=memoryBackend();
 let puts=0;
 async function invoke(...extra:string[]) {
  let out='';const code=await run({...processRuntime(),argv:['--config',config,'playlist','init','./poster.mp4','rel_TEST','--name','Lobby','--output','prepared.json','--target-width','1920','--target-height','1080','--no-transcode','--no-progress',...extra],settings:{},cwd:()=>dir,transport,sleep:async()=>{},signedRawPut:async()=>{puts++;return {status:200};},
   stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  return {code,body:JSON.parse(out)};
 }
 const first=await invoke(); assert.equal(first.code,0,JSON.stringify(first.body));
 assert.deepEqual(first.body.data.uploads.map((u:any)=>[u.source,u.media_id,u.reused]),[['./poster.mp4','med_AAAAAAAAAAAAAAAAAAAAAAAA',false]]);
 assert.equal(typeof first.body.data.uploads[0].timing.processing_ms,'number');
 assert.deepEqual(first.body.data.media_ids,['med_AAAAAAAAAAAAAAAAAAAAAAAA']); assert.deepEqual(first.body.data.release_ids,['rel_TEST']);
 const second=await invoke('--overwrite'); assert.equal(second.code,0,JSON.stringify(second.body));
 assert.equal(second.body.data.uploads[0].reused,true); assert.equal(puts,1);
 const doc=JSON.parse(await readFile(dir+'/prepared.json','utf8'));
 assert.equal(doc.pages[0].primitives[0].selector.media_id,'med_AAAAAAAAAAAAAAAAAAAAAAAA');
});

for (const sameFile of [false, true]) for (const explicitKey of [false, true]) {
 test(`file preparation isolates ${sameFile ? 'identical' : 'different'} declarations with ${explicitKey ? 'retry-stable explicit' : 'generated'} keys`, async t => {
  const dir = await testTemp('prepare-idempotency-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = dir + '/config.json';
  await writeFile(config, JSON.stringify({ api_url: 'https://api.screenrig.ai', project_id: 'prj_AAAAAAAAAAAAAAAAAAAAAAAA', project_name: 'Screens', organization_id: 'org_AAAAAAAAAAAAAAAAAAAAAAAA', organization_name: 'Example organization', token: 'test-token' }), { mode: 0o600 });
  await writeFile(dir + '/first.mp4', Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  await writeFile(dir + '/second.mp4', Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 1]));
  const declarations = new Map<string, { body: string; response: ReturnType<typeof response> }>();
  const commits = new Map<string, { path: string; body: string; response: ReturnType<typeof response> }>();
  let interrupted = false;
  const conflict = () => ({ status: 409, headers: {}, body: { code: 'idempotency_conflict', title: 'Conflict', status: 409 } });
  const transport = new FakeTransport()
   .on('GET', '/api/project/capabilities', () => response({ media_video_bytes: 500_000_000 }))
   .on('POST', '/api/media/uploads', req => {
    const key = req.headers?.['idempotency-key']; assert.ok(key);
    const body = JSON.stringify(req.body);
    const cached = declarations.get(key);
    if (cached) return cached.body === body ? cached.response : conflict();
    const id = String(declarations.size + 1);
    const accepted = { status: 201, headers: { 'cache-control': 'private, no-store' }, body: {
     id: `upload_${id}`, operation: { id: `op_${id}` }, method: 'PUT', headers: {},
     upload_url: `https://storage.example.invalid/upload/${id}`, expires_at: '2099-01-01T00:00:00Z',
    } };
    declarations.set(key, { body, response: accepted });
    // Simulate acceptance followed by a lost response on the second file.
    if (explicitKey && id === '2' && !interrupted) { interrupted = true; throw networkError('Lost declaration response'); }
    return accepted;
   })
   .on('POST', /^\/api\/media\/uploads\/upload_\d+\/commit$/, req => {
    const key = req.headers?.['idempotency-key']; assert.ok(key);
    const body = JSON.stringify(req.body), cached = commits.get(key);
    if (cached) return cached.path === req.path && cached.body === body ? cached.response : conflict();
    const id = req.path.split('/').at(-2)!.slice('upload_'.length);
    const accepted = response({ id: `op_${id}`, state: 'succeeded', result: { media_id: `med_${id}` } });
    commits.set(key, { path: req.path, body, response: accepted });
    return accepted;
   })
   .on('GET', /^\/api\/operations\/op_\d+$/, req => {
    const id = req.path.split('/').at(-1)!.slice('op_'.length);
    return response({ id: `op_${id}`, state: 'succeeded', result: { media_id: `med_${id}` } });
   })
   .on('GET', /^\/api\/media\/med_\d+$/, req => response({ id: req.path.split('/').at(-1), state: 'ready', primitive: 'video' }));
  async function invoke() {
   let out = '';
   const code = await run({ ...processRuntime(), argv: ['--config', config,
    ...(explicitKey ? ['--idempotency-key', 'prepare-retry-test'] : []),
    'playlist', 'init', './first.mp4', sameFile ? './first.mp4' : './second.mp4',
    '--name', 'Lobby', '--output', 'prepared.json', '--target-width', '1920', '--target-height', '1080', '--no-transcode', '--no-progress'],
    settings: {}, cwd: () => dir, transport, sleep: async () => {}, signedRawPut: async () => ({ status: 200 }),
    stdout: new Writable({ write(c, _e, done) { out += c; done(); } }), stderr: new Writable({ write(_c, _e, done) { done(); } }),
   });
   return { code, body: JSON.parse(out) };
  }
  if (explicitKey) {
   const failed = await invoke(); assert.notEqual(failed.code, 0);
   assert.equal(interrupted, true, JSON.stringify(failed.body));
   await assert.rejects(readFile(dir + '/prepared.json'));
  }
  const result = await invoke(); assert.equal(result.code, 0, JSON.stringify(result.body));
  assert.equal(declarations.size, 2); assert.equal(commits.size, 2);
  assert.equal(new Set([...declarations.keys(), ...commits.keys()]).size, 4);
  // Files upload concurrently, so arrival order does not decide media IDs;
  // each page must still carry the media declared from its own file.
  const declaredBytes = new Map([...declarations.values()].map(({ body, response }) =>
   [`med_${(response.body as { id: string }).id.slice('upload_'.length)}`, JSON.parse(body).bytes]));
  const doc = JSON.parse(await readFile(dir + '/prepared.json', 'utf8'));
  assert.deepEqual(doc.pages.map((p: any) => declaredBytes.get(p.primitives[0].selector.media_id)), [8, sameFile ? 8 : 9]);
  assert.deepEqual(doc.pages.map((p: any) => p.primitives[0].selector.media_id).sort(), ['med_1', 'med_2']);
  const keys = transport.calls.filter(c => c.path === '/api/media/uploads').map(c => c.headers!['idempotency-key']);
  assert.equal(keys.length, explicitKey ? 4 : 2);
  if (explicitKey) {
   assert.deepEqual(keys.slice(0, 2).sort(), keys.slice(2).sort());
   // The upload that committed before the interruption replays its commit.
   const commitKeys = transport.calls.filter(c => c.path.endsWith('/commit')).map(c => c.headers!['idempotency-key']);
   assert.equal(commitKeys.length, 3); assert.equal(new Set(commitKeys).size, 2);
  }
 });
}

test("an existing output pinning release A is never left pinned when init resolves release B", async t => {
 const dir=await testTemp('release-pin-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const output=dir+'/build.json';
 const releaseA='rel_AAAAAAAAAAAAAAAAAAAAAAAA', releaseB='rel_BBBBBBBBBBBBBBBBBBBBBBBB';
 async function invoke(release:string, extra:string[]=[]) {
  let out=''; const transport=new FakeTransport();
  const code=await run({...processRuntime(),argv:['--config',dir+'/config.json','playlist','init',release,'--name','Build','--target-width','1920','--target-height','1080','--output',output,...extra],settings:{},cwd:()=>dir,transport,stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  return {code,body:JSON.parse(out)};
 }
 const pinned=async()=>JSON.stringify(JSON.parse(await readFile(output,'utf8')).pages);
 const first=await invoke(releaseA); assert.equal(first.code,0,JSON.stringify(first.body));
 assert.deepEqual(first.body.data.release_ids,[releaseA]); assert.equal(first.body.data.media_ids,undefined);
 // Without --overwrite the command fails loudly, names the file and the fix, and leaves the file alone.
 const refused=await invoke(releaseB);
 assert.equal(refused.code,2); assert.equal(refused.body.ok,false); assert.equal(refused.body.error.code,'usage_error');
 assert.match(refused.body.error.detail,new RegExp(output.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
 assert.match(refused.body.error.detail,/--overwrite/);
 assert.match(await pinned(),new RegExp(releaseA));
 // With --overwrite the document is rebuilt from the resolved inputs and the envelope names the pin.
 const replaced=await invoke(releaseB,['--overwrite']); assert.equal(replaced.code,0,JSON.stringify(replaced.body));
 assert.deepEqual(replaced.body.data.release_ids,[releaseB]);
 const after=await pinned(); assert.match(after,new RegExp(releaseB)); assert.doesNotMatch(after,new RegExp(releaseA));
});

test("local URL authoring works offline, creates parents, and supports explicit overwrite", async t => {
 const dir=await testTemp('offline-authoring-');t.after(()=>rm(dir,{recursive:true,force:true}));
 const output=dir+'/nested/playlist.json';
 async function invoke(extra:string[]=[]) {
  let out=''; const transport=new FakeTransport();
  const code=await run({...processRuntime(),argv:['--config',dir+'/config.json','playlist','init','https://example.com','--name','Offline','--target-width','1920','--target-height','1080','--output',output,...extra],settings:{},cwd:()=>dir,transport,stdout:new Writable({write(c,_e,d){out+=c;d();}}),stderr:new Writable({write(_c,_e,d){d();}})});
  assert.equal(transport.calls.length,0);return {code,out};
 }
 assert.equal((await invoke()).code,0);
 assert.equal((await invoke()).code,2);
 assert.equal((await invoke(['--overwrite'])).code,0);
 assert.equal(JSON.parse(await readFile(output,'utf8')).name,'Offline');
});

test("application pages hold long by default and short application pages warn without blocking", () => {
 const content=[{primitive:'image',state:'ready',id:'med_IMAGE'},{primitive:'application',release_id:'rel_APP'},{primitive:'iframe',src:'https://example.com/board',title:'board'}];
 const base={name:'Board',content,width:1920,height:1080,fit:'contain'};
 const defaults=preparePlaylist(base);
 assert.deepEqual(defaults.pages.map((p:any)=>p.advance),[{mode:'duration',after_ms:8000},{mode:'duration',after_ms:86400000},{mode:'duration',after_ms:8000}]);
 assert.equal(shortApplicationPageWarning(defaults),undefined);
 const short=preparePlaylist({...base,durationMs:8000});
 assert.deepEqual(short.pages.map((p:any)=>p.advance.after_ms),[8000,8000,8000]);
 const warning=shortApplicationPageWarning(short);
 assert.equal(warning?.code,'application_page_short');
 assert.match(warning!.message,/page_2 \(8000 ms\)/); assert.doesNotMatch(warning!.message,/page_1|page_3/);
 assert.equal(shortApplicationPageWarning(preparePlaylist({...base,durationMs:60000})),undefined);
 // A controller page is bounded by max_ms; an ad slot and a read playlist without primitives are skipped.
 const controller={pages:[{id:'kiosk',advance:{mode:'application',max_ms:30000},primitives:[{primitive:'application',controller:true}]},{id:'ad',type:'adslot'},{id:'plain',advance:{mode:'duration',after_ms:1000},primitives:[{primitive:'image'}]}]};
 assert.match(shortApplicationPageWarning(controller)!.message,/kiosk \(30000 ms\)/);
 assert.equal(shortApplicationPageWarning(undefined),undefined);
});
