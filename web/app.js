const ACTIVE_DEVICE_ID='local';
const ACTIVE_DEVICE_NAME='This PC';
const DEVICE_HEADER='X-Wincontainer-Device';
const state={
 activeDevice:{id:ACTIVE_DEVICE_ID,displayName:ACTIVE_DEVICE_NAME},
 registryActiveId:ACTIVE_DEVICE_ID,
 devices:[{id:ACTIVE_DEVICE_ID,kind:'local',displayName:ACTIVE_DEVICE_NAME}],
 fixtureMode:false,
 gatewayUnavailable:false,
 gatewayMessage:'',
 offline:null,
 snapshot:null,
 activity:[],
 workspace:{type:'container',id:'',mode:'inspect',value:null},
 templates:{items:[],search:'',category:'All',selectedName:null,loading:false},
 probes:{},
 deviceTests:{},
 testingDevices:{},
 pendingMutations:0,
 switching:null,
 generation:0,
 abortControllers:new Set(),
 lifecycle:[],
 menuOpen:false
};
const API_BASE=window.WINCONTAINER_API_BASE||'';
const toolDescriptions={
 wincontainer_pull_image:'Pull an OCI image into the local cache.',wincontainer_load_image:'Load an image archive with chunked upload support.',wincontainer_remove_image:'Remove an image from local storage.',wincontainer_create_network:'Create a bridge network.',wincontainer_remove_network:'Remove a network.',wincontainer_create_volume:'Create persistent storage.',wincontainer_remove_volume:'Remove a volume.',wincontainer_run_container:'Create and start a container.',wincontainer_start_container:'Start a stopped container.',wincontainer_stop_container:'Stop a running container.',wincontainer_restart_container:'Restart a container.',wincontainer_remove_container:'Delete a container.',wincontainer_rename_container:'Rename a container.',wincontainer_start_image_upload:'Start a chunked image upload.',wincontainer_upload_image_chunk:'Upload one base64-encoded image chunk.',wincontainer_finish_image_upload:'Finish a chunked image upload.',wincontainer_redeploy_web_only:'Replace a web container with a new image.'
};
const fields={
 wincontainer_pull_image:[['image','Image reference','text','nginx:latest']],wincontainer_load_image:[['tarPath','Image archive path','text','']],wincontainer_remove_image:[['id','Image','select','',{collection:'images',value:'ID'}]],wincontainer_create_network:[['name','Network name','text','devnet']],wincontainer_remove_network:[['name','Network','select','',{collection:'networks',value:'Name'}]],wincontainer_create_volume:[['name','Volume name','text','app-data']],wincontainer_remove_volume:[['name','Volume','select','',{collection:'volumes',value:'Name'}]],wincontainer_run_container:[['image','Image','text','nginx:latest',{datalist:'images'}],['name','Container name','text','console-demo'],['ports','Port mappings','text','8097:80'],['volumes','Volume mounts','text',''],['env','Environment variables','text','PORT=80'],['network','Network','select','',{collection:'networks',value:'Name',optional:true}]],wincontainer_start_container:[['id','Stopped container','select','',{collection:'containers',value:'ID',filter:'stopped'}]],wincontainer_stop_container:[['id','Running container','select','',{collection:'containers',value:'ID',filter:'running'}]],wincontainer_restart_container:[['id','Running container','select','',{collection:'containers',value:'ID',filter:'running'}]],wincontainer_remove_container:[['id','Container','select','',{collection:'containers',value:'ID'}],['confirmDestructive','Confirm destructive DB action','checkbox','false']],wincontainer_rename_container:[['id','Container','select','',{collection:'containers',value:'ID'}],['name','New name','text','']],wincontainer_start_image_upload:[],wincontainer_upload_image_chunk:[['uploadId','Upload ID','text',''],['sequence','Chunk sequence','number','0'],['base64Chunk','Base64 chunk','textarea','']],wincontainer_finish_image_upload:[['uploadId','Upload ID','text','']],wincontainer_redeploy_web_only:[['webContainerId','Running web container','select','',{collection:'containers',value:'ID',filter:'running'}],['image','Replacement image','select','',{collection:'images',value:'reference'}],['name','Replacement name','text',''],['ports','Port mappings','text','8097:80'],['volumes','Volume mounts','text',''],['env','Environment variables','text',''],['network','Network','select','',{collection:'networks',value:'Name',optional:true}]]
};
const $=s=>document.querySelector(s);const $$=s=>[...document.querySelectorAll(s)];
const GATEWAY_UNAVAILABLE_MESSAGE='Console Gateway unavailable — remote devices and device management are unavailable. Local Device remains available.';
function managementErrorMessage(error,fallback){if(error&&error.code==='console-gateway-unavailable')return GATEWAY_UNAVAILABLE_MESSAGE;return (error&&error.message)||fallback||'The device request failed.'}
const SWITCH_BLOCKED_MESSAGE='Switching is blocked while a foreground operation is in progress.';
const PROBE_STATE_LABELS={checking:'Checking…',ready:'Ready','device-offline':'Offline','identity-changed':'Identity changed','pairing-revoked':'Pairing revoked','wincontainer-not-running':'Wincontainer not running','incompatible-companion':'Incompatible companion','console-gateway-unavailable':'Gateway unavailable','probe-timeout':'Offline','request-timeout':'Offline'};
const PROBE_STATE_EXPLANATIONS={'device-offline':'The Remote Device could not be reached.','identity-changed':'The certificate key does not match the pinned key; re-pairing is required.','pairing-revoked':'The pairing is no longer valid; re-pair the device.','wincontainer-not-running':'Wincontainer is not running on the Remote Device.','incompatible-companion':'The Companion Agent version is not compatible with this Console.','console-gateway-unavailable':GATEWAY_UNAVAILABLE_MESSAGE};
function probeExplanation(probe){if(!probe||probe.state==='ready'||probe.state==='checking')return '';return probe.message||PROBE_STATE_EXPLANATIONS[probe.state]||''}
function activeDeviceId(){return (state.activeDevice&&state.activeDevice.id)||ACTIVE_DEVICE_ID}
function activeDeviceName(){return (state.activeDevice&&state.activeDevice.displayName)||ACTIVE_DEVICE_NAME}
function activeDeviceTarget(){return `Active Device: ${activeDeviceName()}`}
function setDeviceTarget(id,prefix=''){const el=document.getElementById(id);if(el)el.textContent=`${prefix}${activeDeviceTarget()}`}
function isFixtureMode(){return !!state.fixtureMode}
function fixtureReadOnlyMessage(){return 'Fixture Mode is read-only'}
function guardFixtureMutation(){if(!isFixtureMode())return false;toast(fixtureReadOnlyMessage(),'error');return true}
const DEVICE_LOCAL_NOTICE='Not available on a Remote Device in this version';
function isRemoteActiveDevice(){if(isFixtureMode())return false;const id=activeDeviceId();if(id===ACTIVE_DEVICE_ID)return false;const device=state.devices.find(item=>item.id===id);if(device)return device.kind==='remote'&&!isFixtureDevice(device);return false}
function isDeviceLocalOnlyError(error){return !!error&&Number(error.status)===403&&(error.code==='device-local-only'||String(error.message||'').includes(DEVICE_LOCAL_NOTICE))}
function guardDeviceLocalAction(){if(!isRemoteActiveDevice())return false;toast(DEVICE_LOCAL_NOTICE,'error');return true}
function applyDeviceLocalUI(){const remote=isRemoteActiveDevice();document.body.classList.toggle('device-local-blocked',remote);$$('.device-local-notice').forEach(node=>{node.hidden=!remote});if(typeof window.applyContainersDeviceLocalUI==='function')window.applyContainersDeviceLocalUI(remote);if(typeof window.applyImagesDeviceLocalUI==='function')window.applyImagesDeviceLocalUI(remote)}
function registerConsoleLifecycle(module){if(module&&typeof module==='object')state.lifecycle.push(module);return module}
function runLifecycle(hook,...args){state.lifecycle.forEach(module=>{if(module&&typeof module[hook]==='function'){try{module[hook](...args)}catch(error){console.error(`Lifecycle hook ${hook} failed`,error)}}})}
function isFixtureDevice(device){return !!device&&(device.kind==='fixture'||device.fixture===true)}
function normalizeDevice(device){if(!device||device.id==null)return null;return {...device,id:String(device.id),displayName:String(device.displayName||device.name||device.id),kind:device.kind||device.type||'remote'}}
function deviceHostLabel(device){if(!device||device.kind==='local'||isFixtureDevice(device))return '';const host=String(device.host||'');const port=device.port?String(device.port):'';if(!host)return '';if(port&&!host.includes(':'))return `${host}:${port}`;return host}
function deviceKindLabel(device){if(!device)return 'Device';if(isFixtureDevice(device))return 'Demo Device';if(device.kind==='local')return 'Local Device';return 'Remote Device'}
function humanizeState(value){const text=String(value||'').replace(/[-_]+/g,' ').trim();return text?text.charAt(0).toUpperCase()+text.slice(1):''}
function probeLabel(entry){if(!entry)return 'Not checked';if(PROBE_STATE_LABELS[entry.state])return PROBE_STATE_LABELS[entry.state];return humanizeState(entry.state)||'Unavailable'}
function probeErrorState(error){if(!error)return 'device-offline';if(error.code==='probe-timeout'||error.code==='request-timeout')return 'probe-timeout';if(error.code==='console-gateway-unavailable')return 'console-gateway-unavailable';if(error.data&&error.data.state)return error.data.state;const known=['device-offline','identity-changed','pairing-revoked','wincontainer-not-running','incompatible-companion'];if(known.includes(error.code))return error.code;if(Number(error.status)===503)return 'console-gateway-unavailable';return 'device-offline'}
function activeDeviceState(){if(state.switching)return {label:'Switching…',cls:'busy'};if(isFixtureMode())return {label:'Read-only demo',cls:'connected'};if(state.offline)return {label:'Offline',cls:'offline'};if(!state.snapshot)return {label:'Connecting…',cls:'busy'};if(state.snapshot.healthy===false)return {label:'Degraded',cls:'degraded'};return {label:'Connected',cls:'connected'}}
function deviceItemState(device){const active=device.id===activeDeviceId();if(active){const status=activeDeviceState();return {label:status.label,cls:status.cls}}if(isFixtureDevice(device))return {label:'Read-only demo',cls:'connected'};if(device.kind==='local')return {label:'Available locally',cls:'connected'};const probe=state.probes[device.id];if(!probe)return {label:'Not checked',cls:'degraded'};const label=probeLabel(probe);const cls=probe.state==='ready'?'connected':probe.state==='checking'?'busy':'offline';return {label,cls}}
function probeMeta(probe){if(!probe)return '';if(probe.state==='checking')return 'Checking device status…';const parts=[];if(probe.wincontainerVersion)parts.push(`Wincontainer ${probe.wincontainerVersion}`);if(typeof probe.containerCount==='number')parts.push(`${probe.containerCount} container${probe.containerCount===1?'':'s'}`);if(probeExplanation(probe))parts.push(probeExplanation(probe));return parts.join(' · ')}
function deviceItemMeta(device,isActive){const parts=[];if(isActive){if(state.offline){parts.push(state.offline.message||'Device is offline')}else if(state.switching){parts.push('Clearing previous device data…')}else if(state.snapshot){if(state.snapshot.version)parts.push(state.snapshot.version);if(Array.isArray(state.snapshot.containers))parts.push(`${state.snapshot.containers.length} container${state.snapshot.containers.length===1?'':'s'}`)}}else if(device.kind==='remote'){const probe=state.probes[device.id];if(probe){if(probe.state==='checking')return 'Checking device status…';if(probe.wincontainerVersion)parts.push(`Wincontainer ${probe.wincontainerVersion}`);if(typeof probe.containerCount==='number')parts.push(`${probe.containerCount} container${probe.containerCount===1?'':'s'}`);if(probeExplanation(probe))parts.push(probeExplanation(probe))}}return parts.join(' · ')}
function switchBlocked(){return state.pendingMutations>0}
const FIXTURE_DISABLED_SELECTORS=['[data-action]','[data-im-delete]','[data-im-update]','[data-ct-row-action]','[data-ct-group-action]','[data-stack-action]','[data-stack-apply]','[data-stack-profiles]','[data-tpl-pull]','[data-tpl-create]','[data-tpl-create-all]','#ct-detail-start','#ct-detail-stop','#ct-detail-delete','#ct-access-toggle','#ct-shell-selector','#ct-shell-command','#ct-shell-run','#ct-files-import','#ct-files-import-input','#ct-files-refresh','#ct-file-edit','#ct-file-save','#ct-file-delete','#ct-file-export','#im-build-open','#im-detail-delete','#im-detail-update','#im-build-context','#im-build-browse','#im-build-dockerfile','#im-build-tag','#im-build-args','#im-build-target','#im-build-labels','#im-build-nocache','#im-build-pull','#im-build-cancel','#im-build-submit','#im-folder-up','#im-folder-select','#stack-import-name','#stack-import-yaml','#stack-import-button','#dialog-submit','#dialog-fields input','#dialog-fields textarea','#dialog-fields select','#exec-command','#exec-form button[type="submit"]'];
function applyFixtureModeUI(){const on=isFixtureMode();const banner=$('#fixture-banner');if(banner)banner.hidden=!on;document.body.classList.toggle('fixture-mode',on);if(on){FIXTURE_DISABLED_SELECTORS.forEach(selector=>{$$(selector).forEach(element=>{if(element.matches('button,input,textarea,select'))element.disabled=true;element.setAttribute('aria-disabled','true')})})}applyDeviceLocalUI()}
function setActiveDevice(device){if(!device||!device.id)return;state.activeDevice={id:String(device.id),displayName:String(device.displayName||device.id)};const label=$('#active-device-label');if(label)label.textContent=activeDeviceName()}
function renderSwitcher(){
 const button=$('#device-switcher-button');if(!button)return;
 const active=state.activeDevice||{id:ACTIVE_DEVICE_ID,displayName:ACTIVE_DEVICE_NAME};
 const activeEntry=state.devices.find(device=>device.id===active.id)||{id:active.id,displayName:active.displayName,kind:active.id==='local'?'local':'remote'};
 const status=activeDeviceState();
 const nameNode=$('#switcher-device-name');if(nameNode)nameNode.textContent=activeDeviceName();
 const hostNode=$('#switcher-device-host');const hostText=deviceHostLabel(activeEntry);if(hostNode){hostNode.textContent=hostText;hostNode.hidden=!hostText}
 const stateNode=$('#switcher-device-state');if(stateNode)stateNode.textContent=status.label;
 const versionNode=$('#switcher-device-version');const versionText=!state.offline&&state.snapshot&&state.snapshot.version?String(state.snapshot.version):'';if(versionNode){versionNode.textContent=versionText;versionNode.hidden=!versionText}
 const dot=$('#switcher-device-dot');if(dot)dot.className=`switcher-state-dot ${status.cls}`;
 button.setAttribute('aria-expanded',String(!!state.menuOpen));
 const busyNode=$('#switcher-busy');if(busyNode){busyNode.hidden=!switchBlocked();busyNode.textContent=SWITCH_BLOCKED_MESSAGE}
 const gatewayFlag=$('#switcher-gateway-flag');if(gatewayFlag){gatewayFlag.hidden=!state.gatewayUnavailable;gatewayFlag.textContent=GATEWAY_UNAVAILABLE_MESSAGE}
 const menu=$('#device-switcher-menu');if(menu)menu.hidden=!state.menuOpen;
 const menuState=$('#switcher-menu-state');if(menuState)menuState.textContent=state.gatewayUnavailable?'Gateway unavailable':`${state.devices.length} device${state.devices.length===1?'':'s'}`;
 const gatewayNote=$('#switcher-gateway-note');if(gatewayNote){gatewayNote.hidden=!state.gatewayUnavailable;gatewayNote.textContent=GATEWAY_UNAVAILABLE_MESSAGE}
 const blockedNote=$('#switcher-blocked-note');if(blockedNote){blockedNote.hidden=!switchBlocked();blockedNote.textContent=SWITCH_BLOCKED_MESSAGE}
 const switchingNote=$('#switcher-switching-note');if(switchingNote){const target=state.switching?state.devices.find(device=>device.id===state.switching):null;switchingNote.hidden=!state.switching;switchingNote.textContent=state.switching?`Switching to ${target?target.displayName:state.switching}…`:''}
 const list=$('#switcher-device-list');if(list){
  list.replaceChildren();
  state.devices.forEach(device=>{
   const isActive=device.id===activeDeviceId();
   const itemStatus=deviceItemState(device);
   const item=document.createElement('button');item.type='button';item.className=`switcher-device-item${isActive?' active':''}`;item.setAttribute('role','menuitemradio');item.setAttribute('aria-checked',String(isActive));item.dataset.switchDevice=device.id;
   const blocked=!!state.switching||switchBlocked()||isFixtureMode()||(state.gatewayUnavailable&&device.kind==='remote');
   item.disabled=blocked;item.setAttribute('aria-disabled',String(blocked));
   const top=document.createElement('span');top.className='switcher-item-top';
   const name=document.createElement('span');name.className='switcher-item-name';name.textContent=device.displayName;top.append(name);
   if(isActive){const badge=document.createElement('span');badge.className='switcher-item-badge';badge.textContent='Active';top.append(badge)}
   item.append(top);
   const sub=document.createElement('span');sub.className='switcher-item-sub';
   const kind=document.createElement('span');kind.className='switcher-item-kind';kind.textContent=deviceKindLabel(device);sub.append(kind);
   const host=deviceHostLabel(device);if(host){const hostSpan=document.createElement('span');hostSpan.className='switcher-item-host';hostSpan.textContent=host;sub.append(hostSpan)}
   const stateSpan=document.createElement('span');stateSpan.className=`switcher-item-state ${itemStatus.cls}`;stateSpan.textContent=itemStatus.label;sub.append(stateSpan);
   item.append(sub);
   const metaText=deviceItemMeta(device,isActive);if(metaText){const meta=document.createElement('span');meta.className='switcher-item-meta';meta.textContent=metaText;item.append(meta)}
   list.append(item);
  });
 }
 const manage=$('#switcher-manage-devices');if(manage)manage.disabled=isFixtureMode()||state.gatewayUnavailable||!!state.switching;
 const add=$('#switcher-add-device');if(add)add.disabled=isFixtureMode()||state.gatewayUnavailable||!!state.switching;
 if($('#manage-devices-dialog')&&$('#manage-devices-dialog').open)renderManageDevices();
}
function setSwitcherMenuOpen(open){state.menuOpen=!!open;renderSwitcher();if(state.menuOpen)probeInactiveRemoteDevices()}
async function probeInactiveRemoteDevices(){
 if(isFixtureMode()||state.gatewayUnavailable)return;
const probeGeneration=state.probeGeneration=(state.probeGeneration||0)+1;
 const targets=state.devices.filter(device=>device.kind==='remote'&&device.id!==activeDeviceId());
 if(!targets.length)return;
 targets.forEach(device=>{state.probes[device.id]={state:'checking'}});
 renderSwitcher();
 await Promise.all(targets.map(async device=>{
  try{
   const result=await fetchJson(`${API_BASE}/api/devices/${encodeURIComponent(device.id)}/test`,{method:'POST',management:true,timeoutMs:3000,timeoutCode:'probe-timeout'});
  if(probeGeneration!==state.probeGeneration||!state.devices.some(item=>item.id===device.id))return;
   state.probes[device.id]={...(result||{}),deviceId:device.id,state:(result&&result.state)||'ready'};
  }catch(error){
  if(probeGeneration!==state.probeGeneration||!state.devices.some(item=>item.id===device.id))return;
   const probeState=probeErrorState(error);
   if(probeState==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=(error&&error.message)||''}
   state.probes[device.id]={deviceId:device.id,state:probeState,message:managementErrorMessage(error,'Device could not be reached.')};
  }
  renderSwitcher();
 }));
}
async function loadDevices(){
 try{
  const registry=await api('/api/devices',{management:true});
  const list=registry&&Array.isArray(registry.devices)?registry.devices.map(normalizeDevice).filter(Boolean):[];
  const fixture=!!registry&&(registry.fixtureMode===true||list.some(device=>device&&device.fixture===true&&device.readOnly===true));
  state.fixtureMode=fixture;
  state.gatewayUnavailable=false;state.gatewayMessage='';
  if(fixture){
   state.devices=list.length?list:[{id:'demo',kind:'fixture',displayName:'Demo Device',state:'ready',readOnly:true,fixture:true}];
   const active=state.devices.find(device=>device.id===String(registry.activeDeviceId))||state.devices[0];
   if(active)setActiveDevice(active);
   state.registryActiveId=active?active.id:'demo';state.probes={};
  }else{
   let devices=list;
   if(!devices.some(device=>device.kind==='local'||device.id==='local'))devices.unshift({id:ACTIVE_DEVICE_ID,kind:'local',displayName:ACTIVE_DEVICE_NAME});
   state.devices=devices;
   const requested=registry&&registry.activeDeviceId!=null?String(registry.activeDeviceId):activeDeviceId();
   let active=devices.find(device=>device.id===requested);
   if(!active)active=devices.find(device=>device.kind==='local'||device.id==='local')||devices[0];
   if(active){state.registryActiveId=active.id;setActiveDevice(active)}
   state.probes={};state.deviceTests={};
  }
 }catch(error){
  state.gatewayUnavailable=true;state.gatewayMessage=(error&&error.message)||'';
  if(!state.fixtureMode){
   const local=state.devices.find(device=>device.kind==='local'||device.id==='local')||{id:ACTIVE_DEVICE_ID,kind:'local',displayName:ACTIVE_DEVICE_NAME};
   state.devices=[local];state.registryActiveId=ACTIVE_DEVICE_ID;setActiveDevice(local);state.probes={};
  }
 }finally{renderSwitcher();applyFixtureModeUI()}
}
function apiHeaders(extra,deviceId){const headers={...(extra||{})};if(!Object.keys(headers).some(key=>key.toLowerCase()==='content-type'))headers['Content-Type']='application/json';headers[DEVICE_HEADER]=deviceId!=null?String(deviceId):activeDeviceId();return headers}
function apiRequestError(message,status,code,data){const error=new Error(message);error.status=status||0;error.code=code||'';error.data=data||null;return error}
function isCancelledError(error){return !!error&&(error.cancelled===true||error.code==='request-cancelled')}
function isOfflineError(error){if(!error||isCancelledError(error))return false;if(!error.status)return true;if([502,503,504].includes(Number(error.status)))return true;return ['wincontainer-not-running','device-offline','console-gateway-unavailable','console-unreachable','pairing-revoked','identity-changed','incompatible-companion'].includes(error.code)}
function requestPath(url){let path=String(url||'');if(API_BASE&&path.startsWith(API_BASE))path=path.slice(API_BASE.length);if(!path.startsWith('/'))path=`/${path}`;return path}
function renderOfflineState(){const banner=$('#offline-banner');if(!banner)return;const offline=state.offline;banner.hidden=!offline;if(!offline)return;const title=$('#offline-banner-title');const message=$('#offline-banner-message');if(title)title.textContent=`${activeDeviceName()} is offline`;if(message)message.textContent=offline.message||'Wincontainer is not running or could not be reached.'}
function handleConnectionFailure(error){if(!isOfflineError(error))return false;state.offline={message:(error&&error.message)||'Wincontainer is not running or could not be reached.',code:(error&&error.code)||'wincontainer-not-running'};state.snapshot=null;renderOfflineState();render();return true}
async function fetchJson(url,options={}){
 const opts={...(options||{})};
 const method=String(opts.method||'GET').toUpperCase();
 const readOnly=['GET','HEAD','OPTIONS'].includes(method);
 const path=requestPath(url);
 const management=opts.management===true||path.startsWith('/api/devices');
 const timeoutMs=Number(opts.timeoutMs||0);
 const timeoutCode=opts.timeoutCode||'request-timeout';
 const backgroundRead=opts.backgroundRead===true;
 const backgroundBuild=opts.backgroundBuild===true;
 const deviceId=opts.deviceId!=null?String(opts.deviceId):null;
 delete opts.management;delete opts.timeoutMs;delete opts.timeoutCode;delete opts.backgroundRead;delete opts.backgroundBuild;delete opts.deviceId;
 if(isFixtureMode()&&!readOnly){const err=apiRequestError(fixtureReadOnlyMessage(),403,'fixture-read-only',{fixture:true,source:'fixture'});toast(err.message,'error');throw err}
 const trackedMutation=!readOnly&&!management&&!backgroundRead&&!backgroundBuild;
 const generation=state.generation;
 const controller=new AbortController();
 const externalSignal=opts.signal;
 if(externalSignal){if(externalSignal.aborted)controller.abort();else externalSignal.addEventListener('abort',()=>controller.abort(),{once:true})}
 opts.signal=controller.signal;
 let timer=null;
 let didTimeout=false;
 if(timeoutMs>0)timer=setTimeout(()=>{didTimeout=true;controller.abort()},timeoutMs);
 if(!management&&!backgroundBuild)state.abortControllers.add(controller);
 if(trackedMutation){state.pendingMutations+=1;renderSwitcher()}
 try{
  let response;
  try{
   response=await fetch(url,{...opts,headers:apiHeaders(opts.headers,deviceId)});
  }catch(error){
   if(controller.signal.aborted||(error&&error.name==='AbortError')){
    if(didTimeout){const err=apiRequestError(`Request timed out after ${Math.max(1,Math.round(timeoutMs/1000))} seconds`,0,timeoutCode,null);err.timedOut=true;throw err}
    const err=apiRequestError('Request cancelled',0,'request-cancelled',null);err.cancelled=true;throw err;
   }
   if(!backgroundBuild&&generation!==state.generation){const err=apiRequestError('Request cancelled',0,'request-cancelled',null);err.cancelled=true;throw err}
   const err=apiRequestError('The Console server could not be reached.',0,'console-unreachable',null);
   if(!management&&!backgroundBuild)handleConnectionFailure(err);
   throw err;
  }
  let data=null;
  try{data=await response.json()}catch(error){if(controller.signal.aborted||(error&&error.name==='AbortError')){if(didTimeout){const err=apiRequestError(`Request timed out after ${Math.max(1,Math.round(timeoutMs/1000))} seconds`,0,timeoutCode,null);err.timedOut=true;throw err}const err=apiRequestError('Request cancelled',0,'request-cancelled',null);err.cancelled=true;throw err}data=null}
  if(!management&&!backgroundBuild&&generation!==state.generation){const err=apiRequestError('Request cancelled',0,'request-cancelled',null);err.cancelled=true;throw err}
  if(!response.ok){
   const err=apiRequestError((data&&(data.error||data.message))||`Request failed (HTTP ${response.status})`,response.status,(data&&data.code)||'',data);
   if(!management&&!backgroundBuild&&generation===state.generation)handleConnectionFailure(err);
   throw err;
  }
  return data||{};
 }finally{
  if(timer!==null)clearTimeout(timer);
  if(!management&&!backgroundBuild)state.abortControllers.delete(controller);
  if(trackedMutation){state.pendingMutations=Math.max(0,state.pendingMutations-1);renderSwitcher()}
 }
}
async function api(url,options={}){return fetchJson(API_BASE+url,options)}
function toast(message,type='success'){const node=document.createElement('div');node.className=`toast ${type}`;node.textContent=message;$('#alert-region').append(node);setTimeout(()=>node.remove(),4500)}
function addActivity(text,type='action'){state.activity.unshift({text,type,time:new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})});state.activity=state.activity.slice(0,5);renderActivity()}
function normalizeSnapshot(snapshot){return{...snapshot,containers:(snapshot.containers||[]).map(item=>({...item,ID:item.ID||item.Id})),images:(snapshot.images||[]).map(item=>({...item,ID:item.ID||item.Id})),networks:(snapshot.networks||[]).map(item=>({...item,ID:item.ID||item.Id})),volumes:snapshot.volumes||[]}}
async function refresh(){const button=$('#refresh-button');const generation=state.generation;const token=(state.refreshToken=(state.refreshToken||0)+1);if(button)button.classList.add('spin');try{const snapshot=normalizeSnapshot(await api('/api/snapshot'));if(generation!==state.generation)return;state.snapshot=snapshot;state.offline=null;renderOfflineState();render();addActivity('Runtime snapshot synchronized','sync')}catch(error){if(isCancelledError(error)||generation!==state.generation)return;if(isOfflineError(error)){if(!state.offline)state.offline={message:error.message||'Wincontainer is not running or could not be reached.',code:error.code||'wincontainer-not-running'};state.snapshot=null;renderOfflineState();render();addActivity('Runtime offline','error')}else{toast(error.message,'error')}}finally{if(button&&token===state.refreshToken)button.classList.remove('spin')}}
async function retryActiveDevice(){await refresh();if(state.offline)return;const active=document.querySelector('.view.active');const view=active?active.id.replace('view-',''):'';if(view==='containers'&&typeof refreshContainers==='function')refreshContainers(false);else if(view==='images'&&typeof loadImages==='function')loadImages(false);else if(view==='stacks'&&typeof loadStacks==='function')loadStacks();else if(view==='diagnostics')loadDiagnostics();else if(view==='templates'&&typeof showTemplates==='function')showTemplates()}
function currentViewName(){const active=document.querySelector('.view.active');return active?active.id.replace(/^view-/,''):'overview'}
function closeAllDialogs(){$$('dialog[open]').forEach(dialog=>{try{dialog.close()}catch(error){/* ignore */}})}
function clearTransientAppData(){
 state.snapshot=null;state.offline=null;state.activity=[];state.probes={};
 state.workspace={type:'container',id:'',mode:'inspect',value:null};
 state.templates={items:[],search:'',category:'All',selectedName:null,loading:false};
 const diagnosticsStatus=$('#diagnostics-status');if(diagnosticsStatus)diagnosticsStatus.innerHTML='';
 const diagnosticsEndpoints=$('#diagnostics-endpoints');if(diagnosticsEndpoints)diagnosticsEndpoints.innerHTML='';
 const templateList=$('#template-list');if(templateList)templateList.innerHTML='';
 const templateDetail=$('#template-detail');if(templateDetail)templateDetail.innerHTML='';
 const inspectOutput=$('#workspace-inspect');if(inspectOutput)inspectOutput.textContent='';
 const logsOutput=$('#workspace-logs');if(logsOutput)logsOutput.textContent='';
 const execOutput=$('#workspace-exec-output');if(execOutput)execOutput.textContent='';
}
async function reloadActiveDeviceViews(){
 const view=currentViewName();
 await refresh();
 if(state.switching)return;
 showView(view);
 if(view==='toolbox')renderTools();
}
async function switchActiveDevice(targetId){
 const target=state.devices.find(device=>String(device.id)===String(targetId));
 if(!target||state.switching)return;
 if(isFixtureMode()){toast(fixtureReadOnlyMessage(),'error');return}
 if(String(target.id)===String(activeDeviceId())){state.menuOpen=false;renderSwitcher();return}
 if(switchBlocked()){toast(SWITCH_BLOCKED_MESSAGE,'error');renderSwitcher();return}
 if(state.gatewayUnavailable&&target.kind==='remote'){toast(GATEWAY_UNAVAILABLE_MESSAGE,'error');return}
 state.menuOpen=false;
 const previous={...state.activeDevice};
 const previousRegistryId=state.registryActiveId;
 state.switching=target.id;
 state.probeGeneration=(state.probeGeneration||0)+1;
 state.generation+=1;
 state.abortControllers.forEach(controller=>{try{controller.abort()}catch(error){/* ignore */}});
 state.abortControllers.clear();
 renderSwitcher();
 runLifecycle('suspend');
 closeAllDialogs();
 runLifecycle('clear');
 clearTransientAppData();
 setActiveDevice(target);
 state.registryActiveId=target.id;
 renderOfflineState();
 render();
 let persistError=null;
 try{
  await fetchJson(API_BASE+'/api/devices/active',{method:'PUT',management:true,body:JSON.stringify({deviceId:target.id})});
 }catch(error){persistError=error}
 if(persistError){
  const gatewayFailure=state.gatewayUnavailable||Number(persistError.status)===503||persistError.code==='console-gateway-unavailable'||!persistError.status;
  const canUseLocal=target.kind==='local'&&gatewayFailure;
  if(canUseLocal){
   state.gatewayUnavailable=true;
   state.gatewayMessage=persistError.message||state.gatewayMessage;
   toast('Switched to Local Device for this session. The Console Gateway is unavailable, so the choice could not be saved.','error');
  }else{
   if(gatewayFailure){state.gatewayUnavailable=true;state.gatewayMessage=persistError.message||state.gatewayMessage}
   state.switching=null;
   setActiveDevice(previous);
   state.registryActiveId=previousRegistryId;
   renderOfflineState();
   render();
   toast(persistError.message||'Could not switch Active Device.','error');
   await reloadActiveDeviceViews();
   return;
  }
 }
 state.switching=null;
 state.offline=null;
 state.probes={};
 renderOfflineState();
 renderSwitcher();
 await reloadActiveDeviceViews();
 state.switching=null;
 renderSwitcher();
 probeInactiveRemoteDevices();
}
function emptyStateText(fallback){if(state.offline)return `${activeDeviceName()} is offline. ${state.offline.message||'Wincontainer is not running or could not be reached.'}`;return fallback||'Nothing to display.'}
function render(){renderSwitcher();const s=state.snapshot;const health=$('#health-label');const dot=$('#health-dot');const runtime=$('#runtime-version');const adapter=$('#adapter-label');const lastSync=$('#last-sync');const deviceLabel=$('#active-device-label');if(deviceLabel)deviceLabel.textContent=activeDeviceName();if(!s){if(health)health.textContent=state.offline?'Offline':'Connecting';if(dot)dot.classList.remove('ok');if(runtime)runtime.textContent='--';if(adapter)adapter.textContent=state.offline?'Not connected':'Connecting';if(lastSync)lastSync.textContent=state.offline?'Not connected':'Connecting';[['containers',0],['images',0],['networks',0],['volumes',0]].forEach(([key,value])=>{const metric=$(`#metric-${key}`);if(metric)metric.textContent=value;const nav=$(`#nav-${key}`);if(nav)nav.textContent=value});if($('#running-count'))$('#running-count').textContent='0 running';if($('#image-size'))$('#image-size').textContent='0 B';renderPulse();renderContainers();renderImages();renderNetworks();renderVolumes();renderActivity();applyFixtureModeUI();return}if(health)health.textContent=s.healthy?'Healthy':'Degraded';if(dot)dot.classList.toggle('ok',!!s.healthy);if(runtime)runtime.textContent=s.version||'--';if(adapter)adapter.textContent=isFixtureMode()?'Fixture Mode (read-only)':s.adapter==='rest'?'Direct REST':s.adapter?'Live MCP relay':'Connected';if(lastSync)lastSync.textContent=`Synced ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`;const counts=[['containers',s.containers.length],['images',s.images.length],['networks',s.networks.length],['volumes',s.volumes.length]];counts.forEach(([key,value])=>{$(`#metric-${key}`).textContent=value;$(`#nav-${key}`).textContent=value});const running=s.containers.filter(c=>c.State===2).length;$('#running-count').textContent=`${running} running`;$('#image-size').textContent=formatBytes(s.images.reduce((a,i)=>a+(i.Size||0),0));renderPulse();renderContainers();renderImages();renderNetworks();renderVolumes();renderActivity();applyFixtureModeUI()}
function renderManageDevices(){
 const list=$('#manage-device-list');if(!list)return;
 const gatewayNote=$('#manage-gateway-note');if(gatewayNote)gatewayNote.hidden=!state.gatewayUnavailable;
 const addButton=$('#manage-add-device');if(addButton)addButton.disabled=isFixtureMode()||state.gatewayUnavailable;
 list.replaceChildren();
 state.devices.forEach(device=>{
  const isActive=device.id===activeDeviceId();
 const explicitTest=state.deviceTests[device.id];
 const baseStatus=deviceItemState(device);
 const status=explicitTest?{label:probeLabel(explicitTest),cls:explicitTest.state==='ready'?'connected':explicitTest.state==='checking'?'busy':'offline'}:baseStatus;
  const row=document.createElement('div');row.className=`manage-device-row${isActive?' active':''}`;row.dataset.deviceRow=device.id;
  const head=document.createElement('div');head.className='manage-device-head';
  const name=document.createElement('strong');name.textContent=device.displayName;head.append(name);
  const sub=document.createElement('span');sub.className='manage-device-sub';sub.textContent=deviceHostLabel(device)||deviceKindLabel(device);head.append(sub);
  row.append(head);
  const meta=document.createElement('div');meta.className='manage-device-meta';
 const pieces=[deviceKindLabel(device),status.label];const extraMeta=explicitTest?probeMeta(explicitTest):deviceItemMeta(device,isActive);if(extraMeta)pieces.push(extraMeta);if(isActive)pieces.push('Active Device');
  meta.textContent=pieces.join(' · ');row.append(meta);
  if(device.kind==='remote'&&!isFixtureDevice(device)){
   const actions=document.createElement('div');actions.className='manage-device-actions';
  const busy=state.gatewayUnavailable||!!state.switching||!!state.testingDevices[device.id];
  const edit=document.createElement('button');edit.type='button';edit.textContent='Edit';edit.dataset.manageAction='edit';edit.dataset.deviceId=device.id;edit.disabled=busy;actions.append(edit);
  const test=document.createElement('button');test.type='button';test.textContent=state.testingDevices[device.id]?'Testing…':'Test Connection';test.dataset.manageAction='test';test.dataset.deviceId=device.id;test.disabled=busy;actions.append(test);
  const remove=document.createElement('button');remove.type='button';remove.textContent='Remove';remove.className='device-danger';remove.dataset.manageAction='remove';remove.dataset.deviceId=device.id;remove.disabled=busy;actions.append(remove);
   row.append(actions);
  }
  list.append(row);
 });
}
function openManageDevices(){
 if(isFixtureMode()){toast(fixtureReadOnlyMessage(),'error');return}
 state.menuOpen=false;renderSwitcher();renderManageDevices();
 const dialog=$('#manage-devices-dialog');if(dialog&&!dialog.open)dialog.showModal();
}
function closeManageDevices(){const dialog=$('#manage-devices-dialog');if(dialog&&dialog.open)dialog.close()}
function openDeviceForm(mode='add',device=null){
 if(isFixtureMode()){toast(fixtureReadOnlyMessage(),'error');return}
 const dialog=$('#device-form-dialog');const form=$('#device-form');if(!dialog||!form)return;
 form.reset();form.dataset.mode=mode;form.dataset.deviceId=device?device.id:'';
 const editing=mode==='edit'&&device;
 const title=$('#device-form-title');if(title)title.textContent=editing?'Edit Device':'Add Windows Device';
 const description=$('#device-form-description');if(description)description.textContent=editing?'Update this Windows Device display name or network address.':'Pair a Windows Device running the Companion Agent using its pairing code and fingerprint.';
 const submit=$('#device-form-submit');if(submit)submit.textContent=editing?'Save Changes':'Add Device';
 const errorBox=$('#device-form-error');if(errorBox){errorBox.hidden=true;errorBox.textContent=''}
 ['device-pairing-code-row','device-fingerprint-row'].forEach(id=>{const row=$(`#${id}`);if(row)row.hidden=!!editing});
 const name=$('#device-display-name');if(name)name.value=editing?device.displayName||'':'';
 const host=$('#device-host');if(host)host.value=editing?device.host||'':'';
 const port=$('#device-port');if(port)port.value=editing&&device.port?String(device.port):'5443';
 const code=$('#device-pairing-code');if(code)code.value='';
 const fingerprint=$('#device-fingerprint');if(fingerprint)fingerprint.value='';
 if(!dialog.open)dialog.showModal();
 if(name)name.focus();
}
function clearDeviceFormSecrets(){['device-pairing-code','device-fingerprint'].forEach(id=>{const input=$(`#${id}`);if(input)input.value=''})}
function closeDeviceForm(){const dialog=$('#device-form-dialog');if(dialog&&dialog.open)dialog.close();clearDeviceFormSecrets()}
async function testRemoteDevice(deviceId){
 if(isFixtureMode()||state.gatewayUnavailable||state.testingDevices[deviceId])return;
 const device=state.devices.find(item=>item.id===deviceId);if(!device)return;
 state.testingDevices[deviceId]=true;renderSwitcher();
 try{
  const result=await fetchJson(`${API_BASE}/api/devices/${encodeURIComponent(deviceId)}/test`,{method:'POST',management:true,timeoutMs:3000,timeoutCode:'probe-timeout'});
  const test={...(result||{}),deviceId,state:(result&&result.state)||'ready'};
  if(test.state==='console-gateway-unavailable'&&!test.message)test.message=GATEWAY_UNAVAILABLE_MESSAGE;
  state.deviceTests[deviceId]=test;state.probes[deviceId]=test;
  if(test.state==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=test.message||GATEWAY_UNAVAILABLE_MESSAGE}
 }catch(error){
  const test={deviceId,state:probeErrorState(error),message:managementErrorMessage(error,'Device could not be reached.')};
  state.deviceTests[deviceId]=test;state.probes[deviceId]=test;
  if(test.state==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=test.message}
 }finally{delete state.testingDevices[deviceId];renderSwitcher()}
}
async function confirmRemoveDevice(){
 const dialog=$('#device-remove-dialog');if(!dialog)return;
 const deviceId=dialog.dataset.deviceId||'';
 const errorBox=$('#device-remove-error');const showError=message=>{if(errorBox){errorBox.textContent=message;errorBox.hidden=false}};
 if(errorBox){errorBox.hidden=true;errorBox.textContent=''}
 if(isFixtureMode()){showError(fixtureReadOnlyMessage());return}
 const confirmButton=$('#device-remove-confirm');if(confirmButton&&confirmButton.disabled)return;
 if(confirmButton)confirmButton.disabled=true;
 try{
  const result=await api(`/api/devices/${encodeURIComponent(deviceId)}`,{method:'DELETE',management:true});
  const wasActive=activeDeviceId()===deviceId;
  const resolvedActive=result&&result.activeDeviceId!=null?String(result.activeDeviceId):'local';
  if(wasActive||resolvedActive!==activeDeviceId()){
   closeRemoveDevice();
   state.menuOpen=false;state.switching=resolvedActive;
   state.probeGeneration=(state.probeGeneration||0)+1;
   state.generation+=1;
   state.abortControllers.forEach(controller=>{try{controller.abort()}catch(error){/* ignore */}});
   state.abortControllers.clear();
   runLifecycle('suspend');
   closeAllDialogs();
   runLifecycle('clear');
   clearTransientAppData();
   await loadDevices();
   state.offline=null;state.probes={};state.deviceTests={};
   renderOfflineState();render();
   state.switching=null;
   await reloadActiveDeviceViews();
   renderSwitcher();
   probeInactiveRemoteDevices();
  }else{
   delete state.deviceTests[deviceId];
   closeRemoveDevice();
   await loadDevices();
   renderSwitcher();
   probeInactiveRemoteDevices();
  }
  toast('Windows Device removed.');
 }catch(error){
  showError(managementErrorMessage(error,'The device could not be removed.'));
  if(error&&error.code==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=managementErrorMessage(error);renderSwitcher()}
 }finally{if(confirmButton)confirmButton.disabled=isFixtureMode()||state.gatewayUnavailable}
}
function openRemoveDevice(device){const dialog=$('#device-remove-dialog');if(!dialog||!device)return;dialog.dataset.deviceId=device.id;const msg=$('#device-remove-message');if(msg)msg.textContent=`Remove ${device.displayName} from this Console? Only the local device record and credentials are removed; the Windows Device itself is not changed.`;const err=$('#device-remove-error');if(err){err.hidden=true;err.textContent=''}setDeviceTarget('device-remove-active-device');if(!dialog.open)dialog.showModal()}
function closeRemoveDevice(){const dialog=$('#device-remove-dialog');if(dialog&&dialog.open)dialog.close()}
async function submitDeviceForm(){
 const form=$('#device-form');if(!form||form.dataset.submitting==='true')return;
 const mode=form.dataset.mode||'add';const deviceId=form.dataset.deviceId||'';
 const errorBox=$('#device-form-error');const showError=message=>{if(errorBox){errorBox.textContent=message;errorBox.hidden=false}};
 const submit=$('#device-form-submit');
 if(errorBox){errorBox.hidden=true;errorBox.textContent=''}
 if(isFixtureMode()){showError(fixtureReadOnlyMessage());return}
 const displayName=($('#device-display-name')?.value||'').trim();
 const host=($('#device-host')?.value||'').trim();
 const portText=($('#device-port')?.value||'').trim();
 const port=portText?Number(portText):undefined;
 const pairingCode=($('#device-pairing-code')?.value||'').trim();
 const fingerprint=($('#device-fingerprint')?.value||'').trim();
 if(!displayName){showError('Display name is required.');return}
 if(!host){showError('Host or IP address is required.');return}
 if(port!==undefined&&(!Number.isInteger(port)||port<1||port>65535)){showError('Port must be between 1 and 65535.');return}
 if(mode==='add'){
  if(!pairingCode){showError('Pairing code is required.');return}
  if(!fingerprint){showError('Fingerprint is required.');return}
  if(!/^[0-9a-f]{32}$/.test(fingerprint.replace(/[\s:-]/g,'').toLowerCase())){showError('Fingerprint must be 32 hex characters.');return}
 }
 let body;
 if(mode==='edit'){
  const device=state.devices.find(item=>item.id===deviceId);
  if(!device){showError('The device is no longer available.');return}
  const changes={};
  if(displayName!==(device.displayName||''))changes.displayName=displayName;
  if(host!==(device.host||''))changes.host=host;
  if(port!==undefined&&port!==Number(device.port||5443))changes.port=port;
  if(!Object.keys(changes).length){showError('No changes to save.');return}
  body=changes;
 }else{
  body={displayName,host,port:port??5443,pairingCode,fingerprint};
 }
 const priorProbes={...state.probes};const priorTests={...state.deviceTests};
 form.dataset.submitting='true';if(submit)submit.disabled=true;
 try{
  const result=await api(mode==='edit'?`/api/devices/${encodeURIComponent(deviceId)}`:'/api/devices',{method:mode==='edit'?'PUT':'POST',body:JSON.stringify(body),management:true});
  closeDeviceForm();
  await loadDevices();
  if(!state.gatewayUnavailable){
   for(const device of state.devices){
    if(device.kind!=='remote')continue;
    if(priorProbes[device.id])state.probes[device.id]=priorProbes[device.id];
    if(priorTests[device.id])state.deviceTests[device.id]=priorTests[device.id];
   }
   const test=result&&result.test;
   if(test){
    const targetId=String(test.deviceId||(mode==='edit'?deviceId:'')||(result.device&&result.device.id)||'');
    if(targetId&&state.devices.some(device=>device.id===targetId)){
     const deviceTest={...test,deviceId:targetId,state:test.state||'ready'};
     if(deviceTest.state==='console-gateway-unavailable'&&!deviceTest.message)deviceTest.message=GATEWAY_UNAVAILABLE_MESSAGE;
     state.probes[targetId]=deviceTest;
     state.deviceTests[targetId]=deviceTest;
     if(deviceTest.state==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=deviceTest.message||GATEWAY_UNAVAILABLE_MESSAGE}
    }
   }
  }
  renderSwitcher();
  toast(mode==='edit'?'Device updated.':'Windows Device added.');
 }catch(error){
  showError(managementErrorMessage(error,'The device request failed.'));
  if(error&&error.code==='console-gateway-unavailable'){state.gatewayUnavailable=true;state.gatewayMessage=managementErrorMessage(error);renderSwitcher()}
 }finally{delete form.dataset.submitting;if(submit)submit.disabled=isFixtureMode()||state.gatewayUnavailable}
}
function initDeviceSwitcherUi(){
 const button=$('#device-switcher-button');if(!button)return;
 button.addEventListener('click',()=>setSwitcherMenuOpen(!state.menuOpen));
 const menu=$('#device-switcher-menu');if(menu){
  menu.addEventListener('click',event=>{
   const item=event.target.closest('[data-switch-device]');
   if(item&&!item.disabled){if(typeof switchActiveDevice==='function')switchActiveDevice(item.dataset.switchDevice);return}
   if(event.target.closest('#switcher-manage-devices')){openManageDevices();return}
   if(event.target.closest('#switcher-add-device')){state.menuOpen=false;renderSwitcher();openDeviceForm('add');return}
  });
 }
 document.addEventListener('click',event=>{if(!state.menuOpen)return;if(event.target.closest('#device-switcher'))return;state.menuOpen=false;renderSwitcher()});
 document.addEventListener('keydown',event=>{if(event.key==='Escape'&&state.menuOpen){state.menuOpen=false;renderSwitcher()}});
 $('#manage-devices-close')?.addEventListener('click',closeManageDevices);
 $('#manage-devices-done')?.addEventListener('click',closeManageDevices);
 $('#manage-add-device')?.addEventListener('click',()=>openDeviceForm('add'));
 $('#manage-device-list')?.addEventListener('click',event=>{const action=event.target.closest('[data-manage-action]');if(!action)return;const device=state.devices.find(item=>item.id===action.dataset.deviceId);if(!device)return;if(action.dataset.manageAction==='edit')openDeviceForm('edit',device);else if(action.dataset.manageAction==='remove')openRemoveDevice(device);else if(action.dataset.manageAction==='test')testRemoteDevice(device.id)});
 $('#device-form-close')?.addEventListener('click',closeDeviceForm);
 $('#device-form-cancel')?.addEventListener('click',closeDeviceForm);
 $('#device-form-dialog')?.addEventListener('close',clearDeviceFormSecrets);
 $('#device-form')?.addEventListener('submit',event=>{event.preventDefault();submitDeviceForm()});
 $('#device-remove-close')?.addEventListener('click',closeRemoveDevice);
 $('#device-remove-cancel')?.addEventListener('click',closeRemoveDevice);
 $('#device-remove-confirm')?.addEventListener('click',confirmRemoveDevice);
}
initDeviceSwitcherUi();
function formatBytes(bytes){if(!bytes)return'0 B';const units=['B','KB','MB','GB'];const i=Math.floor(Math.log(bytes)/Math.log(1024));return`${(bytes/Math.pow(1024,i)).toFixed(i?1:0)} ${units[i]}`}
function renderPulse(){const list=$('#pulse-list');const containers=(state.snapshot&&state.snapshot.containers)||[];list.innerHTML=containers.slice(0,4).map(c=>`<div class="pulse-item"><div class="pulse-icon">▣</div><div class="pulse-main"><strong>${esc(c.Name)}</strong><span>${esc(c.Image)} · ${esc((c.ID||'').slice(0,12))}</span></div><span class="state ${c.State===2?'running':'stopped'}">${c.State===2?'RUNNING':'STOPPED'}</span></div>`).join('')||`<div class="empty">${esc(emptyStateText('No containers found.'))}</div>`}
function renderContainers(){if(typeof renderContainersTab==='function')renderContainersTab()}
function renderImages(){if(typeof renderImagesTab==='function')renderImagesTab()}
function renderNetworks(){const networks=(state.snapshot&&state.snapshot.networks)||[];if(!networks.length&&state.offline){$('#networks-table').innerHTML=`<div class="empty">${esc(emptyStateText())}</div>`;return}const rows=networks.map(n=>[`<strong>${esc(n.Name)}</strong><span class="mono">${esc((n.ID||'').slice(0,14))}</span>`,esc(n.Driver),`<button class="mini-button" data-action="wincontainer_remove_network" data-prefill="${esc(n.Name)}">Remove</button>`]);$('#networks-table').innerHTML=table(['Name','Driver','Actions'],rows)}
function renderVolumes(){const volumes=(state.snapshot&&state.snapshot.volumes)||[];if(!volumes.length&&state.offline){$('#volumes-table').innerHTML=`<div class="empty">${esc(emptyStateText())}</div>`;return}const rows=volumes.map(v=>[`<strong>${esc(v.Name)}</strong>`,esc(v.Driver),`<button class="mini-button" data-inspect="volume" data-id="${esc(v.Name)}">Inspect</button><button class="mini-button" data-action="wincontainer_remove_volume" data-prefill="${esc(v.Name)}">Remove</button>`]);$('#volumes-table').innerHTML=table(['Name','Driver','Actions'],rows)}
function table(headers,rows){if(!rows.length)return'<div class="empty">Nothing to display.</div>';return`<table class="data-table"><thead><tr>${headers.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(cell=>`<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`}
function renderActivity(){$('#activity-list').innerHTML=state.activity.map(a=>`<div class="activity-item"><span class="activity-marker"></span><div class="activity-text">${esc(a.text)}<small>${a.time}</small></div></div>`).join('')||'<div class="empty">No activity yet.</div>'}
function renderTools(){const groups=Object.keys(toolDescriptions).map(tool=>`<article class="tool-card"><strong>${tool}</strong><span>${toolDescriptions[tool]}</span><button class="secondary-button" data-action="${tool}">Open tool</button></article>`);$('#tool-grid').innerHTML=groups.join('');applyFixtureModeUI()}
async function loadDiagnostics(){try{const data=await api('/api/diagnostics');renderDiagnostics(data)}catch(error){toast(error.message,'error')}}
function renderDiagnostics(data){const rest=data.rest||{};const cards=[['MCP adapter',data.adapter||'unknown',data.adapter==='mcp relay'],['MCP tools',`${data.toolCount||0} registered`,true],['REST health',`${rest.status?.health||0} response`,rest.status?.health===200],['REST info',`${rest.status?.info||0} response`,rest.status?.info===200],['REST version',`${rest.status?.version||0} response`,rest.status?.version===200]];$('#diagnostics-status').innerHTML=cards.map(([label,value,ok])=>`<article class="diagnostic-card"><span class="kicker">${label}</span><strong>${esc(value)}</strong><span class="diag-state ${ok?'ok':'warn'}">${ok?'CONNECTED':'CHECK'}</span></article>`).join('');const endpoints=[['MCP endpoint',data.mcpEndpoint||'not configured'],['REST base',data.restBaseUrl||'unknown'],['WSLC version',rest.version?.version||rest.health?.wslcVersion||'unknown'],['Runtime status',rest.health?.wslcAvailable?'WSLC available':'unknown']];$('#diagnostics-endpoints').innerHTML=endpoints.map(([label,value])=>`<div class="endpoint-row"><span>${label}</span><code>${esc(value)}</code></div>`).join('')}
function showView(view){$$('.nav-item').forEach(n=>n.classList.toggle('active',n.dataset.view===view));$$('.view').forEach(v=>v.classList.toggle('active',v.id===`view-${view}`));const titles={'how-it-works':'How it works','diagnostics':'Diagnostics'};$('#page-title').textContent=titles[view]||view[0].toUpperCase()+view.slice(1);if(view==='toolbox')renderTools();if(view==='diagnostics')loadDiagnostics();if(view==='templates')showTemplates();if(typeof window.onConsoleViewChange==='function')window.onConsoleViewChange(view);window.dispatchEvent(new CustomEvent('console:view',{detail:{view}}));applyFixtureModeUI()}
function resourceItems(meta){let items=state.snapshot?.[meta.collection]||[];if(meta.filter==='running')items=items.filter(item=>item.State===2);if(meta.filter==='stopped')items=items.filter(item=>item.State!==2);return items}
function resourceLabel(item,collection){if(collection==='containers')return `${item.Name||item.ID} · ${item.Image||'unknown image'} · ${item.State===2?'running':'stopped'}`;if(collection==='images')return `${item.Repository||'<untagged>'}${item.Tag?`:${item.Tag}`:''}`;return item.Name||item.ID}
function resourceValue(item,meta){if(meta.value==='reference')return `${item.Repository||''}${item.Tag?`:${item.Tag}`:''}`;return item[meta.value]||item.ID||item.Name}
function fieldValue(name,prefill){if(prefill&&typeof prefill==='object')return prefill[name]??'';return(name==='id'&&prefill)||''}
function renderSelect(name,label,meta,prefill){const items=resourceItems(meta);const options=items.map(item=>{const value=resourceValue(item,meta);return `<option value="${esc(value)}" ${String(value)===String(fieldValue(name,prefill))?'selected':''}>${esc(resourceLabel(item,meta.collection))}</option>`}).join('');const empty=meta.optional?'(none)':`No ${meta.filter||''} ${meta.collection} available`;return `<div class="field"><label for="field-${name}">${label}</label><select id="field-${name}" data-key="${name}" ${items.length?'':'disabled'}>${meta.optional?'<option value="">(none)</option>':''}${options||(!meta.optional?`<option value="">${empty}</option>`:'')}</select></div>`}
function renderInput(name,label,type,placeholder,meta,prefill){const value=fieldValue(name,prefill);let list='',datalist='';if(meta&&meta.datalist){list=`list="dl-${meta.datalist}"`;datalist=`<datalist id="dl-${meta.datalist}">${(state.snapshot?.[meta.datalist]||[]).map(i=>{const repo=i.Repository||'';const tag=i.Tag&&i.Tag!=='<none>'?i.Tag:'';const ref=tag?`${repo}:${tag}`:repo;return ref?`<option value="${esc(ref)}"></option>`:''}).join('')}</datalist>`}const body=type==='textarea'?`<textarea id="field-${name}" data-key="${name}" placeholder="${placeholder}">${esc(value)}</textarea>`:type==='checkbox'?`<input id="field-${name}" data-key="${name}" type="checkbox">`:`<input id="field-${name}" data-key="${name}" type="${type}" placeholder="${placeholder}" ${list} value="${esc(value)}">`;return`<div class="field"><label for="field-${name}">${label}</label>${body}${datalist}</div>`}
function openAction(tool,prefill=''){if(guardFixtureMutation())return;const dialog=$('#action-dialog');$('#dialog-title').textContent=tool.replace('wincontainer_','').replaceAll('_',' ');$('#dialog-description').textContent=toolDescriptions[tool]||'Execute this Wincontainer MCP operation.';const definitions=fields[tool]||[['arguments','JSON arguments','textarea','{}']];$('#dialog-fields').innerHTML=definitions.map(([name,label,type,placeholder,meta])=>type==='select'?renderSelect(name,label,meta,prefill):renderInput(name,label,type,placeholder,meta,prefill)).join('');dialog.dataset.tool=tool;setDeviceTarget('dialog-active-device');dialog.showModal()}
async function executeAction(){if(guardFixtureMutation())return;const dialog=$('#action-dialog');const tool=dialog.dataset.tool;const args={};$$('#dialog-fields [data-key]').forEach(input=>{if(input.type==='checkbox')args[input.dataset.key]=input.checked;else if(input.value)args[input.dataset.key]=input.type==='number'?Number(input.value):input.value});try{await api('/api/action',{method:'POST',body:JSON.stringify({tool,arguments:args})});dialog.close();toast(`${tool.replace('wincontainer_','')} completed`);addActivity(`${tool} completed`);await refresh()}catch(error){toast(error.message,'error');addActivity(`${tool} failed`,'error')}}
function esc(value){return String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function showTemplates(){if(!state.templates.items.length&&!state.templates.loading)loadTemplates();else renderTemplates()}
async function loadTemplates(refresh=false){state.templates.loading=true;try{const data=await api('/api/templates'+(refresh?'?refresh=1':''));state.templates.items=data.templates||[];state.templates.source=data.source;state.templates.fetchedAt=data.fetchedAt;if(state.templates.selectedName&&!state.templates.items.some(t=>t.name===state.templates.selectedName))state.templates.selectedName=null;renderTemplates()}catch(error){$('#template-grid').innerHTML=`<div class="tpl-error"><p>${esc(error.message)}</p><button class="secondary-button" data-tpl-retry>Retry</button></div>`;$('#template-detail').hidden=true}finally{state.templates.loading=false}}
function verificationBadge(verification){if(!verification||!verification.status)return'';const cls=verification.status==='verified'?'verified':verification.status==='partially_verified'?'partial':'';const label=verification.status==='verified'?'✓ Verified':verification.status==='partially_verified'?'◐ Partial':'? Unknown';return cls?`<span class="tpl-badge ${cls}">${label}</span>`:''}
function renderTemplates(){const st=state.templates;const cats=[...new Set(st.items.map(t=>t.category).filter(Boolean))].sort();const sel=$('#template-category');if(sel){const current=sel.value;sel.innerHTML='<option value="All">All categories</option>'+cats.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');if(cats.includes(current))sel.value=current;else{sel.value='All';st.category='All'}}const query=(st.search||'').toLowerCase();const filtered=st.items.filter(t=>(st.category==='All'||t.category===st.category)&&`${t.name} ${t.description} ${t.category} ${t.image}`.toLowerCase().includes(query));$('#template-count').textContent=`${filtered.length} of ${st.items.length} templates`;$('#template-grid').innerHTML=filtered.map(t=>`<article class="template-card${t.name===st.selectedName?' active':''}" data-tpl-select="${esc(t.name)}"><div class="template-meta"><span class="tpl-badge">${esc(t.category||'Other')}</span>${verificationBadge(t.metadata&&t.metadata.verification)}</div><h3>${esc(t.name)}</h3><p>${esc(t.description)}</p><span class="tpl-services">${t.services.length} service(s) · ${esc((t.services[0]&&t.services[0].image)||'')}</span></article>`).join('')||'<div class="tpl-error"><p>No templates match your filters.</p></div>';renderTemplateDetail();applyFixtureModeUI()}
function selectTemplate(name){state.templates.selectedName=name;renderTemplates()}
function renderTemplateDetail(){const t=state.templates.items.find(x=>x.name===state.templates.selectedName);const el=$('#template-detail');if(!t){el.hidden=true;return}el.hidden=false;const meta=t.metadata;const svcRows=t.services.map((s,i)=>`<div class="service-row"><div class="svc-detail"><strong>${esc(s.containerName)}</strong> <code>${esc(s.image)}</code><div class="svc-meta">${s.ports.length} port(s) · ${s.volumes.length} volume(s) · ${s.env.length} env var(s)</div></div><div class="svc-actions">${imageIsLocal(s.image)?'':`<button class="mini-button" data-tpl-pull="${i}">Pull image</button>`}<button class="mini-button" data-tpl-create="${i}">Create container</button></div></div>`).join('')||'<p class="template-notes">No runnable services found in this template.</p>';const createAll=t.services.length>1?`<div class="dialog-actions" style="margin-top:14px"><button class="primary-button" data-tpl-create-all>Create all (${t.services.length} services)</button></div>`:'';const website=t.website?`<a class="tpl-badge" href="${esc(t.website)}" target="_blank" rel="noopener">↗ ${esc(t.website.replace(/^https?:\/\//,''))}</a>`:'';el.innerHTML=`<div class="template-detail-head"><div><span class="kicker">${esc(t.category||'Template')}</span><h3>${esc(t.name)}</h3><div class="template-meta">${verificationBadge(meta&&meta.verification)}${website}<span class="tpl-services">${esc(t.image)}</span></div></div><button class="close-button" data-tpl-close aria-label="Close details">×</button></div><p class="template-notes">${esc(t.description)}</p><div class="dialog-device-target" role="note">${esc(activeDeviceTarget())}</div>${svcRows}${createAll}${renderMetadata(meta)}<div id="template-detail-status" class="tpl-status-line"></div>`}
function renderMetadata(meta){if(!meta)return'';let html='';if((meta.access&&((meta.access.urls||[]).length||(meta.access.ports||[]).length))){html+=`<div class="meta-section"><h4>Access</h4>`;(meta.access.urls||[]).forEach(u=>{html+=`<p><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></p>`});(meta.access.ports||[]).forEach(p=>{html+=`<p><code>${esc(p.service||'')}: ${p.host??''}:${p.container??''}/${esc(p.protocol||'tcp')}</code></p>`});html+=`</div>`}if((meta.credentials||[]).length){html+=`<div class="meta-section"><h4>Credentials</h4><ul>`;meta.credentials.forEach(c=>{html+=`<li><code>${esc(c.service)}.${esc(c.name)}</code> ${c.insecure_demo_default?'<span class="meta-warn">⚠ demo default</span>':''} <span class="template-notes">(${esc(c.provenance||'')})</span></li>`});html+=`</ul></div>`}if((meta.volumes||[]).length){html+=`<div class="meta-section"><h4>Volumes</h4><ul>`;meta.volumes.forEach(v=>{html+=`<li><code>${esc(v.source)} → ${esc(v.target)}</code>${v.read_only?' <span class="meta-warn">(read-only)</span>':''}${(v.source.startsWith('/')||v.source.startsWith('.'))?' <span class="meta-warn">⚠ host path</span>':''}</li>`});html+=`</ul></div>`}if((meta.setup_notes||[]).length){html+=`<div class="meta-section"><h4>Setup notes</h4><ol>`;meta.setup_notes.forEach(n=>{html+=`<li>${esc(n)}</li>`});html+=`</ol></div>`}if((meta.documentation_urls||[]).length){html+=`<div class="meta-section"><h4>Documentation</h4><ul>`;meta.documentation_urls.forEach(u=>{html+=`<li><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></li>`});html+=`</ul></div>`}return html}
function imageIsLocal(image){const refs=(state.snapshot&&state.snapshot.images||[]).map(i=>{const repo=i.Repository||'';const tag=i.Tag&&i.Tag!=='<none>'?i.Tag:'';return tag?`${repo}:${tag}`:repo}).filter(Boolean);const wanted=(image||'').split('/').pop();return refs.includes(image)||refs.some(r=>r.split('/').pop()===wanted)}
function runTool(tool,args){if(guardFixtureMutation())return Promise.reject(new Error(fixtureReadOnlyMessage()));return api('/api/action',{method:'POST',body:JSON.stringify({tool,arguments:args})}).then(r=>{addActivity(`${tool} completed`);return r}).catch(error=>{addActivity(`${tool} failed`,'error');throw error})}
function runArgs(svc){const args={image:svc.image,name:svc.containerName};const ports=(svc.ports||[]).join(', ');const volumes=(svc.volumes||[]).join(', ');const env=(svc.env||[]).join(', ');if(ports)args.ports=ports;if(volumes)args.volumes=volumes;if(env)args.env=env;return args}
async function createFromTemplate(template,index,useDialog){if(guardFixtureMutation())return;const svc=template&&template.services[index];if(!svc)return;const status=()=>$('#template-detail-status');try{if(!imageIsLocal(svc.image)){status().textContent=`Pulling ${svc.image}…`;await runTool('wincontainer_pull_image',{image:svc.image});toast(`Pulled ${svc.image}`)}if(useDialog){status().textContent='';openAction('wincontainer_run_container',runArgs(svc))}else{status().textContent=`Creating ${svc.containerName}…`;await runTool('wincontainer_run_container',runArgs(svc));toast(`Container ${svc.containerName} created`);await refresh()}status().textContent=''}catch(error){toast(error.message,'error');status().textContent=error.message}}
async function createAll(template){if(guardFixtureMutation())return;if(!template||template.services.length<2)return;for(let i=0;i<template.services.length;i++){await createFromTemplate(template,i,false)}renderTemplateDetail();addActivity(`Created all services for ${template.name}`)}
document.addEventListener('click',event=>{const nav=event.target.closest('[data-view]');if(nav)showView(nav.dataset.view);const target=event.target.closest('[data-view-target]');if(target)showView(target.dataset.viewTarget);const action=event.target.closest('[data-action]');if(action)openAction(action.dataset.action,action.dataset.prefill||'');const inspect=event.target.closest('[data-inspect]');if(inspect)openWorkspace(inspect.dataset.inspect,inspect.dataset.id,'inspect');const logs=event.target.closest('[data-logs]');if(logs)openWorkspace('container',logs.dataset.logs,'logs');const exec=event.target.closest('[data-exec]');if(exec)openWorkspace('container',exec.dataset.exec,'exec');const tab=event.target.closest('[data-workspace-tab]');if(tab)switchWorkspace(tab.dataset.workspaceTab);const workspaceAction=event.target.closest('[data-workspace-action]');if(workspaceAction)workspaceAction.dataset.workspaceAction==='refresh-inspect'?loadInspect():loadLogs();const tplSelect=event.target.closest('[data-tpl-select]');if(tplSelect)selectTemplate(tplSelect.dataset.tplSelect);const tplCreate=event.target.closest('[data-tpl-create]');if(tplCreate)createFromTemplate(state.templates.items.find(x=>x.name===state.templates.selectedName),Number(tplCreate.dataset.tplCreate),true);const tplCreateAll=event.target.closest('[data-tpl-create-all]');if(tplCreateAll)createAll(state.templates.items.find(x=>x.name===state.templates.selectedName));const tplPull=event.target.closest('[data-tpl-pull]');if(tplPull){const t=state.templates.items.find(x=>x.name===state.templates.selectedName);const svc=t&&t.services[Number(tplPull.dataset.tplPull)];if(svc)runTool('wincontainer_pull_image',{image:svc.image}).then(()=>{toast(`Pulled ${svc.image}`);renderTemplateDetail()}).catch(error=>toast(error.message,'error'))}const tplClose=event.target.closest('[data-tpl-close]');if(tplClose){state.templates.selectedName=null;renderTemplates()}const tplRetry=event.target.closest('[data-tpl-retry]');if(tplRetry)loadTemplates(true)});
function openWorkspace(type,id,mode){const item=(state.snapshot?.[`${type}s`]||[]).find(resource=>(resource.ID||resource.Name)===id);state.workspace={type,id,mode,value:null};$('#workspace-icon').textContent=type==='container'?'▣':type==='image'?'◒':'◫';$('#workspace-kicker').textContent=`${type.toUpperCase()} WORKSPACE`;$('#workspace-title').textContent=item?.Name||item?.Repository||id.slice(0,16);$('#workspace-subtitle').textContent=`${item?.Image||item?.Tag||type}  ·  ${id}`;$('#workspace-status').textContent='';setDeviceTarget('workspace-active-device');$('#inspect-output').textContent='';$('#logs-output').textContent='';$('#exec-output').textContent='';$('#exec-command').value='echo hello';$$('.workspace-tab').forEach(tab=>{tab.hidden=type!=='container'&&tab.dataset.workspaceTab!=='inspect'});$('#workspace-dialog').showModal();switchWorkspace(type==='container'?mode:'inspect')}
function switchWorkspace(mode){state.workspace.mode=mode;$$('.workspace-tab').forEach(tab=>tab.classList.toggle('active',tab.dataset.workspaceTab===mode));$$('.workspace-view').forEach(view=>view.classList.toggle('active',view.id===`workspace-${mode}`));if(mode==='inspect')loadInspect();if(mode==='logs')loadLogs();if(mode==='exec')setTimeout(()=>$('#exec-command').focus(),50)}
function workspaceBusy(message){$('#workspace-status').textContent=message;$('#workspace-status').className='workspace-status loading'}
function workspaceReady(){const node=$('#workspace-status');node.textContent='';node.className='workspace-status'}
async function loadInspect(){const {type,id}=state.workspace;workspaceBusy('Fetching live resource definition…');try{const value=await api(`/api/inspect?type=${type}&id=${encodeURIComponent(id)}`);$('#inspect-output').textContent=JSON.stringify(value,null,2);workspaceReady();addActivity(`Inspected ${type} ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
async function loadLogs(){const {id}=state.workspace;workspaceBusy('Streaming recent logs…');try{const value=await api(`/api/logs?id=${encodeURIComponent(id)}&tail=${$('#logs-tail').value}`);$('#logs-output').textContent=value.logs||'(no recent output)';workspaceReady();addActivity(`Read logs for ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
function showWorkspaceError(error){$('#workspace-status').textContent=error.message;$('#workspace-status').className='workspace-status error'}
async function executeInWorkspace(event){event.preventDefault();if(guardFixtureMutation())return;const command=$('#exec-command').value.trim();if(!command)return;const {id}=state.workspace;workspaceBusy('Executing command…');$('#exec-output').textContent='';try{const value=await api('/api/exec',{method:'POST',body:JSON.stringify({id,command})});const output=value.stdout||value.stderr||JSON.stringify(value,null,2);$('#exec-output').textContent=output;workspaceReady();addActivity(`Executed command in ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
$('#refresh-button').addEventListener('click',refresh);$('#offline-retry').addEventListener('click',()=>retryActiveDevice());$('#action-form').addEventListener('submit',event=>{event.preventDefault();if(event.submitter&&event.submitter.value==='cancel'){event.currentTarget.closest('dialog')?.close();return}executeAction()});loadDevices().finally(()=>refresh());
$('#diagnostics-refresh').addEventListener('click',loadDiagnostics);$('#templates-refresh').addEventListener('click',()=>loadTemplates(true));$('#template-search').addEventListener('input',event=>{state.templates.search=event.target.value;renderTemplates()});$('#template-category').addEventListener('change',event=>{state.templates.category=event.target.value;renderTemplates()});
$('#workspace-close').addEventListener('click',()=>$('#workspace-dialog').close());$('#exec-form').addEventListener('submit',executeInWorkspace);$('#workspace-dialog').addEventListener('click',event=>{if(event.target===event.currentTarget)event.currentTarget.close()});
