(function(){
  const stackState={items:[],loading:false,error:null,review:null,busy:false,outcome:null,epoch:0};
  const escStack=value=>String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));

  function fixtureMode(){return typeof isFixtureMode==='function'&&isFixtureMode()}
  function fixtureBlocked(){if(!fixtureMode())return false;if(typeof guardFixtureMutation==='function')return guardFixtureMutation();return true}
  function applyFixtureUI(){if(typeof applyFixtureModeUI==='function')applyFixtureModeUI()}

  function stackEl(id){return document.getElementById(id)}
  function stackProfilesInput(name){
    const input=document.querySelector(`[data-stack-profiles="${CSS.escape(name)}"]`);
    return input?input.value.split(',').map(s=>s.trim()).filter(Boolean):[];
  }

  function renderStacks(){
    const grid=stackEl('stacks-list');
    if(!grid)return;
    if(stackState.loading&&!stackState.items.length){grid.innerHTML='<div class="stack-empty">Loading Compose Projects…</div>';applyFixtureUI();return}
    if(!stackState.items.length){
      const message=stackState.error?(typeof emptyStateText==='function'?emptyStateText(stackState.error):stackState.error):'No saved Compose Projects yet. Import a Compose file below to create one.';
      grid.innerHTML=`<div class="stack-empty">${escStack(message)}</div>`;
      applyFixtureUI();
      return;
    }
    grid.innerHTML=stackState.items.map(project=>{
      const services=(project.services||[]).map(svc=>`<div class="stack-service"><strong>${escStack(svc.service)}</strong><span class="stack-svc-state ${escStack(svc.state)}">${escStack(svc.state||'unknown')}${svc.containerName?` · ${escStack(svc.containerName)}`:''}</span></div>`).join('')||'<span class="stack-status">No services reported</span>';
      const hash=escStack((project.configHash||'').slice(0,12)||'--');
      const actions=['Up','Restart','Stop','Down','Remove'].map(op=>`<button class="${op==='Remove'||op==='Down'?'secondary-button danger':'secondary-button'}" data-stack-action="${op}" data-stack-name="${escStack(project.projectName)}">${op}</button>`).join('');
      return `<article class="stack-card">
        <div class="stack-card-head"><div><h3>${escStack(project.projectName)}</h3><div class="stack-source">${escStack(project.sourcePath||'saved Compose Project')}</div></div><span class="stack-hash">${hash}</span></div>
        <div class="stack-services">${services}</div>
        <div class="stack-profiles"><input class="search-input" data-stack-profiles="${escStack(project.projectName)}" placeholder="Profiles, comma separated (optional)" aria-label="Compose profiles"></div>
        <div class="stack-actions">${actions}</div>
      </article>`;
    }).join('');
    applyFixtureUI();
  }

  async function loadStacks(){
    const epoch=stackState.epoch;
    stackState.loading=true;
    renderStacks();
    try{
      const data=await api('/api/stacks');
      if(epoch!==stackState.epoch)return;
      stackState.items=data.projects||[];
      stackState.error=null;
    }catch(error){
      if(epoch!==stackState.epoch||(typeof isCancelledError==='function'&&isCancelledError(error)))return;
      stackState.items=[];
      stackState.error=error.message;
    }finally{
      if(epoch===stackState.epoch){
        stackState.loading=false;
        renderStacks();
      }
    }
  }

  function reviewOutcomeClass(outcome){return String(outcome||'').toLowerCase().replace(/[^a-z-]/g,'')}

  function activeDeviceLabel(){return typeof activeDeviceName==='function'?activeDeviceName():'This PC'}

  function renderStackReview(){
    const panel=stackEl('stack-review-panel');
    if(!panel)return;
    const ctx=stackState.review;
    if(!ctx){panel.hidden=true;panel.innerHTML='';applyFixtureUI();return}
    panel.hidden=false;
    const review=ctx.review||{};
    const rows=(review.rows||[]).filter(row=>row.outcome!=='supported'||String(row.setting||'').toLowerCase()==='build');
    const services=(review.services||[]).map(svc=>`<div class="stack-service"><strong>${escStack(svc.service)}</strong><span class="stack-svc-state">${escStack(svc.image||'')}${svc.containerName?` · ${escStack(svc.containerName)}`:''}</span></div>`).join('');
    const rowHtml=rows.length?`<table class="stack-review-table"><thead><tr><th>Service</th><th>Setting</th><th>Outcome</th><th>Message</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${escStack(row.service)}</td><td><code>${escStack(row.setting)}</code></td><td><span class="stack-outcome ${reviewOutcomeClass(row.outcome)}">${escStack(row.outcome)}</span></td><td>${escStack(row.message)}</td></tr>`).join('')}</tbody></table>`:'<div class="stack-status">No compatibility warnings or blockers for this operation.</div>';
    const canApply=review.canApply!==false&&!review.hasBlockers;
    const plan=review.plan?`<pre class="stack-plan">${escStack(JSON.stringify(review.plan,null,2))}</pre>`:'';
    const outcome=stackState.outcome?renderStackOutcome(stackState.outcome):'';
    panel.innerHTML=`<div class="stack-review-head"><div><span class="kicker">COMPATIBILITY REVIEW / ${escStack(String(ctx.operation).toUpperCase())}</span><h3>${escStack(ctx.name)}</h3></div><span class="stack-hash">${escStack((review.configHash||'').slice(0,12)||'--')}</span></div>
      <div class="stack-review-meta">Active Device: ${escStack(activeDeviceLabel())}<br>Operation: ${escStack(ctx.operation)} · Profiles: ${escStack((ctx.profiles||[]).join(', ')||'none')} · Expires: ${escStack(review.expiresAt||'—')}<br>Review token is single-use and expires after 10 minutes.</div>
      <h4 style="margin:14px 0 6px;font-size:13px">Services</h4><div class="stack-services">${services||'<span class="stack-status">No services listed</span>'}</div>
      <h4 style="margin:14px 0 6px;font-size:13px">Compatibility review</h4>${rowHtml}${plan}
      <div class="stack-review-actions">
        <button class="primary-button" id="stack-apply-button" data-stack-apply="1" ${canApply&&!stackState.busy?'':'disabled'}>${ctx.operation==='Up'?'Apply reviewed Up':'Apply reviewed '+ctx.operation}</button>
        <button class="secondary-button" data-stack-cancel="1" ${stackState.busy?'disabled':''}>Cancel</button>
        <span class="stack-status">${canApply?'Review passed. Apply consumes the review token once.':'Blocked by the Compatibility Review; see blocked rows above.'}</span>
      </div>${outcome}`;
    applyFixtureUI();
  }

  function renderStackOutcome(outcome){
    const services=(outcome.services||[]).map(svc=>`<div class="stack-service"><strong>${escStack(svc.service)}</strong><span class="stack-svc-state ${escStack(svc.status)}">${escStack(svc.action||'')} · ${escStack(svc.status||'')}</span></div>`).join('');
    const created=(outcome.createdResources||[]).map(x=>escStack(x)).join(', ');
    const retained=(outcome.retainedResources||[]).map(x=>escStack(x)).join(', ');
    return `<div class="stack-outcome-panel"><h4>${outcome.success?'Operation completed':'Operation failed'}</h4>
      <div class="stack-status">${escStack(outcome.message||outcome.failureReason||'')}${created?`<br>Created: ${created}`:''}${retained?`<br>Retained: ${retained}`:''}</div>
      <div class="stack-services" style="margin-top:10px">${services}</div></div>`;
  }

  async function requestStackAction(name,operation){
    if(fixtureBlocked())return;
    if(stackState.busy)return;
    const epoch=stackState.epoch;
    stackState.busy=true;
    stackState.outcome=null;
    stackState.review={name,operation,profiles:stackProfilesInput(name),review:null};
    renderStackReview();
    try{
      const profiles=stackState.review?stackState.review.profiles:[];
      const review=await api('/api/stacks/review',{method:'POST',nonBlockingSwitch:true,body:JSON.stringify({name,operation,profiles})});
      if(epoch!==stackState.epoch)return;
      stackState.review={name,operation,profiles,review};
      renderStackReview();
    }catch(error){
      if(epoch!==stackState.epoch)return;
      stackState.review=null;
      renderStackReview();
      toast(error.message,'error');
      addActivity(`Review ${operation} failed for ${name}`,'error');
    }finally{
      if(epoch===stackState.epoch){
        stackState.busy=false;
        if(stackState.review)renderStackReview();
      }
    }
  }

  async function applyStackReview(){
    if(fixtureBlocked())return;
    const ctx=stackState.review;
    if(!ctx||!ctx.review||stackState.busy)return;
    const epoch=stackState.epoch;
    stackState.busy=true;
    renderStackReview();
    try{
      const outcome=await api('/api/stacks/apply',{method:'POST',body:JSON.stringify({name:ctx.name,operation:ctx.operation,reviewToken:ctx.review.reviewToken,profiles:ctx.profiles||[]})});
      if(epoch!==stackState.epoch)return;
      stackState.outcome=outcome;
      stackState.review={...ctx,review:ctx.review};
      toast(`${ctx.operation} applied for ${ctx.name}`,'success');
      addActivity(`${ctx.operation} applied for ${ctx.name}`);
      await loadStacks();
      if(typeof refresh==='function')await refresh();
    }catch(error){
      if(epoch!==stackState.epoch)return;
      toast(error.message,'error');
      addActivity(`${ctx.operation} failed for ${ctx.name}`,'error');
    }finally{
      if(epoch===stackState.epoch){
        stackState.busy=false;
        renderStackReview();
      }
    }
  }

  let templateImportSwitching=false;

  async function importStackProject(name,yaml,options={}){
    const status=stackEl('stack-import-status');
    if(!yaml){
      const error=new Error('Paste a Compose YAML file first.');
      if(status)status.textContent=error.message;
      throw error;
    }
    if(status)status.textContent=options.importingStatus||'Importing and reviewing…';
    const result=await api('/api/stacks/import',{method:'POST',body:JSON.stringify({name,yaml})});
    const project=result.project||{};
    const imported=project.projectName||name||'Compose Project';
    if(status)status.textContent=options.successStatus?options.successStatus(imported,project):`Imported ${imported}.`;
    const yamlBox=stackEl('stack-import-yaml');if(yamlBox)yamlBox.value='';
    const nameBox=stackEl('stack-import-name');if(nameBox)nameBox.value='';
    toast(`Imported ${imported}`,'success');
    addActivity(`Imported Compose Project ${project.projectName||name||''}`);
    await loadStacks();
    let review=null;
    if(project.projectName){
      const importedProject=project.projectName;
      stackState.outcome=null;
      stackState.review={name:importedProject,operation:'Up',profiles:[],review:null};
      review=await api('/api/stacks/review',{method:'POST',nonBlockingSwitch:true,body:JSON.stringify({name:importedProject,operation:'Up',profiles:[]})});
      stackState.review={name:importedProject,operation:'Up',profiles:[],review};
    }
    renderStackReview();
    const resultName=project.projectName||imported;
    return {name:resultName,projectName:resultName,operation:'Up',profiles:[],review,project,result};
  }

  async function importStackYaml(){
    if(fixtureBlocked())return;
    const name=(stackEl('stack-import-name')?.value||'').trim();
    const yaml=(stackEl('stack-import-yaml')?.value||'').trim();
    const status=stackEl('stack-import-status');
    if(!yaml){if(status)status.textContent='Paste a Compose YAML file first.';return}
    try{
      await importStackProject(name,yaml);
    }catch(error){
      if(status)status.textContent=error.message;
      toast(error.message,'error');
      addActivity('Compose import failed','error');
    }
  }

  function stackProjectName(project){return String((project&&(project.projectName||project.name))||'').trim()}

  window.importTemplateAsStack=async function(options){
    const opts=(options&&typeof options==='object')?options:{};
    const templateId=String(opts.templateId||'').trim();
    const yaml=typeof opts.yaml==='string'?opts.yaml:'';
    const status=stackEl('stack-import-status');
    const fail=error=>{
      const message=(error&&error.message)?error.message:(String(error||'')||'Compose import failed');
      if(status)status.textContent=message;
      toast(message,'error');
      addActivity('Compose import failed','error');
      return (error instanceof Error)?error:new Error(message);
    };
    if(fixtureBlocked())throw new Error(typeof fixtureReadOnlyMessage==='function'?fixtureReadOnlyMessage():'Fixture Mode is read-only');
    if(!yaml.trim())throw fail(new Error('This template has no Compose YAML in the pinned catalog.'));
    templateImportSwitching=true;
    try{
      if(typeof window.showView==='function')window.showView('stacks');
      else{
        document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id==='view-stacks'));
        document.querySelectorAll('.nav-item').forEach(nav=>nav.classList.toggle('active',nav.dataset.view==='stacks'));
        renderStacks();
        renderStackReview();
      }
    }finally{templateImportSwitching=false}
    try{
      await loadStacks();
      if(stackState.error)throw new Error(`Could not load existing Stacks to check name collisions: ${stackState.error}`);
      const existing=new Set();
      stackState.items.forEach(project=>{const projectName=stackProjectName(project).toLowerCase();if(projectName)existing.add(projectName)});
      const base=String(opts.suggestedName||'').trim()||templateId||'stack';
      let chosen=base;
      let renamed=false;
      if(existing.has(base.toLowerCase())){
        const suffixLimit=100;
        let unique=null;
        for(let index=2;index<=suffixLimit+1;index+=1){
          const candidate=`${base}-${index}`;
          if(!existing.has(candidate.toLowerCase())){unique=candidate;break}
        }
        if(!unique)throw new Error(`No unique Stack name is available for "${base}".`);
        chosen=unique;
        renamed=true;
      }
      const nameBox=stackEl('stack-import-name');
      const yamlBox=stackEl('stack-import-yaml');
      if(!nameBox||!yamlBox)throw new Error('Stacks view is unavailable.');
      nameBox.value=chosen;
      yamlBox.value=yaml;
      const displayName=String(opts.displayName||'').trim()||templateId||chosen;
      const editNote='Relative file/env references in the YAML may need editing before Apply.';
      const importingStatus=renamed
        ?`Existing project "${base}" kept; importing as "${chosen}". ${editNote}`
        :`Found Compose definition for ${displayName}; importing as "${chosen}". ${editNote}`;
      if(status)status.textContent=importingStatus;
      const imported=await importStackProject(chosen,yaml,{
        importingStatus,
        successStatus:importedName=>renamed
          ?`Imported ${importedName}. Existing project "${base}" kept. ${editNote}`
          :`Imported ${importedName}. ${editNote}`
      });
      return {...imported,chosenName:chosen,renamed};
    }catch(error){
      throw fail(error);
    }
  };

  function showStacks(){
    if(templateImportSwitching){renderStacks();renderStackReview();return}
    if(!stackState.items.length&&!stackState.loading)loadStacks();
    else renderStacks();
    renderStackReview();
  }

  function clearStacks(){
    stackState.epoch+=1;
    stackState.items=[];
    stackState.loading=false;
    stackState.error=null;
    stackState.review=null;
    stackState.busy=false;
    stackState.outcome=null;
    const grid=stackEl('stacks-list');
    if(grid)grid.innerHTML='';
    const review=stackEl('stack-review-panel');
    if(review){review.hidden=true;review.innerHTML='';}
    const status=stackEl('stack-import-status');
    if(status)status.textContent='';
    const yaml=stackEl('stack-import-yaml');
    if(yaml)yaml.value='';
    const name=stackEl('stack-import-name');
    if(name)name.value='';
  }

  if(typeof registerConsoleLifecycle==='function'){
    registerConsoleLifecycle({suspend(){},clear:clearStacks});
  }

  document.addEventListener('click',event=>{
    const action=event.target.closest('[data-stack-action]');
    if(action){event.preventDefault();requestStackAction(action.dataset.stackName,action.dataset.stackAction);return}
    if(event.target.closest('[data-stack-apply]')){event.preventDefault();applyStackReview();return}
    if(event.target.closest('[data-stack-cancel]')){event.preventDefault();stackState.review=null;stackState.outcome=null;renderStackReview();return}
    if(event.target.closest('#stacks-refresh')){event.preventDefault();loadStacks();return}
    if(event.target.closest('#stack-import-button')){event.preventDefault();importStackYaml();return}
  });

  const originalShowView=window.showView;
  if(typeof originalShowView==='function'){
    window.showView=function(view){
      originalShowView(view);
      if(view==='stacks')showStacks();
    };
  }
})();
