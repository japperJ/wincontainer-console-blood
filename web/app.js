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
 snapshotError:null,
 snapshot:null,
 activity:[],
 workspace:{type:'container',id:'',mode:'inspect',value:null},
 templates:{items:[],search:'',category:'All',selectedName:null,loading:false,composeOnlyIds:[],composeCatalog:{status:'idle',templateIds:[],templates:[],error:''}},
 startupTask:{status:null,loading:false,busy:false,error:'',token:0},
 remoteUpdates:{jobs:{},loading:false,submitting:{},errors:{},inputs:{},advanced:{},token:0,pollGeneration:0,pollTimer:null,signature:''},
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
function activeDeviceState(){if(state.switching)return {label:'Switching…',cls:'busy'};if(isFixtureMode())return {label:'Read-only demo',cls:'connected'};if(state.offline)return {label:'Offline',cls:'offline'};if(state.snapshotError)return {label:'Error',cls:'degraded'};if(!state.snapshot)return {label:'Connecting…',cls:'busy'};if(state.snapshot.healthy===false)return {label:'Degraded',cls:'degraded'};return {label:'Connected',cls:'connected'}}
function deviceItemState(device){const active=device.id===activeDeviceId();if(active){const status=activeDeviceState();return {label:status.label,cls:status.cls}}if(isFixtureDevice(device))return {label:'Read-only demo',cls:'connected'};if(device.kind==='local')return {label:'Available locally',cls:'connected'};const probe=state.probes[device.id];if(!probe)return {label:'Not checked',cls:'degraded'};const label=probeLabel(probe);const cls=probe.state==='ready'?'connected':probe.state==='checking'?'busy':'offline';return {label,cls}}
function containerCountLabel(count){return `${count} container${count===1?'':'s'}`}
function usefulVersion(value){if(value==null)return '';const text=String(value).trim();if(!text)return '';const lower=text.toLowerCase();if(lower==='unavailable'||lower==='not available'||lower==='unknown')return '';return text}
function snapshotVersions(snapshot){const source=snapshot||{};const legacy=!(Object.prototype.hasOwnProperty.call(source,'wslcVersion')||Object.prototype.hasOwnProperty.call(source,'wincontainerVersion'));return {wincontainer:legacy?'':usefulVersion(source.wincontainerVersion),wslc:legacy?usefulVersion(source.version):(usefulVersion(source.wslcVersion)||usefulVersion(source.version))}}
function probeVersions(probe){const source=probe||{};const legacy=!(Object.prototype.hasOwnProperty.call(source,'wslcVersion')||Object.prototype.hasOwnProperty.call(source,'gatewayVersion')||Object.prototype.hasOwnProperty.call(source,'agentVersion'));return {gateway:legacy?'':usefulVersion(source.gatewayVersion),wincontainer:legacy?'':usefulVersion(source.wincontainerVersion),wslc:legacy?usefulVersion(source.wincontainerVersion):usefulVersion(source.wslcVersion)}}
function versionSummary(versions){return `Wincontainer version ${versions.wincontainer||'Unknown'} · WSLC version ${versions.wslc||'Unknown'}`}
function appendProbeDetails(parts,probe){if(probe.state==='ready'){const versions=probeVersions(probe);parts.push(`Gateway version ${versions.gateway||'Unknown'}`);parts.push(`Wincontainer version ${versions.wincontainer||'Unknown'}`);parts.push(`WSLC version ${versions.wslc||'Unknown'}`)}if(typeof probe.containerCount==='number')parts.push(containerCountLabel(probe.containerCount));const explanation=probeExplanation(probe);if(explanation)parts.push(explanation)}
function probeMeta(probe){if(!probe)return '';if(probe.state==='checking')return 'Checking device status…';const parts=[];appendProbeDetails(parts,probe);return parts.join(' · ')}
function deviceItemMeta(device,isActive){const parts=[];if(isActive){if(state.offline){parts.push(state.offline.message||'Device is offline')}else if(state.snapshotError){parts.push(state.snapshotError.message||'Runtime snapshot unavailable')}else if(state.switching){parts.push('Clearing previous device data…')}else if(state.snapshot){parts.push(versionSummary(snapshotVersions(state.snapshot)));if(Array.isArray(state.snapshot.containers))parts.push(containerCountLabel(state.snapshot.containers.length))}}else if(device.kind==='remote'){const probe=state.probes[device.id];if(probe){if(probe.state==='checking')return 'Checking device status…';appendProbeDetails(parts,probe)}}return parts.join(' · ')}
function switchBlocked(){return state.pendingMutations>0}
const FIXTURE_DISABLED_SELECTORS=['[data-action]','[data-im-delete]','[data-im-update]','[data-ct-row-action]','[data-ct-group-action]','[data-stack-action]','[data-stack-apply]','[data-stack-profiles]','[data-tpl-pull]','[data-tpl-create]','[data-tpl-create-all]','[data-tpl-param]','[data-tpl-secret]','[data-tpl-preview-submit]','[data-tpl-approve]','[data-tpl-deny]','[data-tpl-compose-deploy]','#ct-detail-start','#ct-detail-stop','#ct-detail-delete','#ct-access-toggle','#ct-shell-selector','#ct-shell-command','#ct-shell-run','#ct-files-import','#ct-files-import-input','#ct-files-refresh','#ct-file-edit','#ct-file-save','#ct-file-delete','#ct-file-export','#im-build-open','#im-detail-delete','#im-detail-update','#im-build-context','#im-build-browse','#im-build-dockerfile','#im-build-tag','#im-build-args','#im-build-target','#im-build-labels','#im-build-nocache','#im-build-pull','#im-build-cancel','#im-build-submit','#im-folder-up','#im-folder-select','#stack-import-name','#stack-import-yaml','#stack-import-button','#dialog-submit','#dialog-fields input','#dialog-fields textarea','#dialog-fields select','#exec-command','#exec-form button[type="submit"]','#startup-task-install','#remote-update-devices button','#remote-update-devices input'];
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
 const versionNode=$('#switcher-device-version');const versionText=!state.offline&&!state.snapshotError&&state.snapshot?versionSummary(snapshotVersions(state.snapshot)):'';if(versionNode){versionNode.textContent=versionText;versionNode.hidden=!versionText}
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
function probeOutcomeFromResult(deviceId,result,fallbackMessage=''){const probe={...(result||{}),deviceId,state:(result&&result.state)||'ready'};if(fallbackMessage&&probe.state==='console-gateway-unavailable'&&!probe.message)probe.message=fallbackMessage;return probe}
function probeOutcomeFromError(deviceId,error){return {deviceId,state:probeErrorState(error),message:managementErrorMessage(error,'Device could not be reached.')}}
function markGatewayUnavailable(stateName,message){if(stateName!=='console-gateway-unavailable')return;state.gatewayUnavailable=true;state.gatewayMessage=message||''}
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
   state.probes[device.id]=probeOutcomeFromResult(device.id,result);
  }catch(error){
  if(probeGeneration!==state.probeGeneration||!state.devices.some(item=>item.id===device.id))return;
   const probe=probeOutcomeFromError(device.id,error);
   markGatewayUnavailable(probe.state,(error&&error.message)||'');
   state.probes[device.id]=probe;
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
function renderOfflineState(){const banner=$('#offline-banner');if(!banner)return;const failure=state.offline||state.snapshotError;banner.hidden=!failure;banner.classList.toggle('snapshot-error',!!state.snapshotError&&!state.offline);if(!failure)return;const title=$('#offline-banner-title');const message=$('#offline-banner-message');if(title)title.textContent=state.offline?`${activeDeviceName()} is offline`:`${activeDeviceName()} runtime snapshot unavailable`;if(message)message.textContent=failure.message||(state.offline?'Wincontainer is not running or could not be reached.':'The runtime snapshot could not be loaded.')}
function handleConnectionFailure(error){if(!isOfflineError(error))return false;state.offline={message:(error&&error.message)||'Wincontainer is not running or could not be reached.',code:(error&&error.code)||'wincontainer-not-running'};state.snapshotError=null;state.snapshot=null;renderOfflineState();render();return true}
async function fetchJson(url,options={}){
 const opts={...(options||{})};
 const method=String(opts.method||'GET').toUpperCase();
 const readOnly=['GET','HEAD','OPTIONS'].includes(method);
 const path=requestPath(url);
 const management=opts.management===true||path.startsWith('/api/devices');
 const timeoutMs=Number(opts.timeoutMs||0);
 const timeoutCode=opts.timeoutCode||'request-timeout';
 const nonBlockingSwitch=opts.nonBlockingSwitch===true;
 const backgroundBuild=opts.backgroundBuild===true;
 const deviceId=opts.deviceId!=null?String(opts.deviceId):null;
 delete opts.management;delete opts.timeoutMs;delete opts.timeoutCode;delete opts.nonBlockingSwitch;delete opts.backgroundBuild;delete opts.deviceId;
 if(isFixtureMode()&&!readOnly){const err=apiRequestError(fixtureReadOnlyMessage(),403,'fixture-read-only',{fixture:true,source:'fixture'});toast(err.message,'error');throw err}
 const trackedMutation=!readOnly&&!management&&!nonBlockingSwitch&&!backgroundBuild;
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
async function refresh(){const button=$('#refresh-button');const generation=state.generation;const token=(state.refreshToken=(state.refreshToken||0)+1);if(button)button.classList.add('spin');try{const snapshot=normalizeSnapshot(await api('/api/snapshot'));if(generation!==state.generation)return;state.snapshot=snapshot;state.offline=null;state.snapshotError=null;renderOfflineState();render();addActivity('Runtime snapshot synchronized','sync')}catch(error){if(isCancelledError(error)||generation!==state.generation)return;if(isOfflineError(error)){if(!state.offline)state.offline={message:error.message||'Wincontainer is not running or could not be reached.',code:error.code||'wincontainer-not-running'};state.snapshotError=null;state.snapshot=null;renderOfflineState();render();addActivity('Runtime offline','error')}else{state.offline=null;state.snapshotError={message:error.message||'The runtime snapshot could not be loaded.',status:error.status||0,code:error.code||''};renderOfflineState();render();addActivity('Runtime snapshot unavailable','error')}}finally{if(button&&token===state.refreshToken)button.classList.remove('spin')}}
async function retryActiveDevice(){await refresh();if(state.offline||state.snapshotError)return;const active=document.querySelector('.view.active');const view=active?active.id.replace('view-',''):'';if(view==='containers'&&typeof refreshContainers==='function')refreshContainers(false);else if(view==='images'&&typeof loadImages==='function')loadImages(false);else if(view==='stacks'&&typeof loadStacks==='function')loadStacks();else if(view==='diagnostics')loadDiagnostics();else if(view==='templates'&&typeof showTemplates==='function')showTemplates()}
function currentViewName(){const active=document.querySelector('.view.active');return active?active.id.replace(/^view-/,''):'overview'}
function closeAllDialogs(){$$('dialog[open]').forEach(dialog=>{try{dialog.close()}catch(error){/* ignore */}})}
function clearTransientAppData(){
 state.snapshot=null;state.offline=null;state.snapshotError=null;state.activity=[];state.probes={};
 state.workspace={type:'container',id:'',mode:'inspect',value:null};
 state.templates={items:[],search:'',category:'All',selectedName:null,loading:false,composeOnlyIds:[],composeCatalog:{status:'idle',templateIds:[],templates:[],error:''},detail:null,detailFor:null,detailError:null,detailLoading:false,loadToken:0,detailToken:0};
 const diagnosticsStatus=$('#diagnostics-status');if(diagnosticsStatus)diagnosticsStatus.innerHTML='';
 const diagnosticsEndpoints=$('#diagnostics-endpoints');if(diagnosticsEndpoints)diagnosticsEndpoints.innerHTML='';
 resetStartupTaskState();
 resetRemoteUpdateState();
 const templateList=$('#template-grid');if(templateList)templateList.innerHTML='';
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
function resetForActiveDeviceChange(newDeviceId){
 state.switching=newDeviceId;
 state.probeGeneration=(state.probeGeneration||0)+1;
 state.generation+=1;
 state.abortControllers.forEach(controller=>{try{controller.abort()}catch(error){/* ignore */}});
 state.abortControllers.clear();
 runLifecycle('suspend');
 closeAllDialogs();
 runLifecycle('clear');
 clearTransientAppData();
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
 resetForActiveDeviceChange(target.id);
 renderSwitcher();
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
 state.snapshotError=null;
 state.probes={};
 renderOfflineState();
 renderSwitcher();
 await reloadActiveDeviceViews();
 state.switching=null;
 renderSwitcher();
 probeInactiveRemoteDevices();
}
function emptyStateText(fallback){if(state.offline)return `${activeDeviceName()} is offline. ${state.offline.message||'Wincontainer is not running or could not be reached.'}`;if(state.snapshotError)return `${activeDeviceName()} runtime snapshot unavailable. ${state.snapshotError.message||'The runtime snapshot could not be loaded.'}`;return fallback||'Nothing to display.'}
function render(){
 renderSwitcher();
 const s=state.snapshot;
 const health=$('#health-label');
 const dot=$('#health-dot');
 const runtime=$('#runtime-version');
 const adapter=$('#adapter-label');
 const lastSync=$('#last-sync');
 const deviceLabel=$('#active-device-label');
 if(deviceLabel)deviceLabel.textContent=activeDeviceName();
 if(!s){
  if(health)health.textContent=state.offline?'Offline':state.snapshotError?'Error':'Connecting';
  if(dot)dot.classList.remove('ok');
  if(runtime){runtime.textContent='--';runtime.title=''}
  if(adapter)adapter.textContent=state.offline?'Not connected':state.snapshotError?'Snapshot unavailable':'Connecting';
  if(lastSync)lastSync.textContent=state.offline?'Not connected':state.snapshotError?'Refresh failed':'Connecting';
  [['containers',0],['images',0],['networks',0],['volumes',0]].forEach(([key,value])=>{const metric=$(`#metric-${key}`);if(metric)metric.textContent=value;const nav=$(`#nav-${key}`);if(nav)nav.textContent=value});
  if($('#running-count'))$('#running-count').textContent='0 running';
  if($('#image-size'))$('#image-size').textContent='0 B';
  renderPulse();renderContainers();renderImages();renderNetworks();renderVolumes();renderActivity();applyFixtureModeUI();return
 }
 if(health)health.textContent=state.snapshotError?'Error':s.healthy?'Healthy':'Degraded';
 if(dot)dot.classList.toggle('ok',!!s.healthy&&!state.snapshotError);
 if(runtime){const runtimeVersions=snapshotVersions(s);runtime.textContent=versionSummary(runtimeVersions);runtime.title=versionSummary(runtimeVersions)}
 if(adapter)adapter.textContent=state.snapshotError?'Snapshot unavailable':isFixtureMode()?'Fixture Mode (read-only)':s.adapter==='rest'?'Direct REST':s.adapter?'Live MCP relay':'Connected';
 if(lastSync)lastSync.textContent=state.snapshotError?'Refresh failed':`Synced ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`;
 const counts=[['containers',s.containers.length],['images',s.images.length],['networks',s.networks.length],['volumes',s.volumes.length]];
 counts.forEach(([key,value])=>{$(`#metric-${key}`).textContent=value;$(`#nav-${key}`).textContent=value});
 const running=s.containers.filter(c=>c.State===2).length;
 $('#running-count').textContent=`${running} running`;
 $('#image-size').textContent=formatBytes(s.images.reduce((a,i)=>a+(i.Size||0),0));
 renderPulse();renderContainers();renderImages();renderNetworks();renderVolumes();renderActivity();applyFixtureModeUI()
}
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
  const test=probeOutcomeFromResult(deviceId,result,GATEWAY_UNAVAILABLE_MESSAGE);
  state.deviceTests[deviceId]=test;state.probes[deviceId]=test;
  markGatewayUnavailable(test.state,test.message||GATEWAY_UNAVAILABLE_MESSAGE);
 }catch(error){
  const test=probeOutcomeFromError(deviceId,error);
  state.deviceTests[deviceId]=test;state.probes[deviceId]=test;
  markGatewayUnavailable(test.state,test.message);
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
   state.menuOpen=false;
   resetForActiveDeviceChange(resolvedActive);
   await loadDevices();
   state.offline=null;state.snapshotError=null;state.probes={};state.deviceTests={};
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
function startupTaskErrorMessage(error,fallback){if(error&&error.code==='console-gateway-unavailable')return 'Console Gateway unavailable — the local Gateway must be running to read or change its startup task.';return (error&&error.message)||fallback||'The Gateway startup task request failed.'}
function isStartupTaskInstalled(status){return !!status&&(status.installed===true||String(status.state||'').toLowerCase()==='installed')}
function resetStartupTaskState(){state.startupTask={status:null,loading:false,busy:false,error:'',token:(state.startupTask.token||0)+1};const badge=$('#startup-task-state');if(badge){badge.textContent='Loading…';badge.className='startup-task-badge'}const name=$('#startup-task-name');if(name)name.textContent='Wincontainer Console Gateway';const message=$('#startup-task-message');if(message){message.textContent='Loading startup task status…';message.className='startup-task-message'}const button=$('#startup-task-install');if(button){button.textContent='Install Gateway startup task';button.disabled=true;button.setAttribute('aria-disabled','true')}}
function renderStartupTask(){const st=state.startupTask;const status=st.status;const stateText=status&&typeof status==='object'?String(status.state||'').toLowerCase():'';const installed=isStartupTaskInstalled(status);let label='Unknown',cls='unknown';if(st.loading&&!status){label='Loading…'}else if(installed){label='Installed';cls='installed'}else if(status&&(status.installed===false||stateText==='not-installed')){label='Not installed';cls='not-installed'}const badge=$('#startup-task-state');if(badge){badge.textContent=label;badge.className=`startup-task-badge ${cls}`}const name=$('#startup-task-name');if(name)name.textContent=(status&&status.taskName)||'Wincontainer Console Gateway';const message=$('#startup-task-message');if(message){let text=st.error;if(!text&&status&&status.message)text=status.message;if(!text)text=st.loading?'Loading startup task status…':'Startup task status is unavailable.';message.textContent=text;message.className=`startup-task-message${st.error?' error':''}`}const button=$('#startup-task-install');if(button){const disabled=isFixtureMode()||st.busy||st.loading;button.textContent=st.busy?(cls==='installed'?'Repairing Gateway startup task…':'Installing Gateway startup task…'):(cls==='installed'?'Repair Gateway startup task':'Install Gateway startup task');button.disabled=disabled;button.setAttribute('aria-disabled',String(disabled))}}
async function loadStartupTaskStatus(){const request=++state.startupTask.token;state.startupTask.loading=true;state.startupTask.error='';renderStartupTask();try{const data=await api('/api/gateway/startup-task',{management:true});if(request!==state.startupTask.token)return;state.startupTask.status=data&&typeof data==='object'?data:null;state.startupTask.error=''}catch(error){if(request!==state.startupTask.token)return;state.startupTask.status=null;state.startupTask.error=startupTaskErrorMessage(error,'Could not read the Gateway startup task status.')}finally{if(request===state.startupTask.token){state.startupTask.loading=false;renderStartupTask()}}}
async function installStartupTask(){if(guardFixtureMutation())return;const st=state.startupTask;if(st.busy||st.loading)return;const request=st.token;st.busy=true;st.error='';renderStartupTask();let succeeded=false;try{const data=await api('/api/gateway/startup-task',{method:'POST',management:true});if(request!==state.startupTask.token)return;state.startupTask.status=data&&typeof data==='object'?data:null;state.startupTask.error='';succeeded=true;toast('Gateway startup task registered for the next sign-in.')}catch(error){if(request!==state.startupTask.token)return;state.startupTask.error=startupTaskErrorMessage(error,'Could not install the Gateway startup task.')}finally{if(request===state.startupTask.token){state.startupTask.busy=false;renderStartupTask()}}if(request!==state.startupTask.token)return;if(succeeded)await loadStartupTaskStatus()}
async function loadDiagnosticsSummary(){try{const data=await api('/api/diagnostics');renderDiagnostics(data)}catch(error){toast(error.message,'error')}}
function isRemoteUpdateDevice(device){return !!device&&String(device.id)!=='local'&&(device.kind==='remote'||device.type==='remote')&&!isFixtureDevice(device)}
function deviceAgentVersion(device){const id=String(device.id);return usefulVersion(device.agentVersion)||usefulVersion(state.probes?.[id]?.agentVersion)||usefulVersion(state.deviceTests?.[id]?.agentVersion)||''}
function isRemoteUpdateActiveStatus(status){const value=String(status||'').toLowerCase();return value==='queued'||value==='downloading'||value==='sending'||value==='restarting'}
function remoteUpdateActiveDeviceIds(){const jobs=state.remoteUpdates.jobs;return (state.devices||[]).filter(isRemoteUpdateDevice).map(device=>String(device.id)).filter(id=>isRemoteUpdateActiveStatus(jobs[id]?.status))}
function remoteUpdateErrorMessage(error,fallback){if(error&&error.code==='console-gateway-unavailable')return GATEWAY_UNAVAILABLE_MESSAGE;const message=(error&&error.message)||fallback||'The remote Agent update request failed.';const code=error&&error.code?` (${error.code})`:'';return `${message}${code}`}
function remoteUpdateJobMessage(job){const status=String(job?.status||'').toLowerCase();const release=usefulVersion(job?.version)||usefulVersion(job?.releaseTag)||'';if(status==='queued')return `Update accepted — queued${release?` for ${release}`:''}.`;if(status==='downloading')return `Gateway is downloading the signed release${release?` ${release}`:''} from GitHub…`;if(status==='sending')return `Gateway is sending the verified update to the Agent${release?` (${release})`:''}…`;if(status==='restarting')return `Agent is replacing itself and restarting its scheduled task${release?` as ${release}`:''}…`;if(status==='completed')return `Remote Agent updated${release?` to ${release}`:''}. Pairing and state were preserved.`;if(status==='failed'){const code=job?.code||'';const errorText=job?.error||'';if(code==='update-not-supported')return `${errorText||'This Agent does not support remote updates.'} (${code}) Upgrade this older Agent once with the new release setup package; future updates can then be started here.`;if(code==='github-auth-failed')return `${errorText||'GitHub authentication failed on the Gateway PC.'} (${code}) Run gh auth login or set GITHUB_TOKEN or GH_TOKEN on the Gateway PC.`;if(code==='update-restart-timeout')return `${errorText||'The remote Agent did not report the new version before the restart timeout.'} (${code}) Check the device status before retrying.`;return `Remote Agent update failed${errorText?`: ${errorText}`:''}${code?` (${code})`:''}.`;}return ''}
function stopRemoteUpdatePolling(){const ru=state.remoteUpdates;if(ru.pollTimer!==null){clearTimeout(ru.pollTimer);ru.pollTimer=null}ru.pollGeneration+=1}
function resetRemoteUpdateState(){stopRemoteUpdatePolling();const ru=state.remoteUpdates;state.remoteUpdates={jobs:{},loading:false,submitting:{},errors:{},inputs:{},advanced:{},token:(ru.token||0)+1,pollGeneration:0,pollTimer:null,signature:''};renderRemoteUpdates()}
function createRemoteUpdateCard(device){const card=document.createElement('article');card.className='remote-update-card';card.dataset.updateCard=String(device.id);const head=document.createElement('div');head.className='remote-update-card-head';const title=document.createElement('strong');title.textContent=device.displayName||String(device.id);head.append(title);const host=deviceHostLabel(device);if(host){const hostEl=document.createElement('span');hostEl.className='remote-update-host';hostEl.textContent=host;head.append(hostEl)}const badge=document.createElement('span');badge.className='remote-update-badge';badge.textContent=deviceKindLabel(device);head.append(badge);card.append(head);const meta=document.createElement('div');meta.className='remote-update-meta';const row=document.createElement('div');row.className='remote-update-row';const label=document.createElement('span');label.textContent='Agent version';const version=document.createElement('code');version.dataset.updateVersion=String(device.id);version.textContent=deviceAgentVersion(device)||'Unknown';row.append(label,version);meta.append(row);card.append(meta);const actions=document.createElement('div');actions.className='remote-update-actions';const latest=document.createElement('button');latest.type='button';latest.className='primary-button';latest.dataset.updateLatest=String(device.id);latest.textContent='Update remote Agent';actions.append(latest);card.append(actions);const status=document.createElement('p');status.className='remote-update-status';status.dataset.updateStatus=String(device.id);status.setAttribute('role','status');card.append(status);const details=document.createElement('details');details.className='remote-update-advanced';details.dataset.updateAdvanced=String(device.id);if(state.remoteUpdates.advanced[String(device.id)])details.open=true;details.addEventListener('toggle',()=>{state.remoteUpdates.advanced[String(device.id)]=details.open});const summary=document.createElement('summary');summary.textContent='Advanced: choose a specific release tag';const tagRow=document.createElement('div');tagRow.className='remote-update-tag-row';const input=document.createElement('input');input.type='text';input.dataset.updateTagInput=String(device.id);input.placeholder='v1.2.3';input.autocomplete='off';input.spellcheck=false;input.value=state.remoteUpdates.inputs[String(device.id)]||'';input.setAttribute('aria-label',`Release tag for ${device.displayName||String(device.id)}`);const tagButton=document.createElement('button');tagButton.type='button';tagButton.className='secondary-button';tagButton.dataset.updateTag=String(device.id);tagButton.textContent='Update to tag';tagRow.append(input,tagButton);const hint=document.createElement('small');hint.className='remote-update-hint';hint.textContent='Enter a semantic version tag such as v1.2.3. The default Update remote Agent button uses the latest stable release.';details.append(summary,tagRow,hint);card.append(details);return card}
function createRemoteUpdateHelperCard(device,label,message){const card=document.createElement('article');card.className='remote-update-card';card.dataset.updateCard=String(device?.id||'helper');const head=document.createElement('div');head.className='remote-update-card-head';const title=document.createElement('strong');title.textContent=device?.displayName||label;head.append(title);const badge=document.createElement('span');badge.className='remote-update-badge';badge.textContent=label;head.append(badge);card.append(head);const helper=document.createElement('p');helper.className='remote-update-helper';helper.textContent=message;card.append(helper);return card}
function renderRemoteUpdates(){const container=$('#remote-update-devices');if(!container)return;const ru=state.remoteUpdates;const fixture=isFixtureMode();const devices=state.devices||[];const signature=fixture?'fixture':devices.map(device=>[device.id,device.kind,device.displayName,deviceHostLabel(device)||'',deviceAgentVersion(device)].join('|')).join(';');if(signature!==ru.signature||!container.children.length){ru.signature=signature;container.replaceChildren();if(fixture){const demo=devices.find(device=>isFixtureDevice(device))||{id:'fixture',displayName:'Fixture Mode'};container.append(createRemoteUpdateHelperCard(demo,'Fixture Mode','Fixture Mode does not run remote Agent updates. No Gateway or Agent is contacted.'));return}let remoteCount=0;devices.forEach(device=>{if(isRemoteUpdateDevice(device)){remoteCount+=1;container.append(createRemoteUpdateCard(device))}else if(String(device.id)==='local'||device.kind==='local'){container.append(createRemoteUpdateHelperCard(device,'Local Device','Local Device is updated separately with the Console installer and is not updated by this remote Agent action.'))}});if(!remoteCount){const note=document.createElement('p');note.className='remote-update-helper';note.textContent=state.gatewayUnavailable?'Remote Devices are unavailable because the Console Gateway is unavailable.':'No Remote Devices are paired yet.';container.append(note)}}if(fixture)return;container.querySelectorAll('[data-update-card]').forEach(card=>{const id=card.dataset.updateCard;const device=devices.find(item=>String(item.id)===id);if(!isRemoteUpdateDevice(device))return;const version=card.querySelector('[data-update-version]');if(version)version.textContent=deviceAgentVersion(device)||'Unknown';const job=ru.jobs[id];const status=String(job?.status||'').toLowerCase();const active=isRemoteUpdateActiveStatus(status);const submitting=!!ru.submitting[id];const error=ru.errors[id];const statusEl=card.querySelector('[data-update-status]');if(statusEl){let text='',cls='remote-update-status';if(error){text=error;cls+=' error'}else if(submitting){text='Starting update request…'}else if(active){text=remoteUpdateJobMessage(job)}else if(job){const message=remoteUpdateJobMessage(job);if(status==='failed'){text=message;cls+=' error'}else if(status==='completed'){text=message;cls+=' ok'}else{text=message||(ru.loading?'Checking update status…':'No remote update has been started for this Agent.')}}else{text=ru.loading?'Checking update status…':'No remote update has been started for this Agent.'}statusEl.textContent=text;statusEl.className=cls}const disabled=submitting||active;const latest=card.querySelector('[data-update-latest]');if(latest){latest.disabled=disabled;latest.setAttribute('aria-disabled',String(disabled));latest.textContent=submitting?'Starting update…':active?'Updating remote Agent…':'Update remote Agent'}const input=card.querySelector('[data-update-tag-input]');if(input){input.disabled=disabled;input.setAttribute('aria-disabled',String(disabled));const stored=ru.inputs[id]||'';if(document.activeElement!==input&&input.value!==stored)input.value=stored}const tagButton=card.querySelector('[data-update-tag]');if(tagButton){tagButton.disabled=disabled;tagButton.setAttribute('aria-disabled',String(disabled));tagButton.textContent=submitting||active?'Update in progress…':'Update to tag'}})}
function scheduleRemoteUpdatePolling(){const ru=state.remoteUpdates;if(ru.pollTimer!==null){clearTimeout(ru.pollTimer);ru.pollTimer=null}if(!remoteUpdateActiveDeviceIds().length||isFixtureMode()||document.hidden||currentViewName()!=='diagnostics')return;const generation=ru.pollGeneration;const configured=Number(window.WINCONTAINER_UPDATE_POLL_MS);const interval=configured>0?configured:1000;ru.pollTimer=setTimeout(async()=>{ru.pollTimer=null;if(generation!==ru.pollGeneration||document.hidden||currentViewName()!=='diagnostics')return;const activeIds=remoteUpdateActiveDeviceIds();const completedIds=[];await Promise.all(activeIds.map(async id=>{try{const data=await api(`/api/devices/${encodeURIComponent(id)}/update`,{management:true});if(generation!==ru.pollGeneration)return;if(data&&typeof data==='object'){const wasActive=isRemoteUpdateActiveStatus(ru.jobs[id]?.status);ru.jobs[id]=data;delete ru.errors[id];if(wasActive&&String(data.status||'').toLowerCase()==='completed')completedIds.push(id)}}catch(error){if(generation!==ru.pollGeneration)return;ru.errors[id]=remoteUpdateErrorMessage(error,'Could not refresh remote Agent update status.')}}));if(generation!==ru.pollGeneration||document.hidden||currentViewName()!=='diagnostics')return;await Promise.all(completedIds.map(id=>probeRemoteAgentVersion(id)));if(generation!==ru.pollGeneration||document.hidden||currentViewName()!=='diagnostics')return;renderRemoteUpdates();scheduleRemoteUpdatePolling()},interval)}
async function probeRemoteAgentVersion(deviceId){if(isFixtureMode())return null;try{const result=await fetchJson(`${API_BASE}/api/devices/${encodeURIComponent(deviceId)}/test`,{method:'POST',management:true,timeoutMs:3000,timeoutCode:'probe-timeout'});const probe=probeOutcomeFromResult(deviceId,result);state.probes[deviceId]=probe;return probe}catch(error){const probe=probeOutcomeFromError(deviceId,error);state.probes[deviceId]=probe;markGatewayUnavailable(probe.state,probe.message||'');return probe}}
async function loadRemoteUpdates(){const ru=state.remoteUpdates;const request=++ru.token;if(isFixtureMode()){ru.loading=false;renderRemoteUpdates();return}const remotes=state.devices.filter(isRemoteUpdateDevice);if(!remotes.length){ru.loading=false;renderRemoteUpdates();return}ru.loading=true;renderRemoteUpdates();await Promise.all(remotes.map(async device=>{const id=String(device.id);const probePromise=probeRemoteAgentVersion(id);try{const data=await api(`/api/devices/${encodeURIComponent(id)}/update`,{management:true});if(request!==ru.token)return;if(data&&typeof data==='object'){ru.jobs[id]=data;delete ru.errors[id]}}catch(error){if(request!==ru.token)return;ru.errors[id]=remoteUpdateErrorMessage(error,'Could not read remote Agent update status.')}finally{await probePromise}}));if(request!==ru.token)return;ru.loading=false;renderRemoteUpdates();scheduleRemoteUpdatePolling()}
async function startRemoteUpdate(deviceId,mode){if(guardFixtureMutation())return;const id=String(deviceId);const ru=state.remoteUpdates;const device=state.devices.find(item=>String(item.id)===id);if(!isRemoteUpdateDevice(device))return;if(ru.submitting[id]||isRemoteUpdateActiveStatus(ru.jobs[id]?.status))return;let releaseTag='latest';if(mode==='tag'){const card=Array.from(document.querySelectorAll('[data-update-card]')).find(item=>item.dataset.updateCard===id);const input=card?.querySelector('[data-update-tag-input]');const raw=input?input.value:(ru.inputs[id]||'');ru.inputs[id]=raw;releaseTag=String(raw||'').trim();if(!/^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(releaseTag)){ru.errors[id]='Enter a release tag such as v1.2.3, or use Update remote Agent for the latest release.';renderRemoteUpdates();return}}const request=++ru.token;ru.submitting[id]=true;delete ru.errors[id];renderRemoteUpdates();try{const data=await api(`/api/devices/${encodeURIComponent(id)}/update`,{method:'POST',management:true,body:JSON.stringify({releaseTag})});if(request!==ru.token)return;if(data&&typeof data==='object'){ru.jobs[id]=data;delete ru.errors[id]}}catch(error){if(request!==ru.token)return;ru.errors[id]=remoteUpdateErrorMessage(error,'The remote Agent update request failed.')}finally{if(request===ru.token){ru.submitting[id]=false;renderRemoteUpdates();scheduleRemoteUpdatePolling()}}}
async function loadDiagnostics(){await Promise.all([loadDiagnosticsSummary(),loadStartupTaskStatus(),loadRemoteUpdates()])}
function renderDiagnostics(data){if(!data||typeof data!=='object')return;const rest=data.rest||{};const gatewayVersion=usefulVersion(data.gatewayVersion)||'Unknown';const wincontainerVersion=usefulVersion(data.wincontainerVersion)||'Unknown';const wslcVersion=usefulVersion(data.wslcVersion)||usefulVersion(rest.version?.version)||usefulVersion(rest.health?.wslcVersion)||'Unknown';const cards=[['MCP adapter',data.adapter||'unknown',data.adapter==='mcp relay'],['MCP tools',`${data.toolCount||0} registered`,true],['REST health',`${rest.status?.health||0} response`,rest.status?.health===200],['REST info',`${rest.status?.info||0} response`,rest.status?.info===200],['REST version',`${rest.status?.version||0} response`,rest.status?.version===200]];$('#diagnostics-status').innerHTML=cards.map(([label,value,ok])=>`<article class="diagnostic-card"><span class="kicker">${label}</span><strong>${esc(value)}</strong><span class="diag-state ${ok?'ok':'warn'}">${ok?'CONNECTED':'CHECK'}</span></article>`).join('');const endpoints=[['MCP endpoint',data.mcpEndpoint||'not configured'],['REST base',data.restBaseUrl||'unknown'],['Gateway version',gatewayVersion],['Wincontainer version',wincontainerVersion],['WSLC version',wslcVersion],['Runtime status',rest.health?.wslcAvailable?'WSLC available':'unknown']];$('#diagnostics-endpoints').innerHTML=endpoints.map(([label,value])=>`<div class="endpoint-row"><span>${label}</span><code>${esc(value)}</code></div>`).join('')}
function showView(view){if(view!=='diagnostics')stopRemoteUpdatePolling();$$('.nav-item').forEach(n=>n.classList.toggle('active',n.dataset.view===view));$$('.view').forEach(v=>v.classList.toggle('active',v.id===`view-${view}`));const titles={'how-it-works':'How it works','diagnostics':'Diagnostics'};$('#page-title').textContent=titles[view]||view[0].toUpperCase()+view.slice(1);if(view==='toolbox')renderTools();if(view==='diagnostics')loadDiagnostics();if(view==='templates')showTemplates();if(typeof window.onConsoleViewChange==='function')window.onConsoleViewChange(view);window.dispatchEvent(new CustomEvent('console:view',{detail:{view}}));applyFixtureModeUI()}
function resourceItems(meta){let items=state.snapshot?.[meta.collection]||[];if(meta.filter==='running')items=items.filter(item=>item.State===2);if(meta.filter==='stopped')items=items.filter(item=>item.State!==2);return items}
function resourceLabel(item,collection){if(collection==='containers')return `${item.Name||item.ID} · ${item.Image||'unknown image'} · ${item.State===2?'running':'stopped'}`;if(collection==='images')return `${item.Repository||'<untagged>'}${item.Tag?`:${item.Tag}`:''}`;return item.Name||item.ID}
function resourceValue(item,meta){if(meta.value==='reference')return `${item.Repository||''}${item.Tag?`:${item.Tag}`:''}`;return item[meta.value]||item.ID||item.Name}
function fieldValue(name,prefill){if(prefill&&typeof prefill==='object')return prefill[name]??'';return(name==='id'&&prefill)||''}
function renderSelect(name,label,meta,prefill){const items=resourceItems(meta);const options=items.map(item=>{const value=resourceValue(item,meta);return `<option value="${esc(value)}" ${String(value)===String(fieldValue(name,prefill))?'selected':''}>${esc(resourceLabel(item,meta.collection))}</option>`}).join('');const empty=meta.optional?'(none)':`No ${meta.filter||''} ${meta.collection} available`;return `<div class="field"><label for="field-${name}">${label}</label><select id="field-${name}" data-key="${name}" ${items.length?'':'disabled'}>${meta.optional?'<option value="">(none)</option>':''}${options||(!meta.optional?`<option value="">${empty}</option>`:'')}</select></div>`}
function renderInput(name,label,type,placeholder,meta,prefill){const value=fieldValue(name,prefill);let list='',datalist='';if(meta&&meta.datalist){list=`list="dl-${meta.datalist}"`;datalist=`<datalist id="dl-${meta.datalist}">${(state.snapshot?.[meta.datalist]||[]).map(i=>{const repo=i.Repository||'';const tag=i.Tag&&i.Tag!=='<none>'?i.Tag:'';const ref=tag?`${repo}:${tag}`:repo;return ref?`<option value="${esc(ref)}"></option>`:''}).join('')}</datalist>`}const body=type==='textarea'?`<textarea id="field-${name}" data-key="${name}" placeholder="${placeholder}">${esc(value)}</textarea>`:type==='checkbox'?`<input id="field-${name}" data-key="${name}" type="checkbox">`:`<input id="field-${name}" data-key="${name}" type="${type}" placeholder="${placeholder}" ${list} value="${esc(value)}">`;return`<div class="field"><label for="field-${name}">${label}</label>${body}${datalist}</div>`}
function openAction(tool,prefill=''){if(guardFixtureMutation())return;const dialog=$('#action-dialog');$('#dialog-title').textContent=tool.replace('wincontainer_','').replaceAll('_',' ');$('#dialog-description').textContent=toolDescriptions[tool]||'Execute this Wincontainer MCP operation.';const definitions=fields[tool]||[['arguments','JSON arguments','textarea','{}']];$('#dialog-fields').innerHTML=definitions.map(([name,label,type,placeholder,meta])=>type==='select'?renderSelect(name,label,meta,prefill):renderInput(name,label,type,placeholder,meta,prefill)).join('');dialog.dataset.tool=tool;setDeviceTarget('dialog-active-device');dialog.showModal()}
async function executeAction(){if(guardFixtureMutation())return;const dialog=$('#action-dialog');const tool=dialog.dataset.tool;const args={};$$('#dialog-fields [data-key]').forEach(input=>{if(input.type==='checkbox')args[input.dataset.key]=input.checked;else if(input.value)args[input.dataset.key]=input.type==='number'?Number(input.value):input.value});try{await api('/api/action',{method:'POST',body:JSON.stringify({tool,arguments:args})});dialog.close();toast(`${tool.replace('wincontainer_','')} completed`);addActivity(`${tool} completed`);await refresh()}catch(error){toast(error.message,'error');addActivity(`${tool} failed`,'error')}}
function esc(value){return String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function templateKey(t){return String((t&&(t.id||t.name))||'')}
function templateArray(value){return Array.isArray(value)?value:[]}
function showTemplates(){const st=state.templates;if(!st.items.length&&!st.loading)loadTemplates();else{renderTemplates();if(st.selectedName&&!st.detail&&!st.detailFor&&!st.detailLoading&&!st.detailError)loadTemplateDetail(st.selectedName)}}
async function loadTemplates(refresh=false){
 const st=state.templates;
 if(st.loading)return;
 st.loading=true;
 st.composeOnlyIds=[];
 st.composeCatalog={status:'loading',templateIds:[],templates:[],error:''};
 const token=(st.loadToken=(st.loadToken||0)+1);
 if(!st.items.length){
  $('#template-count').textContent='Loading templates…';
  $('#template-grid').innerHTML='<div class="tpl-error"><p>Loading template catalog…</p></div>';
  $('#template-grid').hidden=false;
  const tplBackLoad=$('#template-show-all');
  if(tplBackLoad)tplBackLoad.hidden=true;
 }else{
  renderTemplates();
 }
 try{
  const data=await api('/api/templates'+(refresh?'?refresh=1':''));
  if(st.loadToken!==token)return;
  st.items=templateArray(data&&data.templates);
  st.source=data&&data.source;
  st.fetchedAt=data&&data.fetchedAt;
  if(st.selectedName&&!st.items.some(t=>templateKey(t)===st.selectedName)){
   st.selectedName=null;
   st.detail=null;
   st.detailFor=null;
   st.detailError=null;
  }
  renderTemplates();
  if(st.selectedName&&st.detailFor!==st.selectedName&&!st.detailLoading)loadTemplateDetail(st.selectedName);
  await loadTemplateComposeCatalog(st,token);
 }catch(error){
  if(st.loadToken!==token)return;
  st.selectedName=null;
  st.detail=null;
  st.detailFor=null;
  st.detailError=null;
  st.composeCatalog={status:'unverified',templateIds:[],templates:[],error:(error&&error.message)||'Unable to load templates.'};
  $('#template-count').textContent='Templates unavailable';
  $('#template-grid').innerHTML=`<div class="tpl-error"><p>${esc(error.message)}</p><button class="secondary-button" data-tpl-retry>Retry</button></div>`;
  $('#template-detail').hidden=true;
  $('#template-detail').innerHTML='';
  $('#template-grid').hidden=false;
  const tplBackErr=$('#template-show-all');
  if(tplBackErr)tplBackErr.hidden=true;
 }finally{
  if(st.loadToken===token)st.loading=false;
 }
}
async function loadTemplateComposeCatalog(st,token){
 st.composeCatalog={status:'loading',templateIds:[],templates:[],error:''};
 renderTemplates();
 try{
  const data=await api('/api/templates/compose/catalog');
  if(!data||!data.catalog||data.catalog.verified!==true||!Array.isArray(data.templateIds)||data.templateIds.some(id=>typeof id!=='string')){
   throw new Error('The pinned template catalog did not return verified Compose availability.');
  }
  const composeTemplates=Array.isArray(data.composeTemplates)?data.composeTemplates:[];
  if((data.templateIds.length>0&&!Array.isArray(data.composeTemplates))||composeTemplates.some(template=>!template||typeof template!=='object'||typeof template.id!=='string'||typeof template.name!=='string'||typeof template.description!=='string'||typeof template.category!=='string'||typeof template.image!=='string'||typeof template.website!=='string'||!data.templateIds.includes(template.id))||composeTemplates.length!==data.templateIds.length||data.templateIds.some(id=>!composeTemplates.some(template=>template&&template.id===id))){
   throw new Error('The verified Compose catalog did not return complete template metadata.');
  }
  if(st.loadToken!==token||state.templates!==st)return;
  const existingKeys=new Set(st.items.map(templateKey));
  const composeOnly=composeTemplates.filter(template=>!existingKeys.has(template.id));
  st.composeOnlyIds=composeOnly.map(template=>template.id);
  st.items.push(...composeOnly.map(template=>({
   ...template,
   installability:{status:'not_installable',reason:'No MCP install definition is published; use the verified Compose template.'}
  })));
  st.composeCatalog={status:'verified',templateIds:data.templateIds,templates:composeTemplates,error:''};
 }catch(error){
  if(st.loadToken!==token||state.templates!==st)return;
  st.composeOnlyIds=[];
  st.composeCatalog={status:'unverified',templateIds:[],templates:[],error:(error&&error.message)||'Unable to verify the pinned template catalog.'};
 }
 if(st.loadToken===token&&state.templates===st)renderTemplates();
}
function verificationBadge(verification){const status=verification&&typeof verification==='object'?verification.status:(typeof verification==='string'?verification:'');if(!status)return'';const cls=status==='verified'?'verified':status==='partially_verified'?'partial':'';const label=status==='verified'?'✓ Verified':status==='partially_verified'?'◐ Partial':'? Unknown';return `<span class="tpl-badge ${cls}">${label}</span>`}
function installabilityStatus(installability){return installability&&typeof installability==='object'&&installability.status?String(installability.status):'unknown'}
function installabilityBadge(installability){const status=installabilityStatus(installability);const cls=status==='installable'?'installable':status==='not_installable'?'unavailable':'';const label=status==='installable'?'Installable':status==='not_installable'?'Not installable':'Installability unknown';return `<span class="tpl-badge ${cls}">${label}</span>`}
function templateDeploymentBadge(template,st){
 const status=installabilityStatus(template&&template.installability);
 const catalog=st&&st.composeCatalog?st.composeCatalog:{status:'idle',templateIds:[]};
 if(status==='installable')return '<span class="tpl-badge installable">Guided setup</span>';
 if(catalog.status==='loading'||catalog.status==='idle')return '<span class="tpl-badge pending">Checking catalog…</span>';
 if(catalog.status==='verified'){
  const hasCompose=Array.isArray(catalog.templateIds)&&catalog.templateIds.includes(templateKey(template));
  if(hasCompose)return `<span class="tpl-badge compose">${status==='not_installable'?'Compose-only':'Compose available'}</span>`;
  if(status==='not_installable')return '<span class="tpl-badge unavailable">No deployment method</span>';
  return '<span class="tpl-badge unverified">Installability unknown</span>';
 }
 return '<span class="tpl-badge unverified">Catalog unverified</span>';
}
function renderTemplates(){
 const st=state.templates;
 const cats=[...new Set(st.items.map(t=>t&&t.category).filter(Boolean))].sort();
 const sel=$('#template-category');
 if(sel){
  sel.innerHTML='<option value="All">All categories</option>'+cats.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if(st.category!=='All'&&cats.includes(st.category))sel.value=st.category;
  else{sel.value='All';st.category='All'}
 }
 const query=(st.search||'').toLowerCase();
 const filtered=st.items.filter(t=>{
  if(st.category!=='All'&&t.category!==st.category)return false;
  const inst=t.installability&&typeof t.installability==='object'?t.installability:{};
  const haystack=`${t.id||''} ${t.name||''} ${t.description||''} ${t.category||''} ${t.image||''} ${inst.status||''} ${inst.reason||''}`.toLowerCase();
  return haystack.includes(query);
 });
 const selectedTpl=st.selectedName?st.items.find(t=>templateKey(t)===st.selectedName):null;
 const backBtn=$('#template-show-all');
 if(backBtn)backBtn.hidden=!selectedTpl;
 const gridEl=$('#template-grid');
 if(selectedTpl){
  gridEl.hidden=true;
  gridEl.innerHTML='';
  $('#template-count').textContent=`Selected: ${selectedTpl.name||selectedTpl.id||st.selectedName}`;
 }else{
  gridEl.hidden=false;
  $('#template-count').textContent=`${filtered.length} of ${st.items.length} templates`;
  gridEl.innerHTML=filtered.map(t=>{
   const key=templateKey(t);
   const services=templateArray(t.services);
   let footer='';
   if(services.length){
    const firstImage=(services[0]&&services[0].image)||t.image||'';
    footer=`${services.length} service(s)${firstImage?` · ${esc(firstImage)}`:''}`;
   }else if(t.image){
    footer=esc(t.image);
   }else{
    footer=installabilityStatus(t.installability)==='installable'?'Guided preview available on selection':'Select for deployment details';
   }
   return `<article class="template-card${key===st.selectedName?' active':''}" data-tpl-select="${esc(key)}"><div class="template-meta"><span class="tpl-badge">${esc(t.category||'Other')}</span>${verificationBadge(t.verification||(t.metadata&&t.metadata.verification))}${templateDeploymentBadge(t,st)}</div><h3>${esc(t.name||t.id||'Unnamed template')}</h3><p>${esc(t.description||'')}</p><span class="tpl-services">${footer}</span></article>`;
  }).join('')||'<div class="tpl-error"><p>No templates match your filters.</p></div>';
 }
 renderTemplateDetail();
 applyFixtureModeUI();
}
function selectTemplate(key){const st=state.templates;if(!key)return;st.selectedName=key;st.detail=null;st.detailFor=null;st.detailError=null;st.detailLoading=false;renderTemplates();loadTemplateDetail(key);window.scrollTo(0,0)}
async function loadTemplateDetail(key){
 const st=state.templates;
 const token=(st.detailToken=(st.detailToken||0)+1);
 st.detailLoading=true;
 st.detailError=null;
 st.detail=null;
 st.detailFor=key;
 renderTemplateDetail();
 if(st.composeOnlyIds.includes(key)){
  const template=st.composeCatalog.templates.find(item=>item.id===key);
  if(!template){
   st.detailError='Verified Compose template metadata is unavailable. Refresh the Templates catalog to try again.';
   st.detailLoading=false;
   renderTemplateDetail();
   return;
  }
  if(st.detailToken!==token||st.selectedName!==key)return;
  st.detail={
   id:template.id,
   name:template.name,
   description:template.description,
   category:template.category,
   image:template.image,
   website:template.website,
   installability:{status:'not_installable',reason:'No MCP install definition is published; use the verified Compose template.'},
   services:[]
  };
  st.detailFor=key;
  st.detailLoading=false;
  renderTemplateDetail();
  return;
 }
 try{
  const data=await api(`/api/templates/detail?id=${encodeURIComponent(key)}`);
  if(st.detailToken!==token||st.selectedName!==key)return;
  st.detail=data;
  st.detailFor=key;
 }catch(error){
  if(st.detailToken!==token||st.selectedName!==key)return;
  st.detailError=(error&&error.message)||'Unable to load template details';
  st.detail=null;
  st.detailFor=key;
 }finally{
  if(st.detailToken===token&&st.selectedName===key){
   st.detailLoading=false;
   renderTemplateDetail();
  }
 }
}
function templateDetailHead(t,d){const key=templateKey(t);const name=(d&&d.name)||t.name||key;const category=(d&&d.category)||t.category||'Template';const website=(d&&d.website)||t.website||'';const image=(d&&d.image)||t.image||'';const websiteLink=website?`<a class="tpl-badge" href="${esc(website)}" target="_blank" rel="noopener">↗ ${esc(String(website).replace(/^https?:\/\//,''))}</a>`:'';return `<div class="template-detail-head"><div><span class="kicker">${esc(category)}</span><h3>${esc(name)}</h3><div class="template-meta">${verificationBadge((d&&d.verification)||t.verification||(t.metadata&&t.metadata.verification))}${installabilityBadge((d&&d.installability)||t.installability)}${websiteLink}${image?`<span class="tpl-services">${esc(image)}</span>`:''}</div></div><button class="close-button" data-tpl-close aria-label="Close details">×</button></div>`}
function renderTemplateInstall(install){if(!install||typeof install!=='object')return'';const svc=install.service&&typeof install.service==='object'?install.service:{};const ports=templateArray(svc.ports);const volumes=templateArray(svc.volumes);const params=templateArray(install.parameters);const secrets=templateArray(install.requiredSecrets);const readiness=install.readiness&&typeof install.readiness==='object'?install.readiness:{};let html='<div class="meta-section install-details"><h4>Install definition</h4>';if(install.image)html+=`<p><strong>Pinned image</strong> <code>${esc(install.image)}</code></p>`;if(svc.name||svc.containerName)html+=`<p><strong>Service</strong> <code>${esc(svc.name||'service')}</code>${svc.containerName?` · container <code>${esc(svc.containerName)}</code>`:''}</p>`;if(ports.length){html+='<p><strong>Ports</strong></p><ul>'+ports.map(p=>{if(p&&typeof p==='object'){return `<li><code>${p.host!=null?`${esc(p.host)}:`:''}${esc(p.container??'')}/${esc(p.protocol||'tcp')}</code></li>`}return `<li><code>${esc(p)}</code></li>`}).join('')+'</ul>'}if(volumes.length){html+='<p><strong>Volumes</strong></p><ul>'+volumes.map(v=>`<li><code>${esc((v&&v.name)||'')} → ${esc((v&&(v.containerPath||v.target))||'')}</code></li>`).join('')+'</ul>'}if(params.length){html+='<p><strong>Install parameters</strong></p><ul>'+params.map(p=>{if(!p||typeof p!=='object')return `<li><code>${esc(p)}</code></li>`;const def=p.default;const hasDefault=def!==undefined&&def!==null&&def!=='';const metaBits=[p.type,p.target].filter(Boolean).map(esc).join(' · ');return `<li><code>${esc(p.name||'')}</code>${p.required?' <span class="meta-warn">required</span>':''}${p.label?` — ${esc(p.label)}`:''}${hasDefault?` · default <code>${esc(typeof def==='object'?JSON.stringify(def):String(def))}</code>`:''}${metaBits?` <span class="template-notes">(${metaBits})</span>`:''}${p.description?`<div class="template-notes">${esc(p.description)}</div>`:''}</li>`}).join('')+'</ul>'}if(secrets.length){html+='<p><strong>Required secrets</strong> <span class="template-notes">(names only)</span></p><ul>'+secrets.map(s=>`<li><code>${esc(s)}</code></li>`).join('')+'</ul>'}if(readiness.kind){const bits=[];if(readiness.port!=null)bits.push(`port ${esc(readiness.port)}`);if(readiness.path)bits.push(`path ${esc(readiness.path)}`);if(readiness.expectedStatus!=null)bits.push(`expected ${esc(readiness.expectedStatus)}`);html+=`<p><strong>Readiness</strong> <code>${esc(readiness.kind)}</code>${bits.length?` · ${bits.join(' · ')}`:''}</p>`}html+='</div>';return html}
function renderTemplateDetail(){const st=state.templates;const t=st.items.find(x=>templateKey(x)===st.selectedName);const el=$('#template-detail');if(!t){el.hidden=true;el.innerHTML='';return}el.hidden=false;if(st.detailFor===st.selectedName&&st.detailLoading&&!st.detail){el.innerHTML=templateDetailHead(t,null)+`<div class="tpl-loading" id="template-detail-status"><p class="template-notes">Loading template details…</p></div>`;applyFixtureModeUI();return}if(st.detailFor===st.selectedName&&st.detailError){el.innerHTML=templateDetailHead(t,null)+`<div class="tpl-error" role="alert"><p>${esc(st.detailError)}</p><button class="secondary-button" data-tpl-detail-retry="${esc(templateKey(t))}">Retry details</button></div><div id="template-detail-status" class="tpl-status-line"></div>`;applyFixtureModeUI();return}const d=st.detail&&st.detailFor===st.selectedName?st.detail:t;const meta=d.metadata&&typeof d.metadata==='object'?d.metadata:null;const services=templateArray(d.services);const inst=d.installability&&typeof d.installability==='object'?d.installability:{status:'unknown'};const instStatus=installabilityStatus(inst);const install=d.install&&typeof d.install==='object'?d.install:null;let html=templateDetailHead(t,d)+`<p class="template-notes">${esc(d.description||t.description||'')}</p><div class="dialog-device-target" role="note">${esc(activeDeviceTarget())}</div>`;if(instStatus==='not_installable'){html+=`<div class="meta-section"><h4>Installability</h4><p>${installabilityBadge(inst)}</p><p class="template-notes">${esc(inst.reason||'This template does not publish an installable definition.')}</p></div>`}else if(instStatus==='installable'){html+=renderTemplateInstall(install)||`<div class="meta-section"><h4>Install definition</h4><p class="template-notes">This template is marked installable, but no install definition was returned.</p></div>`;}else if(inst.reason){html+=`<div class="meta-section"><h4>Installability</h4><p>${installabilityBadge(inst)}</p><p class="template-notes">${esc(inst.reason)}</p></div>`}if(install&&instStatus!=='installable')html+=renderTemplateInstall(install);if(services.length){const svcRows=services.map((s,i)=>{if(!s||typeof s!=='object')return'';const image=s.image||'';const containerName=s.containerName||s.name||'';const canCreate=!!image&&!!containerName;const canPull=!!image&&!imageIsLocal(image);const ports=templateArray(s.ports);const volumes=templateArray(s.volumes);const env=templateArray(s.env);return `<div class="service-row"><div class="svc-detail"><strong>${esc(containerName||image||'Service')}</strong> <code>${esc(image)}</code><div class="svc-meta">${ports.length} port(s) · ${volumes.length} volume(s) · ${env.length} env var(s)</div></div><div class="svc-actions">${canPull?`<button class="mini-button" data-tpl-pull="${i}">Pull image</button>`:''}${canCreate?`<button class="mini-button" data-tpl-create="${i}">Create container</button>`:''}</div></div>`}).join('');html+=svcRows||'<p class="template-notes">No runnable services found in this template.</p>';const canCreateAll=services.length>1&&services.every(s=>s&&s.image&&(s.containerName||s.name));if(canCreateAll)html+=`<div class="dialog-actions" style="margin-top:14px"><button class="primary-button" data-tpl-create-all>Create all (${services.length} services)</button></div>`}else if(instStatus!=='not_installable'&&!(install&&instStatus==='installable')){html+='<p class="template-notes">No runnable service definition is published in this template.</p>'}const access=(d.access&&typeof d.access==='object')?d.access:((meta&&meta.access)||{});const accessUrls=templateArray(access.urls);const accessPorts=templateArray(access.ports);const setupNotes=templateArray(d.setupNotes).length?templateArray(d.setupNotes):templateArray(meta&&meta.setup_notes);const documentation=templateArray(d.documentationUrls).length?templateArray(d.documentationUrls):templateArray(meta&&meta.documentation_urls);if(accessUrls.length||accessPorts.length){html+='<div class="meta-section"><h4>Access</h4>';accessUrls.forEach(u=>{html+=`<p><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></p>`});accessPorts.forEach(p=>{if(p&&typeof p==='object')html+=`<p><code>${esc(p.service||'')}: ${p.host!=null?esc(p.host):''}:${p.container!=null?esc(p.container):''}/${esc(p.protocol||'tcp')}</code></p>`;else html+=`<p><code>${esc(p)}</code></p>`});html+='</div>'}if(meta)html+=renderMetadata({...meta,access:null,setup_notes:null,documentation_urls:null});if(setupNotes.length){html+='<div class="meta-section"><h4>Setup notes</h4><ol>';setupNotes.forEach(n=>{html+=`<li>${esc(n)}</li>`});html+='</ol></div>'}if(documentation.length){html+='<div class="meta-section"><h4>Documentation</h4><ul>';documentation.forEach(u=>{html+=`<li><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></li>`});html+='</ul></div>'}html+='<div id="template-detail-status" class="tpl-status-line"></div>';el.innerHTML=html;applyFixtureModeUI()}
function renderMetadata(meta){if(!meta)return'';let html='';if((meta.access&&((meta.access.urls||[]).length||(meta.access.ports||[]).length))){html+=`<div class="meta-section"><h4>Access</h4>`;(meta.access.urls||[]).forEach(u=>{html+=`<p><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></p>`});(meta.access.ports||[]).forEach(p=>{html+=`<p><code>${esc(p.service||'')}: ${p.host??''}:${p.container??''}/${esc(p.protocol||'tcp')}</code></p>`});html+=`</div>`}if((meta.credentials||[]).length){html+=`<div class="meta-section"><h4>Credentials</h4><ul>`;meta.credentials.forEach(c=>{html+=`<li><code>${esc(c.service)}.${esc(c.name)}</code> ${c.insecure_demo_default?'<span class="meta-warn">⚠ demo default</span>':''} <span class="template-notes">(${esc(c.provenance||'')})</span></li>`});html+=`</ul></div>`}if((meta.volumes||[]).length){html+=`<div class="meta-section"><h4>Volumes</h4><ul>`;meta.volumes.forEach(v=>{html+=`<li><code>${esc(v.source)} → ${esc(v.target)}</code>${v.read_only?' <span class="meta-warn">(read-only)</span>':''}${(v.source.startsWith('/')||v.source.startsWith('.'))?' <span class="meta-warn">⚠ host path</span>':''}</li>`});html+=`</ul></div>`}if((meta.setup_notes||[]).length){html+=`<div class="meta-section"><h4>Setup notes</h4><ol>`;meta.setup_notes.forEach(n=>{html+=`<li>${esc(n)}</li>`});html+=`</ol></div>`}if((meta.documentation_urls||[]).length){html+=`<div class="meta-section"><h4>Documentation</h4><ul>`;meta.documentation_urls.forEach(u=>{html+=`<li><a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a></li>`});html+=`</ul></div>`}return html}
function imageIsLocal(image){const refs=(state.snapshot&&state.snapshot.images||[]).map(i=>{const repo=i.Repository||'';const tag=i.Tag&&i.Tag!=='<none>'?i.Tag:'';return tag?`${repo}:${tag}`:repo}).filter(Boolean);const wanted=(image||'').split('/').pop();return refs.includes(image)||refs.some(r=>r.split('/').pop()===wanted)}
function runTool(tool,args){if(guardFixtureMutation())return Promise.reject(new Error(fixtureReadOnlyMessage()));return api('/api/action',{method:'POST',body:JSON.stringify({tool,arguments:args})}).then(r=>{addActivity(`${tool} completed`);return r}).catch(error=>{addActivity(`${tool} failed`,'error');throw error})}
function runArgs(svc){const containerName=svc.containerName||svc.name||'';const args={image:svc.image,name:containerName};const ports=(Array.isArray(svc.ports)?svc.ports:[]).join(', ');const volumes=(Array.isArray(svc.volumes)?svc.volumes:[]).join(', ');const env=(Array.isArray(svc.env)?svc.env:[]).join(', ');if(ports)args.ports=ports;if(volumes)args.volumes=volumes;if(env)args.env=env;return args}
async function createFromTemplate(template,index,useDialog){if(guardFixtureMutation())return;const svc=template&&Array.isArray(template.services)?template.services[index]:null;if(!svc||!svc.image||!(svc.containerName||svc.name))return;const containerName=svc.containerName||svc.name;const status=()=>$('#template-detail-status');try{if(!imageIsLocal(svc.image)){status().textContent=`Pulling ${svc.image}…`;await runTool('wincontainer_pull_image',{image:svc.image});toast(`Pulled ${svc.image}`)}if(useDialog){status().textContent='';openAction('wincontainer_run_container',runArgs(svc))}else{status().textContent=`Creating ${containerName}…`;await runTool('wincontainer_run_container',runArgs(svc));toast(`Container ${containerName} created`);await refresh()}status().textContent=''}catch(error){toast(error.message,'error');status().textContent=error.message}}
async function createAll(template){if(guardFixtureMutation())return;if(!template||!Array.isArray(template.services)||template.services.length<2)return;for(let i=0;i<template.services.length;i++){await createFromTemplate(template,i,false)}renderTemplateDetail();addActivity(`Created all services for ${template.name}`)}
document.addEventListener('click',event=>{const nav=event.target.closest('[data-view]');if(nav)showView(nav.dataset.view);const target=event.target.closest('[data-view-target]');if(target)showView(target.dataset.viewTarget);const action=event.target.closest('[data-action]');if(action)openAction(action.dataset.action,action.dataset.prefill||'');const inspect=event.target.closest('[data-inspect]');if(inspect)openWorkspace(inspect.dataset.inspect,inspect.dataset.id,'inspect');const logs=event.target.closest('[data-logs]');if(logs)openWorkspace('container',logs.dataset.logs,'logs');const exec=event.target.closest('[data-exec]');if(exec)openWorkspace('container',exec.dataset.exec,'exec');const tab=event.target.closest('[data-workspace-tab]');if(tab)switchWorkspace(tab.dataset.workspaceTab);const workspaceAction=event.target.closest('[data-workspace-action]');if(workspaceAction)workspaceAction.dataset.workspaceAction==='refresh-inspect'?loadInspect():loadLogs();const selectedTemplate=()=>{const st=state.templates;if(st.detail&&st.detailFor===st.selectedName&&templateArray(st.detail.services).length)return st.detail;return st.items.find(x=>templateKey(x)===st.selectedName)};const tplSelect=event.target.closest('[data-tpl-select]');if(tplSelect)selectTemplate(tplSelect.dataset.tplSelect);const tplCreate=event.target.closest('[data-tpl-create]');if(tplCreate)createFromTemplate(selectedTemplate(),Number(tplCreate.dataset.tplCreate),true);const tplCreateAll=event.target.closest('[data-tpl-create-all]');if(tplCreateAll)createAll(selectedTemplate());const tplPull=event.target.closest('[data-tpl-pull]');if(tplPull){const t=selectedTemplate();const svc=t&&templateArray(t.services)[Number(tplPull.dataset.tplPull)];if(svc&&svc.image)runTool('wincontainer_pull_image',{image:svc.image}).then(()=>{toast(`Pulled ${svc.image}`);renderTemplateDetail()}).catch(error=>toast(error.message,'error'))}const tplClose=event.target.closest('[data-tpl-close]');if(tplClose){state.templates.selectedName=null;state.templates.detail=null;state.templates.detailFor=null;state.templates.detailError=null;renderTemplates()}const tplRetry=event.target.closest('[data-tpl-retry]');if(tplRetry)loadTemplates(true);const tplDetailRetry=event.target.closest('[data-tpl-detail-retry]');if(tplDetailRetry)loadTemplateDetail(tplDetailRetry.dataset.tplDetailRetry)});
function openWorkspace(type,id,mode){const item=(state.snapshot?.[`${type}s`]||[]).find(resource=>(resource.ID||resource.Name)===id);state.workspace={type,id,mode,value:null};$('#workspace-icon').textContent=type==='container'?'▣':type==='image'?'◒':'◫';$('#workspace-kicker').textContent=`${type.toUpperCase()} WORKSPACE`;$('#workspace-title').textContent=item?.Name||item?.Repository||id.slice(0,16);$('#workspace-subtitle').textContent=`${item?.Image||item?.Tag||type}  ·  ${id}`;$('#workspace-status').textContent='';setDeviceTarget('workspace-active-device');$('#inspect-output').textContent='';$('#logs-output').textContent='';$('#exec-output').textContent='';$('#exec-command').value='echo hello';$$('.workspace-tab').forEach(tab=>{tab.hidden=type!=='container'&&tab.dataset.workspaceTab!=='inspect'});$('#workspace-dialog').showModal();switchWorkspace(type==='container'?mode:'inspect')}
function switchWorkspace(mode){state.workspace.mode=mode;$$('.workspace-tab').forEach(tab=>tab.classList.toggle('active',tab.dataset.workspaceTab===mode));$$('.workspace-view').forEach(view=>view.classList.toggle('active',view.id===`workspace-${mode}`));if(mode==='inspect')loadInspect();if(mode==='logs')loadLogs();if(mode==='exec')setTimeout(()=>$('#exec-command').focus(),50)}
function workspaceBusy(message){$('#workspace-status').textContent=message;$('#workspace-status').className='workspace-status loading'}
function workspaceReady(){const node=$('#workspace-status');node.textContent='';node.className='workspace-status'}
async function loadInspect(){const {type,id}=state.workspace;workspaceBusy('Fetching live resource definition…');try{const value=await api(`/api/inspect?type=${type}&id=${encodeURIComponent(id)}`);$('#inspect-output').textContent=JSON.stringify(value,null,2);workspaceReady();addActivity(`Inspected ${type} ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
async function loadLogs(){const {id}=state.workspace;workspaceBusy('Streaming recent logs…');try{const value=await api(`/api/logs?id=${encodeURIComponent(id)}&tail=${$('#logs-tail').value}`);$('#logs-output').textContent=value.logs||'(no recent output)';workspaceReady();addActivity(`Read logs for ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
function showWorkspaceError(error){$('#workspace-status').textContent=error.message;$('#workspace-status').className='workspace-status error'}
async function executeInWorkspace(event){event.preventDefault();if(guardFixtureMutation())return;const command=$('#exec-command').value.trim();if(!command)return;const {id}=state.workspace;workspaceBusy('Executing command…');$('#exec-output').textContent='';try{const value=await api('/api/exec',{method:'POST',body:JSON.stringify({id,command})});const output=value.stdout||value.stderr||JSON.stringify(value,null,2);$('#exec-output').textContent=output;workspaceReady();addActivity(`Executed command in ${id.slice(0,12)}`)}catch(error){showWorkspaceError(error)}}
$('#refresh-button').addEventListener('click',refresh);$('#offline-retry').addEventListener('click',()=>retryActiveDevice());$('#action-form').addEventListener('submit',event=>{event.preventDefault();if(event.submitter&&event.submitter.value==='cancel'){event.currentTarget.closest('dialog')?.close();return}executeAction()});loadDevices().finally(()=>refresh());
$('#diagnostics-refresh').addEventListener('click',loadDiagnostics);$('#startup-task-install').addEventListener('click',installStartupTask);
const remoteUpdateDevices=$('#remote-update-devices');
if(remoteUpdateDevices){remoteUpdateDevices.addEventListener('click',event=>{const target=event.target instanceof Element?event.target:null;if(!target)return;const latest=target.closest('[data-update-latest]');if(latest){startRemoteUpdate(latest.dataset.updateLatest,'latest');return}const tagButton=target.closest('[data-update-tag]');if(tagButton)startRemoteUpdate(tagButton.dataset.updateTag,'tag')});remoteUpdateDevices.addEventListener('input',event=>{const target=event.target;if(target&&target.matches&&target.matches('[data-update-tag-input]'))state.remoteUpdates.inputs[target.dataset.updateTagInput]=target.value})}
document.addEventListener('visibilitychange',()=>{if(document.hidden){stopRemoteUpdatePolling();return}if(currentViewName()==='diagnostics')loadRemoteUpdates()});
window.addEventListener('pagehide',()=>stopRemoteUpdatePolling());$('#templates-refresh').addEventListener('click',()=>loadTemplates(true));$('#template-show-all').addEventListener('click',()=>{const st=state.templates;st.selectedName=null;st.detail=null;st.detailFor=null;st.detailError=null;st.detailLoading=false;st.detailToken=(st.detailToken||0)+1;renderTemplates();window.scrollTo(0,0)});$('#template-search').addEventListener('input',event=>{state.templates.search=event.target.value;renderTemplates()});$('#template-category').addEventListener('change',event=>{state.templates.category=event.target.value;renderTemplates()});
$('#workspace-close').addEventListener('click',()=>$('#workspace-dialog').close());$('#exec-form').addEventListener('submit',executeInWorkspace);$('#workspace-dialog').addEventListener('click',event=>{if(event.target===event.currentTarget)event.currentTarget.close()});



// ---- Template deployment (preview -> explicit human approval -> install) ----
function tplDeployState(st,key){
  if(!st.deploy||st.deploy.templateKey!==key){
    st.deploy={templateKey:key,parameters:{},preview:null,previewing:false,installing:false,error:null,denied:null,result:null,requestToken:0};
  }
  return st.deploy;
}
function tplNonEmpty(value){
  if(value==null)return false;
  if(Array.isArray(value))return value.length>0;
  if(typeof value==='object')return Object.keys(value).length>0;
  return String(value).trim()!=='';
}
function tplTruncateText(text,max){
  const value=String(text==null?'':text);
  return value.length>max?value.slice(0,max)+`\n… (${value.length-max} more characters)` : value;
}
function tplDetailValue(value){
  if(value==null)return '';
  if(typeof value==='string')return value;
  try{return JSON.stringify(value,null,2)}catch(_){return String(value)}
}
function tplDetailBlock(title,value,open=false){
  if(!tplNonEmpty(value))return '';
  const text=tplTruncateText(tplDetailValue(value),6000);
  return `<details class="tpl-failure-details"${open?' open':''}><summary>${esc(title)}</summary><pre>${esc(text)}</pre></details>`;
}
function tplLocalTime(value){
  if(!value)return '';
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'':date.toLocaleString();
}
function tplReadinessLabel(r){
  if(!r||typeof r!=='object')return '';
  const bits=[];
  if(r.kind)bits.push(String(r.kind));
  if(r.port!=null)bits.push(`port ${r.port}`);
  if(r.hostPort!=null)bits.push(`host port ${r.hostPort}`);
  if(r.path)bits.push(`path ${r.path}`);
  if(r.expectedStatus!=null)bits.push(`expected HTTP ${r.expectedStatus}`);
  if(r.observedStatus!=null)bits.push(`observed HTTP ${r.observedStatus}`);
  if(r.outcome)bits.push(`outcome ${r.outcome}`);
  if(typeof r.ready==='boolean')bits.push(r.ready?'ready':'not ready');
  if(r.detail)bits.push(String(r.detail));
  return bits.join(' · ');
}
function tplWarningsHtml(list){
  const arr=Array.isArray(list)?list:[];
  if(!arr.length)return '';
  const items=arr.map(w=>{
    if(w&&typeof w==='object'){
      const code=w.code||w.reason||'';
      const message=w.message||w.detail||tplTruncateText(JSON.stringify(w),500);
      return `<li>${code?`<code>${esc(code)}</code> `:''}${esc(message)}</li>`;
    }
    return `<li>${esc(String(w))}</li>`;
  }).join('');
  return `<div class="tpl-warnings"><strong>Warnings</strong><ul>${items}</ul></div>`;
}
function tplRuntimeStateText(value){
  if(value==null||value==='')return '';
  if(typeof value==='string')return value;
  if(typeof value==='number')return value===2?'running':value===3?'exited':`state ${value}`;
  if(typeof value==='boolean')return value?'running':'stopped';
  if(typeof value==='object'){
    for(const key of ['Status','status','State','state']){
      if(value[key]!=null&&value[key]!==value){
        const nested=tplRuntimeStateText(value[key]);
        if(nested)return nested;
      }
    }
    if(typeof value.Running==='boolean')return value.Running?'running':'stopped';
    if(typeof value.running==='boolean')return value.running?'running':'stopped';
    if(typeof value.ExitCode==='number')return `exit ${value.ExitCode}`;
  }
  return '';
}
function tplStateSummaryHtml(value){
  const items=Array.isArray(value)?value:(value&&typeof value==='object'?[value]:[]);
  if(!items.length)return '';
  const rows=items.slice(0,20).map(item=>{
    if(!item||typeof item!=='object')return `<li><code>${esc(String(item))}</code></li>`;
    const name=item.Name||item.name||item.ContainerName||item.Id||item.ID||'';
    const image=item.Image||item.image||'';
    const state=tplRuntimeStateText(item.Status??item.status??item.State??item.state);
    const bits=[image,state].filter(Boolean).map(String);
    return `<li><code>${esc(name||'(unnamed)')}</code>${bits.length?` — ${esc(bits.join(' · '))}`:''}</li>`;
  }).join('');
  const more=items.length>20?`<p class="template-notes">${items.length-20} more item(s) not shown.</p>`:'';
  return `<ul class="tpl-state-list">${rows}</ul>${more}`;
}
function tplErrorHtml(error){
  if(!error)return '';
  const data=(error.data&&typeof error.data==='object')?error.data:{};
  const failure=(data.failure&&typeof data.failure==='object')?data.failure:null;
  const message=error.message||data.message||data.error||'The template operation failed.';
  const reason=data.reason||error.reason||'';
  const code=data.code||error.code||'';
  const guidance=error.guidance||data.guidance||'';
  const title=error.title||'Template operation failed';
  let html=`<div class="tpl-error-panel" id="tpl-deploy-error" role="alert"><strong>${esc(title)}</strong><p>${esc(message)}</p>`;
  const meta=[];
  if(reason)meta.push(`reason ${reason}`);
  if(code&&code!==reason)meta.push(`code ${code}`);
  if(meta.length)html+=`<p class="template-notes"><code>${esc(meta.join(' · '))}</code></p>`;
  if(guidance)html+=`<p class="template-notes">${esc(guidance)}</p>`;
  if(failure){
    if(failure.lastCompletedStep)html+=`<p class="template-notes">Last completed step: <code>${esc(failure.lastCompletedStep)}</code></p>`;
    if(Array.isArray(failure.missingSecrets)&&failure.missingSecrets.length){
      html+=`<p class="tpl-failure-inline"><strong>Missing secrets</strong> ${failure.missingSecrets.map(name=>`<code>${esc(String(name))}</code>`).join(' ')}</p>`;
    }
    const conflicts=Array.isArray(failure.conflicts)?failure.conflicts:[];
    if(conflicts.length){
      html+='<div class="tpl-failure-inline"><strong>Conflicts</strong><ul class="tpl-conflict-list">';
      conflicts.forEach(c=>{
        if(!c||typeof c!=='object'){html+=`<li>${esc(String(c))}</li>`;return;}
        const param=c.parameter?`<code>${esc(String(c.parameter))}</code> `:'';
        const msg=c.message?String(c.message):`${c.kind||'conflict'} ${c.resource||''}`.trim();
        html+=`<li>${param}${esc(msg)}</li>`;
      });
      html+='</ul></div>';
    }
    html+=tplDetailBlock('Conflicts',failure.conflicts,false);
    html+=tplDetailBlock('Parameter failures',failure.parameterFailures,true);
    html+=tplDetailBlock('Created resources',failure.createdResources,true);
    const readinessText=tplReadinessLabel(failure.readiness);
    if(readinessText)html+=`<p class="template-notes">Readiness: ${esc(readinessText)}</p>`;
    if(failure.state!=null){
      const stateHtml=tplStateSummaryHtml(failure.state);
      if(stateHtml)html+=`<div class="tpl-failure-inline"><strong>Runtime state</strong>${stateHtml}</div>`;
    }
    html+=tplWarningsHtml(failure.warnings);
    if(tplNonEmpty(failure.logs))html+=`<details class="tpl-failure-details" open><summary>Logs</summary><pre class="tpl-log">${esc(tplTruncateText(failure.logs,12000))}</pre></details>`;
  }
  html+='</div>';
  return html;
}
function tplResultHtml(result){
  if(!result)return '';
  const readinessText=tplReadinessLabel(result.readiness);
  let html=`<section class="tpl-result" id="tpl-deploy-result" role="status" aria-live="polite"><h4>Installation complete</h4>`;
  html+=`<div class="tpl-result-grid"><p><span class="template-notes">Container</span><br><strong>${esc(result.containerName||'')}</strong></p><p><span class="template-notes">Template</span><br><code>${esc(result.templateId||'')}</code></p></div>`;
  if(result.image)html+=`<p><span class="template-notes">Image</span><br><code>${esc(result.image)}</code></p>`;
  if(result.imageDigest)html+=`<p><span class="template-notes">Digest</span><br><code>${esc(result.imageDigest)}</code></p>`;
  html+=`<p class="template-notes">Provenance recorded: <strong>${result.provenanceRecorded?'Yes':'No'}</strong>${result.lastCompletedStep?` · Last step <code>${esc(result.lastCompletedStep)}</code>`:''}</p>`;
  if(readinessText)html+=`<p class="tpl-readiness-line"><span class="template-notes">Readiness</span><br>${esc(readinessText)}</p>`;
  if(result.state!=null){const stateHtml=tplStateSummaryHtml(result.state);if(stateHtml)html+=`<div class="tpl-failure-inline"><strong>Runtime state</strong>${stateHtml}</div>`;}
  html+=tplWarningsHtml(result.warnings);
  if(tplNonEmpty(result.logs))html+=`<details class="tpl-failure-details"><summary>Container logs</summary><pre class="tpl-log">${esc(tplTruncateText(result.logs,12000))}</pre></details>`;
  if(result.guidance)html+=`<p class="template-notes">${esc(result.guidance)}</p>`;
  html+='</section>';
  return html;
}
function tplHtmlPattern(pattern){
  const raw=String(pattern||'');
  if(!raw)return '';
  try{new RegExp(raw,'v');return raw;}catch(e){}
  try{new RegExp(raw,'u');}catch(e){return raw;}
  let out='';
  let inClass=false;
  for(let i=0;i<raw.length;i++){
    const ch=raw[i];
    if(ch==='\\'){
      out+=ch+(raw[i+1]||'');
      i++;
      continue;
    }
    if(!inClass){
      if(ch==='[')inClass=true;
      out+=ch;
      continue;
    }
    if(ch===']'){
      inClass=false;
      out+=ch;
      continue;
    }
    if(ch==='-'){
      const prev=raw[i-1];
      const next=raw[i+1];
      const literal=prev===undefined||prev==='['||prev==='^'||prev==='-'||next===undefined||next===']'||next==='-';
      out+=literal?'\\-':ch;
      continue;
    }
    out+=ch;
  }
  try{new RegExp(out,'v');return out;}catch(e){return raw;}
}
function tplFormHtml(install,deploy,disabled,fixture,busy){
  const params=templateArray(install.parameters);
  const errorData=(deploy.error&&deploy.error.data&&typeof deploy.error.data==='object')?deploy.error.data:{};
  const failure=(errorData.failure&&typeof errorData.failure==='object')?errorData.failure:null;
  const conflicts=(failure&&Array.isArray(failure.conflicts))?failure.conflicts:[];
  const conflictByParam={};
  conflicts.forEach(c=>{
    if(!c||typeof c!=='object')return;
    const key=String(c.parameter||'');
    if(!key)return;
    const message=c.message?String(c.message):`${c.kind||'conflict'} ${c.resource||''}`.trim();
    if(!message)return;
    if(!conflictByParam[key])conflictByParam[key]=[];
    conflictByParam[key].push(message);
  });
  let html=`<form id="tpl-preview-form" class="tpl-deploy-form" autocomplete="off">`;
  if(params.length){
    html+='<div class="tpl-field-grid">';
    params.forEach((p,i)=>{
      if(!p||typeof p!=='object'||!p.name)return;
      if(p.type==='secret'||p.type==='password')return;
      const name=String(p.name);
      const id=`tpl-param-${i}`;
      const has=Object.prototype.hasOwnProperty.call(deploy.parameters,name);
      const value=has?deploy.parameters[name]:(p.default==null?'':String(p.default));
      const label=p.label||name;
      let attrs='';
      if(p.required)attrs+=' required';
      if(p.maxLength!=null&&Number.isFinite(Number(p.maxLength)))attrs+=` maxlength="${Number(p.maxLength)}"`;
      if(p.pattern)attrs+=` pattern="${esc(tplHtmlPattern(p.pattern))}"`;
      if(p.placeholder)attrs+=` placeholder="${esc(p.placeholder)}"`;
      if(['port','integer','number'].includes(String(p.type||'')))attrs+=' inputmode="numeric"';
      const hints=[];
      if(p.required)hints.push('required');
      if(p.default!=null&&p.default!=='')hints.push(`default ${p.default}`);
      if(p.pattern)hints.push(`pattern ${p.pattern}`);
      const fieldErrors=conflictByParam[name]||[];
      html+=`<div class="tpl-field"><label for="${id}">${esc(label)}</label><input id="${id}" type="text" data-tpl-param="${esc(name)}" value="${esc(value)}" autocomplete="off" spellcheck="false"${attrs}${fieldErrors.length?' aria-invalid="true"':''}${disabled?' disabled aria-disabled="true"':''}>`;
      if(hints.length||p.description)html+=`<span class="tpl-field-hint">${esc(p.description||'')}${p.description&&hints.length?' · ':''}${esc(hints.join(' · '))}</span>`;
      fieldErrors.forEach(msg=>{html+=`<span class="tpl-field-error" role="alert">${esc(msg)}</span>`;});
      html+='</div>';
    });
    html+='</div>';
  }else{
    html+='<p class="template-notes">This template has no install parameters.</p>';
  }
  html+=`<div class="tpl-actions"><button type="submit" class="primary-button" data-tpl-preview-submit${disabled?' disabled aria-disabled="true"':''}${busy?' aria-busy="true"':''}>${deploy.previewing?'Generating preview…':'Preview installation'}</button>`;
  if(deploy.previewing)html+='<span class="tpl-status-line" role="status">Asking Wincontainer for a read-only install preview…</span>';
  html+='</div></form>';
  return html;
}
function tplPreviewHtml(preview,deploy,disabled,fixture,busy){
  if(!preview||typeof preview!=='object')return '';
  const svc=(preview.service&&typeof preview.service==='object')?preview.service:{};
  const ports=templateArray(svc.ports);
  const volumes=templateArray(svc.volumes);
  const parameters=templateArray(preview.parameters);
  const secrets=templateArray(preview.secrets);
  const expires=tplLocalTime(preview.expiresAt);
  let html=`<section class="tpl-preview" id="tpl-preview-result" aria-label="Installation preview"><h5>Review preview</h5>`;
  html+=`<div class="tpl-preview-grid">`;
  html+=`<p><span class="template-notes">Template</span><br><code>${esc(preview.templateId||'')}</code></p>`;
  html+=`<p><span class="template-notes">Container</span><br><strong>${esc(svc.containerName||preview.containerName||'(from template)')}</strong>${svc.name?`<br><span class="template-notes">service ${esc(svc.name)}</span>`:''}</p>`;
  html+=`<p><span class="template-notes">Image</span><br><code>${esc(preview.image||'')}</code></p>`;
  if(preview.imageDigest)html+=`<p><span class="template-notes">Digest</span><br><code>${esc(preview.imageDigest)}</code></p>`;
  html+=`</div>`;
  if(ports.length){
    html+='<div class="tpl-preview-section"><strong>Ports</strong><ul>';
    ports.forEach(p=>{if(p&&typeof p==='object')html+=`<li><code>${esc(p.host!=null?p.host:'(auto)')} → ${esc(p.container!=null?p.container:'?')}/${esc(p.protocol||'tcp')}</code></li>`;else html+=`<li><code>${esc(String(p))}</code></li>`});
    html+='</ul></div>';
  }
  if(volumes.length){
    html+='<div class="tpl-preview-section"><strong>Volumes</strong><ul>';
    volumes.forEach(v=>{if(v&&typeof v==='object')html+=`<li><code>${esc(v.name||'(volume)')} → ${esc(v.containerPath||'')}</code></li>`;else html+=`<li><code>${esc(String(v))}</code></li>`});
    html+='</ul></div>';
  }
  const effectiveParams=parameters.length?parameters:Object.keys(deploy.parameters||{}).map(name=>({name,value:deploy.parameters[name]}));
  if(effectiveParams.length){
    html+='<div class="tpl-preview-section"><strong>Parameters</strong><ul>';
    effectiveParams.forEach(p=>{if(p&&typeof p==='object')html+=`<li><code>${esc(p.name||'')}</code> = ${esc(p.value==null?'':String(p.value))}</li>`;});
    html+='</ul></div>';
  }
  if(secrets.length){
    html+='<div class="tpl-preview-section"><strong>Secrets required</strong><p class="template-notes">Values are requested only below, after you approve. They are never shown in the preview.</p><ul>';
    secrets.forEach(s=>{const name=(s&&typeof s==='object')?s.name:String(s);const label=(s&&typeof s==='object'&&s.label)?s.label:'';html+=`<li><code>${esc(name||'')}</code>${label?` — ${esc(label)}`:''}</li>`});
    html+='</ul></div>';
  }
  if(preview.readiness){const text=tplReadinessLabel(preview.readiness);if(text)html+=`<p><span class="template-notes">Readiness check</span><br>${esc(text)}</p>`;}
  if(preview.catalog&&typeof preview.catalog==='object')html+=`<p class="template-notes">Catalog: <code>${esc(preview.catalog.identity||'')}</code> revision <code>${esc(String(preview.catalog.revision==null?'':preview.catalog.revision))}</code></p>`;
  if(preview.previewId)html+=`<p class="template-notes">Preview ID: <code class="tpl-preview-id">${esc(String(preview.previewId))}</code>${expires?` · expires ${esc(expires)}`:''}</p>`;
  else if(expires)html+=`<p class="template-notes">Expires ${esc(expires)}</p>`;
  html+=tplWarningsHtml(preview.warnings);
  html+=`<div class="tpl-approval" id="tpl-approval">`;
  html+=`<h5>Approve installation</h5><p class="template-notes">Nothing has been installed yet. Approve this exact preview to install it, or deny to do nothing.</p>`;
  if(deploy.denied){
    const deniedMsg=deploy.denied.message||'Installation was cancelled. Nothing was installed.';
    html+=`<div class="tpl-denied" id="tpl-deploy-denied" role="status"><strong>Cancelled</strong><p>${esc(deniedMsg)}</p>${deploy.denied.guidance?`<p class="template-notes">${esc(deploy.denied.guidance)}</p>`:''}</div>`;
  }
  html+=tplErrorHtml(deploy.error);
  if(secrets.length){
    html+='<div class="tpl-secret-fields" id="tpl-install-secrets">';
    secrets.forEach((s,i)=>{
      const name=(s&&typeof s==='object')?String(s.name||''):String(s);
      if(!name)return;
      const label=(s&&typeof s==='object'&&s.label)?s.label:name;
      const id=`tpl-secret-${i}`;
      html+=`<div class="tpl-field"><label for="${id}">${esc(label)}</label><input id="${id}" type="password" data-tpl-secret="${esc(name)}" value="" autocomplete="new-password" spellcheck="false" placeholder="${esc(name)}"${disabled?' disabled aria-disabled="true"':''}></div>`;
    });
    html+=`<p class="tpl-field-hint">Secrets are sent only when you approve, and are cleared after the attempt.</p></div>`;
  }
  html+=`<div class="tpl-actions"><button type="button" class="primary-button" data-tpl-approve${disabled?' disabled aria-disabled="true"':''}${busy?' aria-busy="true"':''}>${deploy.installing?'Installing…':'Approve & install'}</button><button type="button" class="secondary-button" data-tpl-deny${disabled?' disabled aria-disabled="true"':''}>Deny</button>`;
  if(deploy.installing)html+='<span class="tpl-status-line" role="status">Installing and checking readiness. This can take a moment…</span>';
  html+='</div></div></section>';
  return html;
}
function renderTplDeploySection(st,key,detail,fixture){
  const install=(detail&&detail.install&&typeof detail.install==='object')?detail.install:null;
  const status=installabilityStatus((detail&&detail.installability&&typeof detail.installability==='object')?detail.installability:{status:'unknown'});
  if(!install||status!=='installable')return '';
  const deploy=tplDeployState(st,key);
  const busy=!!(deploy.previewing||deploy.installing);
  const disabled=busy||fixture;
  let html=`<div class="meta-section tpl-deploy" id="template-deploy" data-template-key="${esc(key)}"><h4>Deploy template</h4>`;
  html+=`<div class="dialog-device-target" role="note">${esc(activeDeviceTarget())}</div>`;
  if(fixture)html+='<p class="template-notes">Fixture mode is read-only: deployment is disabled.</p>';
  html+='<p class="template-notes">Preview first to see the pinned image, port mapping and readiness check. Nothing is installed until you explicitly approve.</p>';
  html+=tplFormHtml(install,deploy,disabled,fixture,busy);
  if(deploy.error&&!(deploy.preview))html+=tplErrorHtml(deploy.error);
  if(deploy.preview)html+=tplPreviewHtml(deploy.preview,deploy,disabled,fixture,busy);
  if(deploy.result)html+=tplResultHtml(deploy.result);
  html+='</div>';
  return html;
}
function renderTplComposeBridge(st,key,detail){
  const status=installabilityStatus((detail&&detail.installability&&typeof detail.installability==='object')?detail.installability:{});
  const catalog=st&&st.composeCatalog?st.composeCatalog:{status:'idle',templateIds:[]};
  const available=catalog.status==='verified'&&Array.isArray(catalog.templateIds)&&catalog.templateIds.includes(key);
  if(status==='installable'||(status!=='not_installable'&&catalog.status==='verified'&&!available))return '';
  const fixture=isFixtureMode();
  let html=`<div class="meta-section tpl-compose-bridge" id="tpl-compose-bridge"><h4>${available?'Compose deployment':'Deployment options'}</h4>`;
  if(catalog.status==='loading'||catalog.status==='idle'){
    html+='<p class="template-notes">Checking the verified pinned catalog for a matching, non-empty Compose definition…</p>';
  }else if(catalog.status!=='verified'){
    html+='<p class="template-notes">The pinned catalog could not be verified. Compose availability is unknown, so no Stacks route is offered. Refresh the Templates catalog to try again.</p>';
  }else if(!available){
    html+='<p class="template-notes">The pinned catalog is verified, but it has no matching non-empty Compose definition. No Compose-to-Stacks route is available for this template.</p>';
  }else{
    html+='<p class="template-notes">A matching, non-empty Compose definition is present in the verified pinned catalog. Stacks still requires Compatibility Review and your explicit Apply. Relative file mounts or env files may need editing before import or apply.</p>';
    if(fixture)html+='<p class="template-notes">Fixture mode is read-only: deployment is disabled.</p>';
    html+=`<button id="tpl-compose-deploy-button" type="button" class="primary-button" data-tpl-compose-deploy="${esc(key)}"${fixture?' disabled aria-disabled="true"':''}>Import into Stacks for review…</button>`;
    html+='<div id="tpl-compose-status" class="tpl-status-line" role="status"></div>';
  }
  html+='</div>';
  return html;
}
const tplComposeInFlight=new Set();
function tplComposeStatus(text,isError){
  const node=document.getElementById('tpl-compose-status');
  if(!node)return;
  node.textContent=text||'';
  node.classList.toggle('tpl-status-error',!!isError);
}
async function tplDeployViaStacks(key){
  const targetKey=String(key||'').trim();
  if(!targetKey||tplComposeInFlight.has(targetKey))return;
  if(guardFixtureMutation())return;
  tplComposeInFlight.add(targetKey);
  const button=document.querySelector('[data-tpl-compose-deploy]');
  if(button){button.disabled=true;button.setAttribute('aria-disabled','true');button.setAttribute('aria-busy','true')}
  tplComposeStatus('Fetching Compose definition…',false);
  try{
    const response=await fetch(`/api/templates/compose?id=${encodeURIComponent(targetKey)}`);
    let data=null;
    try{data=await response.json()}catch(_){data=null}
    if(!response.ok){
      const code=(data&&typeof data==='object'&&data.code)?String(data.code):'';
      const friendly={
        'invalid-request':'The template id is missing.',
        'template-compose-not-found':'This template has no Compose definition in the pinned catalog.',
        'template-catalog-unavailable':'The template catalog could not be reached from Console.',
        'template-catalog-checksum-mismatch':'The template catalog failed its SHA-256 integrity check.',
        'template-catalog-invalid':'The template catalog could not be parsed.'
      };
      const fallback=(data&&typeof data==='object'&&data.error)?String(data.error):'';
      const message=friendly[code]||fallback||`Request failed (HTTP ${response.status})`;
      tplComposeStatus(message,true);
      addActivity(`Compose lookup failed for template ${targetKey}`,'error');
      return;
    }
    if(!data||typeof data!=='object'){
      tplComposeStatus(`Request failed (HTTP ${response.status})`,true);
      return;
    }
    if(!data.catalog||data.catalog.verified!==true){
      tplComposeStatus('The pinned template catalog could not be verified. No Stacks import was created.',true);
      return;
    }
    const yaml=typeof data.composeYaml==='string'?data.composeYaml:'';
    if(!yaml.trim()){
      tplComposeStatus('This template has no Compose definition in the pinned catalog.',true);
      return;
    }
    if(typeof window.importTemplateAsStack!=='function'){
      tplComposeStatus('Stacks view is unavailable.',true);
      return;
    }
    const st=state.templates;
    const detail=(st&&st.detail&&st.detailFor===st.selectedName)?st.detail:null;
    const displayName=(detail&&detail.name)||data.name||targetKey;
    const suggestedName=typeof data.suggestedStackName==='string'?data.suggestedStackName:'';
    try{
      await window.importTemplateAsStack({templateId:targetKey,displayName,yaml,suggestedName});
      tplComposeStatus('',false);
    }catch(error){
      tplComposeStatus((error&&error.message)||'Compose import failed.',true);
    }
  }catch(error){
    tplComposeStatus((error&&error.message)||'Request failed.',true);
    addActivity(`Compose lookup failed for template ${targetKey}`,'error');
  }finally{
    tplComposeInFlight.delete(targetKey);
    const node=document.querySelector('[data-tpl-compose-deploy]');
    if(node){
      const fixture=isFixtureMode();
      node.disabled=fixture;
      node.setAttribute('aria-disabled',String(fixture));
      node.removeAttribute('aria-busy');
    }
    if(typeof applyFixtureModeUI==='function')applyFixtureModeUI();
  }
}
const tplLegacyRenderTemplateDetail=renderTemplateDetail;
renderTemplateDetail=function(){
  const st=state.templates;
  const key=st.selectedName||null;
  tplDeployState(st,key);
  tplLegacyRenderTemplateDetail();
  const detail=(key&&st.detail&&st.detailFor===key)?st.detail:null;
  if(key&&detail){
    const host=$('#template-detail');
    const status=$('#template-detail-status');
    if(host&&status&&!host.hidden){
      const section=renderTplDeploySection(st,key,detail,isFixtureMode());
      const bridge=renderTplComposeBridge(st,key,detail);
      const extra=section+bridge;
      if(extra){
        const anchor=Array.prototype.find.call(host.children,function(child){return child.classList&&child.classList.contains('dialog-device-target');});
        if(anchor)anchor.insertAdjacentHTML('afterend',extra);
        else status.insertAdjacentHTML('beforebegin',extra);
      }
      applyFixtureModeUI();
    }
  }
};
async function tplRefreshAfterInstall(st){
  try{await refresh()}catch(_){}
  if(state.templates!==st)return;
  try{await loadTemplates(true)}catch(_){}
}
async function tplStartPreview(){
  if(guardFixtureMutation())return;
  const st=state.templates;
  const key=st.selectedName;
  if(!key)return;
  const detail=(st.detail&&st.detailFor===key)?st.detail:null;
  const install=(detail&&detail.install&&typeof detail.install==='object')?detail.install:null;
  if(!install)return;
  const deploy=tplDeployState(st,key);
  if(deploy.previewing||deploy.installing)return;
  const form=$('#tpl-preview-form');
  const params={};
  if(form){
    for(const input of form.querySelectorAll('[data-tpl-param]')){
      const name=input.dataset.tplParam;
      const value=input.value;
      deploy.parameters[name]=value;
      if(value!=='')params[name]=value;
    }
  }else{
    Object.keys(deploy.parameters).forEach(name=>{const value=deploy.parameters[name];if(value!=='')params[name]=value});
  }
  const token=++deploy.requestToken;
  deploy.previewing=true;
  deploy.preview=null;
  deploy.error=null;
  deploy.denied=null;
  deploy.result=null;
  renderTemplateDetail();
  try{
    const data=await api('/api/templates/preview',{method:'POST',body:JSON.stringify({templateId:key,parameters:params})});
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.previewing=false;
    deploy.preview=data;
    deploy.error=null;
    deploy.denied=null;
    renderTemplateDetail();
    addActivity(`Previewed template ${key}`,'action');
  }catch(error){
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.previewing=false;
    if(isCancelledError(error))return;
    deploy.error={title:'Preview failed',message:(error&&error.message)||'Unable to generate a preview.',code:(error&&error.code)||'',data:(error&&error.data)||null};
    renderTemplateDetail();
    addActivity(`Template preview failed for ${key}`,'error');
  }
}
async function tplApproveInstall(){
  if(guardFixtureMutation())return;
  const st=state.templates;
  const key=st.selectedName;
  if(!key)return;
  const deploy=st.deploy;
  if(!deploy||deploy.templateKey!==key||deploy.previewing||deploy.installing)return;
  const preview=deploy.preview;
  if(!preview||!preview.previewId)return;
  const previewId=String(preview.previewId);
  let secrets={};
  const missing=[];
  $$('#tpl-install-secrets [data-tpl-secret]').forEach(input=>{
    const name=input.dataset.tplSecret;
    if(name&&input.value!=='')secrets[name]=input.value;
    if(name&&input.value==='')missing.push(name);
  });
  if(missing.length){
    deploy.error={title:'Secrets required',message:`Enter a value for every required secret before approving: ${missing.join(', ')}.`,reason:'missing_secret',data:{failure:{missingSecrets:missing}}};
    secrets={};
    renderTemplateDetail();
    return;
  }
  let body=JSON.stringify({previewId,allow:true,secrets});
  secrets={};
  const token=++deploy.requestToken;
  deploy.installing=true;
  deploy.error=null;
  deploy.denied=null;
  renderTemplateDetail();
  try{
    const data=await api('/api/templates/install',{method:'POST',body});
    body='';
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.installing=false;
    deploy.preview=null;
    deploy.result=data;
    deploy.error=null;
    renderTemplateDetail();
    const name=data.containerName||'container';
    toast(`Installed ${name}`,'success');
    addActivity(`Installed template ${key} as ${name}`,'action');
    tplRefreshAfterInstall(st);
  }catch(error){
    body='';
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.installing=false;
    deploy.preview=null;
    const data=(error&&error.data&&typeof error.data==='object')?error.data:{};
    const failure=(data.failure&&typeof data.failure==='object')?data.failure:null;
    const message=data.message||data.error||(error&&error.message)||'Installation failed.';
    deploy.error={title:'Installation failed',message,code:data.code||(error&&error.code)||'',reason:data.reason||'',guidance:data.guidance||'',failure,data};
    renderTemplateDetail();
    toast(message,'error');
    addActivity(`Template installation failed for ${key}`,'error');
    if(failure&&Array.isArray(failure.createdResources)&&failure.createdResources.length)tplRefreshAfterInstall(st);
  }
}
async function tplDenyInstall(){
  if(guardFixtureMutation())return;
  const st=state.templates;
  const key=st.selectedName;
  if(!key)return;
  const deploy=st.deploy;
  if(!deploy||deploy.templateKey!==key||deploy.previewing||deploy.installing)return;
  const preview=deploy.preview;
  if(!preview||!preview.previewId)return;
  const previewId=String(preview.previewId);
  const token=++deploy.requestToken;
  deploy.installing=true;
  deploy.error=null;
  deploy.denied=null;
  renderTemplateDetail();
  try{
    const data=await api('/api/templates/install',{method:'POST',body:JSON.stringify({previewId,allow:false,secrets:{}})});
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.installing=false;
    deploy.denied=data||{message:'Installation was cancelled. Nothing was installed.'};
    deploy.error=null;
    if(deploy.denied&&deploy.denied.previewId)deploy.preview.previewId=deploy.denied.previewId;
    renderTemplateDetail();
    addActivity(`Denied installation of template ${key}`,'action');
  }catch(error){
    if(state.templates!==st||st.selectedName!==key||st.deploy!==deploy||deploy.requestToken!==token)return;
    deploy.installing=false;
    const data=(error&&error.data&&typeof error.data==='object')?error.data:{};
    deploy.error={title:'Denial failed',message:data.message||data.error||(error&&error.message)||'Unable to deny this preview.',code:data.code||(error&&error.code)||'',reason:data.reason||'',guidance:data.guidance||'',failure:data.failure||null,data};
    renderTemplateDetail();
    toast(deploy.error.message,'error');
  }
}
document.addEventListener('submit',event=>{
  const form=event.target&&event.target.closest?event.target.closest('#tpl-preview-form'):null;
  if(!form)return;
  event.preventDefault();
  tplStartPreview();
});
document.addEventListener('click',event=>{
  const target=event.target&&event.target.closest?event.target:null;
  if(!target)return;
  if(target.closest('[data-tpl-approve]')){event.preventDefault();tplApproveInstall();return;}
  if(target.closest('[data-tpl-deny]')){event.preventDefault();tplDenyInstall();return;}
  const composeDeploy=target.closest('[data-tpl-compose-deploy]');
  if(composeDeploy){event.preventDefault();tplDeployViaStacks(composeDeploy.dataset.tplComposeDeploy);}
});
document.addEventListener('input',event=>{
  const target=event.target;
  if(!target||!target.matches||!target.matches('[data-tpl-param]'))return;
  const st=state.templates;
  const deploy=st.deploy;
  if(!deploy||deploy.templateKey!==st.selectedName)return;
  deploy.parameters[target.dataset.tplParam]=target.value;
  if(deploy.error){
    deploy.error=null;
    const errorNode=document.getElementById('tpl-deploy-error');
    if(errorNode)errorNode.remove();
    document.querySelectorAll('#tpl-preview-form [aria-invalid]').forEach(input=>input.removeAttribute('aria-invalid'));
    document.querySelectorAll('#tpl-preview-form .tpl-field-error').forEach(node=>node.remove());
  }
  if(deploy.preview){
    deploy.preview=null;
    deploy.denied=null;
    deploy.result=null;
    ['tpl-preview-result','tpl-deploy-result'].forEach(id=>{const node=document.getElementById(id);if(node)node.remove();});
    const stale=$('#tpl-preview-stale');
    if(!stale){
      const form=$('#tpl-preview-form');
      if(form)form.insertAdjacentHTML('afterend','<p class="template-notes" id="tpl-preview-stale">Parameters changed. Generate a new preview before installing.</p>');
    }
  }
});
