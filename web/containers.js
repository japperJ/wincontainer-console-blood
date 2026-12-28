(function () {
  'use strict';

  function fixtureMode() { return typeof isFixtureMode === 'function' && isFixtureMode(); }
  function fixtureBlocked() { if (!fixtureMode()) return false; if (typeof guardFixtureMutation === 'function') return guardFixtureMutation(); return true; }
  function applyFixtureUI() { if (typeof applyFixtureModeUI === 'function') applyFixtureModeUI(); }
  function remoteDevice() { return typeof isRemoteActiveDevice === 'function' && isRemoteActiveDevice(); }
  function deviceLocalNotice() { return typeof DEVICE_LOCAL_NOTICE === 'string' ? DEVICE_LOCAL_NOTICE : 'Not available on a Remote Device in this version'; }
  function updateListDeviceNote() {
    const note = document.getElementById('ct-list-active-device');
    if (!note) return;
    const name = typeof activeDeviceName === 'function' ? activeDeviceName() : 'This PC';
    note.textContent = `Active Device: ${name}`;
  }
  function applyContainersDeviceLocalUI(remote) {
    const isRemote = remote !== undefined ? !!remote : remoteDevice();
    updateListDeviceNote();
    const statsNotice = document.getElementById('ct-stats-device-local-notice');
    if (statsNotice) statsNotice.hidden = !isRemote;
    const accessNotice = document.getElementById('ct-access-device-local-notice');
    if (accessNotice) accessNotice.hidden = !isRemote;
    const toggle = document.getElementById('ct-access-toggle');
    if (toggle && isRemote) toggle.disabled = true;
  }
  window.applyContainersDeviceLocalUI = applyContainersDeviceLocalUI;

  const CT_LOG_TAIL = 500;
  const CT_LOG_MAX_LINES = 5000;
  const CT_LOG_POLL_MS = 3000;
  const CT_REFRESH_MS = 10000;

  const ct = {
    containers: [],
    expanded: new Set(),
    projectNames: {},
    busyContainers: new Set(),
    busyGroups: new Set(),
    selectedId: null,
    selectedName: null,
    detailLastContainer: null,
    detailBusy: false,
    activeTab: 'logs',
    actionError: '',
    pollTimer: null,
    refreshInFlight: false,
    epoch: 0,
    statsText: 'Stats unavailable',
    lastRefreshText: '',
    logsRun: 0,
    logs: null,
    access: { status: '', allow: false, endpoints: [], canChange: false, running: false, loading: false, info: null, requestToken: 0 },
    inspect: { json: '', raw: '', status: '', loaded: false, token: 0 },
    shell: { output: '--- Shell ready (use /bin/bash)\n--- Type a command and press Run or Enter\n', running: false },
    files: initialFilesState(),
  };

  function initialFilesState() {
    return {
      path: '/',
      entries: [],
      loading: false,
      loadingText: '',
      showContent: false,
      viewingPath: null,
      isEditing: false,
      isBinary: false,
      isTextViewable: false,
      content: '',
      editContent: '',
      importEnabled: false,
      refreshEnabled: false,
      token: 0,
    };
  }

  function ctApiBase() {
    return typeof API_BASE !== 'undefined' ? API_BASE : '';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function ctClockNow() {
    const d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  }

  function cid(c) {
    return c ? String(c.Id || c.ID || c.Name || '') : '';
  }

  function cName(c) {
    return c ? String(c.Name || c.Id || c.ID || '') : '';
  }

  function cStatus(c) {
    if (!c) return '';
    if (c.Status) return String(c.Status);
    return (c.State === 2 || c.State === 'running' || c.State === '2') ? 'Up' : 'Stopped';
  }

  function cImage(c) {
    return c && c.Image ? String(c.Image) : '';
  }

  function cPortsText(c) {
    if (!c) return '';
    if (typeof c.Ports === 'string') return c.Ports;
    if (Array.isArray(c.Ports)) {
      return c.Ports.map((p) => {
        const proto = String(p.Protocol === 6 || p.Protocol === '6' ? 'tcp' : (p.Protocol === 17 || p.Protocol === '17' ? 'udp' : (p.Protocol || 'tcp')));
        return `${p.BindingAddress || '0.0.0.0'}:${p.HostPort}->${p.ContainerPort}/${proto}`;
      }).join(', ');
    }
    return '';
  }

  function isRunningStatus(status) {
    return /^(Up|Running)/i.test(String(status || ''));
  }

  function isExitedStatus(status) {
    return /^(Exited|Stopped)/i.test(String(status || ''));
  }

  function statusDotClass(status) {
    const s = String(status || '');
    if (/^(Up|Running)/i.test(s)) return 'green';
    if (/^(Exited|Stopped)/i.test(s)) return 'red';
    if (/^Paused/i.test(s) || s === 'Partial') return 'amber';
    return 'gray';
  }

  function labelValue(labels, key) {
    if (!labels) return '';
    if (typeof labels === 'object') {
      const v = labels[key];
      return v == null ? '' : String(v);
    }
    const parts = String(labels).split(',');
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      if (k === key) return part.slice(idx + 1).trim();
    }
    return '';
  }

  function projectNameOf(c) {
    const labels = c ? c.Labels : '';
    if (!labels) return '';
    if (typeof labels === 'object') {
      return String(labels['com.docker.compose.project'] || labels['wincontainer.compose.project'] || labels['com.wincontainers.project'] || '');
    }
    const keys = ['com.docker.compose.project', 'wincontainer.compose.project', 'com.wincontainers.project'];
    for (const key of keys) {
      const value = labelValue(labels, key);
      if (value) return value;
    }
    return '';
  }

  function portsLinks(portsText) {
    const out = [];
    if (!portsText) return out;
    for (const part of String(portsText).split(',')) {
      const m = part.trim().match(/:(\d+)\s*->\s*(\d+)\/(\w+)/);
      if (m) {
        out.push({
          url: `localhost:${m[1]}`,
          href: `http://localhost:${m[1]}/`,
          detail: ` -> ${m[2]}/${m[3]}`,
        });
      }
    }
    return out;
  }

  function findContainer(idOrName) {
    if (!idOrName) return null;
    const key = String(idOrName);
    return ct.containers.find((c) => cid(c) === key) || ct.containers.find((c) => cName(c) === key) || null;
  }

  function currentDetailContainer() {
    return findContainer(ct.selectedId) || findContainer(ct.selectedName) || null;
  }

  function actionOutput(data) {
    if (data == null) return '';
    if (typeof data === 'string') return data;
    const value = data.output !== undefined ? data.output : data.Output;
    return value == null ? '' : String(value);
  }

  function isRuntimeFailureMessage(text) {
    return typeof text === 'string' && text.startsWith('wslc error (');
  }

  function isMissingContainerMessage(text) {
    if (!text) return false;
    const lower = String(text).toLowerCase();
    return lower.includes('wslc_e_container_not_found')
      || lower.includes('no such container')
      || lower.includes('no longer exists')
      || (lower.includes('container') && lower.includes('not found'));
  }

  function isErrorOutput(output) {
    const t = String(output || '').trim();
    if (!t) return false;
    const lower = t.toLowerCase();
    return lower.startsWith('wslc error')
      || lower.startsWith('error:')
      || lower.startsWith('error response')
      || lower.includes('cannot start')
      || lower.includes('failed to')
      || lower.includes('no such container');
  }

  async function ctApi(url, options) {
    return fetchJson(ctApiBase() + url, options || {});
  }

  async function postContainerAccessRaw(id, allow, name) {
    return fetchJson(ctApiBase() + `/api/containers/${encodeURIComponent(id)}/access`, {
      method: 'POST',
      body: JSON.stringify({ containerId: id, allowLocalNetworkAccess: !!allow, containerName: name }),
    });
  }

  function normalizeAccessResult(data) {
    const d = data || {};
    return {
      success: !!(d.success !== undefined ? d.success : d.Success),
      message: String(d.message !== undefined ? d.message : (d.Message !== undefined ? d.Message : (d.error || ''))),
      allow: !!(d.allowLocalNetworkAccess !== undefined ? d.allowLocalNetworkAccess : d.AllowLocalNetworkAccess),
      ports: Array.isArray(d.ports) ? d.ports : (Array.isArray(d.Ports) ? d.Ports : []),
    };
  }

  // ---- snapshot / refresh ----

  function mergeContainers(list) {
    const normalized = (Array.isArray(list) ? list : []).map((c) => ({ ...c, ID: c.ID || c.Id || c.Name }));
    if (state.snapshot) state.snapshot.containers = normalized;
    ct.containers = normalized;
    return normalized;
  }

  function syncFromSnapshot() {
    if (state.snapshot && Array.isArray(state.snapshot.containers)) {
      ct.containers = state.snapshot.containers.map((c) => ({ ...c, ID: c.ID || c.Id || c.Name }));
    } else if (!Array.isArray(ct.containers)) {
      ct.containers = [];
    }
    return ct.containers;
  }

  function updateContainerChrome() {
    if (!state.snapshot) return;
    const containers = state.snapshot.containers || [];
    const total = containers.length;
    const running = containers.filter((c) => isRunningStatus(cStatus(c))).length;
    const nav = document.getElementById('nav-containers');
    if (nav) nav.textContent = String(total);
    const metric = document.getElementById('metric-containers');
    if (metric) metric.textContent = String(total);
    const runningEl = document.getElementById('running-count');
    if (runningEl) runningEl.textContent = `${running} running`;
    if (typeof renderPulse === 'function') {
      try { renderPulse(); } catch (e) { /* ignore pulse render failures */ }
    }
  }

  async function refreshRuntimeStats() {
    if (remoteDevice()) {
      ct.statsText = 'Stats unavailable';
      const el = document.getElementById('ct-runtime-stats');
      if (el) el.textContent = ct.statsText;
      applyContainersDeviceLocalUI(true);
      return;
    }
    const epoch = ct.epoch;
    try {
      const data = await ctApi('/api/runtime-stats');
      if (epoch !== ct.epoch) return;
      const text = data && typeof data.stats === 'string' && data.stats ? data.stats : 'Stats unavailable';
      ct.statsText = text;
      const el = document.getElementById('ct-runtime-stats');
      if (el) el.textContent = text;
    } catch (e) {
      if (typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e)) {
        ct.statsText = deviceLocalNotice();
        const el = document.getElementById('ct-runtime-stats');
        if (el) el.textContent = ct.statsText;
      }
      // Keep the last stats line on transient errors, matching the exe's best-effort display.
    }
  }

  async function refreshContainers(manual) {
    const startEpoch = ct.epoch;
    if (ct.refreshInFlight) {
      if (!manual) return;
      while (ct.refreshInFlight && startEpoch === ct.epoch) await new Promise((resolve) => setTimeout(resolve, 40));
      if (startEpoch !== ct.epoch) return;
    }
    const epoch = ct.epoch;
    ct.refreshInFlight = true;
    try {
      const data = await ctApi('/api/containers/list');
      if (epoch !== ct.epoch) return;
      const list = Array.isArray(data.containers) ? data.containers : [];
      mergeContainers(list);
      syncFromSnapshot();
      renderCtList();
      updateDetailFromList();
      updateContainerChrome();
      ct.lastRefreshText = `${list.length} container(s) - ${ctClockNow()}`;
      const last = document.getElementById('ct-last-refresh');
      if (last) last.textContent = ct.lastRefreshText;
    } catch (e) {
      if (epoch !== ct.epoch || isCancelledError(e)) return;
      if (isOfflineError(e)) {
        ct.containers = [];
        renderCtList();
        updateDetailFromList();
        updateContainerChrome();
      }
      if (manual) toast(e.message, 'error');
    } finally {
      if (epoch === ct.epoch) ct.refreshInFlight = false;
    }
    if (epoch === ct.epoch && !remoteDevice()) refreshRuntimeStats();
  }

  function startPolling() {
    if (ct.pollTimer) return;
    ct.pollTimer = setInterval(() => {
      const view = document.getElementById('view-containers');
      if (view && view.classList.contains('active')) refreshContainers(false);
    }, CT_REFRESH_MS);
  }

  function stopPolling() {
    if (ct.pollTimer) {
      clearInterval(ct.pollTimer);
      ct.pollTimer = null;
    }
  }

  function onViewChange(view) {
    if (view === 'containers') {
      startPolling();
      syncFromSnapshot();
      renderCtList();
      updateDetailFromList();
      refreshContainers(false);
      refreshRuntimeStats();
    } else {
      stopPolling();
      if (ct.selectedId || ct.selectedName) closeDetail();
    }
  }

  // ---- list rendering ----

  function buildItems() {
    const groups = new Map();
    const order = [];
    for (const c of ct.containers) {
      const project = projectNameOf(c);
      const key = project || '\0';
      if (!groups.has(key)) {
        groups.set(key, []);
        order.push(key);
      }
      groups.get(key).push(c);
    }
    const items = [];
    for (const key of order) {
      const members = groups.get(key);
      if (key === '\0') {
        for (const c of members) items.push({ kind: 'container', c, inGroup: false });
      } else {
        items.push({ kind: 'group', key, members, expanded: ct.expanded.has(key) });
        if (ct.expanded.has(key)) {
          for (const c of members) items.push({ kind: 'container', c, inGroup: true });
        }
      }
    }
    return items;
  }

  function groupInfo(project, members) {
    const count = members.length;
    const running = members.filter((c) => isRunningStatus(cStatus(c))).length;
    const busy = ct.busyGroups.has(project);
    const summary = count === 0 ? 'No containers'
      : running === 0 ? 'All stopped'
      : running === count ? 'All running'
      : `${running}/${count} running`;
    const dotStatus = count === 0 ? 'Unknown' : running === 0 ? 'Exited (0)' : running === count ? 'Running' : 'Partial';
    return {
      busy,
      statusDisplay: busy ? 'Working...' : summary,
      dotStatus,
      canAct: !busy,
      canRemove: !busy && running === 0,
    };
  }

  function renderGroupHeader(item) {
    const project = item.key;
    const info = groupInfo(project, item.members);
    const displayName = ct.projectNames[project] || project;
    const chevron = item.expanded ? '▾' : '▸';
    return `<div class="ct-group-header" data-ct-group-toggle="${esc(project)}" role="button" tabindex="0">
      <span class="ct-col-dot"><span class="ct-chevron">${chevron}</span><span class="ct-dot ${statusDotClass(info.dotStatus)}"></span></span>
      <span class="ct-name"><strong>${esc(displayName)}</strong></span>
      <span class="ct-actions">
        <button class="ct-icon-btn" type="button" data-ct-group-action="start" data-ct-project="${esc(project)}" title="Start all in group" aria-label="Start all in group" ${info.canAct ? '' : 'disabled'}>▶</button>
        <button class="ct-icon-btn" type="button" data-ct-group-action="stop" data-ct-project="${esc(project)}" title="Stop all in group" aria-label="Stop all in group" ${info.canAct ? '' : 'disabled'}>■</button>
        <button class="ct-icon-btn" type="button" data-ct-group-action="remove" data-ct-project="${esc(project)}" title="Remove all in group" aria-label="Remove all in group" ${info.canRemove ? '' : 'disabled'}>✕</button>
        <button class="ct-icon-btn" type="button" data-ct-group-action="rename" data-ct-project="${esc(project)}" title="Rename group" aria-label="Rename group">✎</button>
      </span>
      <span class="ct-image"></span>
      <span class="ct-status">${esc(info.statusDisplay)}</span>
      <span class="ct-ports"></span>
    </div>`;
  }

  function renderContainerRow(item) {
    const c = item.c;
    const id = cid(c);
    const status = cStatus(c);
    const busy = ct.busyContainers.has(id);
    const statusDisplay = busy ? 'Working...' : status;
    const canAct = !busy;
    const canRemove = !busy && !isRunningStatus(status);
    const links = portsLinks(cPortsText(c)).map((l) => `<span><a href="${esc(l.href)}" target="_blank" rel="noopener" data-ct-port>${esc(l.url)}</a><span class="ct-port-detail">${esc(l.detail)}</span></span>`).join('');
    return `<div class="ct-row${item.inGroup ? ' in-group' : ''}" data-ct-open="${esc(id)}" role="button" tabindex="0">
      <span class="ct-col-dot"><span class="ct-dot ${statusDotClass(status)}"></span></span>
      <span class="ct-name">${esc(cName(c))}</span>
      <span class="ct-actions">
        <button class="ct-icon-btn" type="button" data-ct-row-action="start" data-ct-id="${esc(id)}" title="Start" aria-label="Start container" ${canAct ? '' : 'disabled'}>▶</button>
        <button class="ct-icon-btn" type="button" data-ct-row-action="stop" data-ct-id="${esc(id)}" title="Stop" aria-label="Stop container" ${canAct ? '' : 'disabled'}>■</button>
        <button class="ct-icon-btn" type="button" data-ct-row-action="remove" data-ct-id="${esc(id)}" title="Remove" aria-label="Remove container" ${canRemove ? '' : 'disabled'}>✕</button>
      </span>
      <span class="ct-image">${esc(cImage(c))}</span>
      <span class="ct-status">${esc(statusDisplay)}</span>
      <span class="ct-ports">${links}</span>
    </div>`;
  }

  function renderCtList() {
    const list = document.getElementById('ct-list');
    if (!list) return;
    ct.containers = ct.containers || [];
    updateListDeviceNote();
    const items = buildItems();
    if (!items.length) {
      list.innerHTML = `<div class="ct-empty">${esc(emptyStateText('No containers found.'))}</div>`;
      applyFixtureUI();
      return;
    }
    list.innerHTML = items.map((item) => item.kind === 'group' ? renderGroupHeader(item) : renderContainerRow(item)).join('');
    applyFixtureUI();
  }

  function updateDetailFromList() {
    if (!ct.selectedId && !ct.selectedName) return;
    const c = currentDetailContainer();
    if (c) {
      ct.selectedId = cid(c);
      ct.selectedName = cName(c);
      updateDetailHeader(c);
    } else {
      updateDetailHeader(null);
    }
  }

  // ---- actions ----

  async function confirmContainerAction(title, message, confirmLabel) {
    const choice = await showCtDialog({
      title,
      html: `<p>${esc(message)}</p>`,
      buttons: [
        { label: confirmLabel, value: 'confirm', primary: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    });
    return choice === 'confirm';
  }

  async function handleRowAction(action, id) {
    if (fixtureBlocked()) return;
    const c = findContainer(id);
    if (!c) return;
    if (action === 'remove') {
      await removeContainerFlow(c);
      return;
    }
    if (action === 'stop' && !(await confirmContainerAction('Stop container', `Stop container '${cName(c)}'?`, 'Stop'))) return;
    const key = cid(c);
    if (ct.busyContainers.has(key)) return;
    ct.busyContainers.add(key);
    renderCtList();
    try {
      if (action === 'start') {
        await ctApi(`/api/containers/${encodeURIComponent(key)}/start`, { method: 'POST', body: '{}' });
      } else if (action === 'stop') {
        await ctApi(`/api/containers/${encodeURIComponent(key)}/stop`, { method: 'POST', body: '{}' });
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      ct.busyContainers.delete(key);
    }
    await refreshContainers(false);
    renderCtList();
  }

  function extractVolumeNames(output) {
    const names = [];
    if (!output) return names;
    let parsed;
    try { parsed = JSON.parse(String(output)); } catch (e) { return names; }
    let root = parsed;
    if (Array.isArray(root)) root = root.length ? root[0] : null;
    if (!root || typeof root !== 'object') return names;
    const mounts = root.Mounts;
    if (!Array.isArray(mounts)) return names;
    for (const mount of mounts) {
      if (!mount || typeof mount !== 'object') continue;
      if (String(mount.Type || '').toLowerCase() === 'volume' && mount.Name) {
        names.push(String(mount.Name));
      }
    }
    return names;
  }

  async function removeContainerFlow(c) {
    if (fixtureBlocked()) return;
    const key = cid(c);
    let volumeNames = [];
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(key)}/inspect`);
      volumeNames = extractVolumeNames(actionOutput(data));
    } catch (e) {
      volumeNames = [];
    }
    let removeVolumes = false;
    if (volumeNames.length > 0) {
      const listHtml = volumeNames.map((v) => `<li>${esc(v)}</li>`).join('');
      const choice = await showCtDialog({
        title: 'Remove volumes?',
        html: `<p>This container has ${volumeNames.length} attached volume(s):</p><ul class="ct-vol-list">${listHtml}</ul><p>Remove them along with the container?</p>`,
        buttons: [
          { label: 'Remove both', value: 'both', primary: true },
          { label: 'Container only', value: 'container' },
          { label: 'Cancel', value: 'cancel' },
        ],
      });
      if (choice === 'cancel' || choice == null) return;
      removeVolumes = choice === 'both';
    } else if (!(await confirmContainerAction('Remove container', `Remove container '${cName(c)}'?`, 'Remove'))) {
      return;
    }
    if (ct.busyContainers.has(key)) return;
    ct.busyContainers.add(key);
    renderCtList();
    try {
      await ctApi(`/api/containers/${encodeURIComponent(key)}`, { method: 'DELETE' });
      if (removeVolumes) {
        for (const vol of volumeNames) {
          try {
            await ctApi(`/api/volumes/${encodeURIComponent(vol)}`, { method: 'DELETE' });
          } catch (e) {
            toast(`Removed volume '${vol}' failed: ${e.message}`, 'error');
          }
        }
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      ct.busyContainers.delete(key);
    }
    await refreshContainers(false);
    renderCtList();
  }

  async function handleGroupAction(action, project) {
    if (fixtureBlocked()) return;
    if (action === 'rename') {
      await renameGroup(project);
      return;
    }
    const members = ct.containers.filter((c) => projectNameOf(c) === project);
    if (!members.length || ct.busyGroups.has(project)) return;
    if (action === 'stop' || action === 'remove') {
      const displayName = ct.projectNames[project] || project;
      const verb = action === 'stop' ? 'Stop' : 'Remove';
      const confirmed = await confirmContainerAction(
        `${verb} containers`,
        `${verb} all ${members.length} container(s) in group '${displayName}'?`,
        `${verb} all`,
      );
      if (!confirmed) return;
    }
    ct.busyGroups.add(project);
    for (const c of members) ct.busyContainers.add(cid(c));
    renderCtList();
    try {
      for (const c of members) {
        try {
          const key = cid(c);
          if (action === 'start') {
            if (isRunningStatus(cStatus(c))) continue;
            await ctApi(`/api/containers/${encodeURIComponent(key)}/start`, { method: 'POST', body: '{}' });
          } else if (action === 'stop') {
            await ctApi(`/api/containers/${encodeURIComponent(key)}/stop`, { method: 'POST', body: '{}' });
          } else if (action === 'remove') {
            await ctApi(`/api/containers/${encodeURIComponent(key)}`, { method: 'DELETE' });
          }
        } catch (e) {
          toast(e.message, 'error');
        }
      }
    } finally {
      ct.busyGroups.delete(project);
      for (const c of members) ct.busyContainers.delete(cid(c));
    }
    await refreshContainers(false);
    renderCtList();
  }

  async function renameGroup(project) {
    if (fixtureBlocked()) return;
    const current = ct.projectNames[project] || project;
    const result = await showCtDialog({
      title: 'Rename project',
      html: `<div class="ct-field"><label for="ct-dialog-input">New project name:</label><input type="text" id="ct-dialog-input" value="${esc(current)}"></div>`,
      buttons: [
        { label: 'Rename', value: 'rename', primary: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    });
    if (result !== 'rename') return;
    const input = document.getElementById('ct-dialog-input');
    const newName = input ? input.value.trim() : '';
    if (!newName) return;
    ct.projectNames[project] = newName;
    renderCtList();
  }

  // ---- detail view ----

  function activeDeviceLabelSafe() {
    return typeof activeDeviceName === 'function' ? activeDeviceName() : 'This PC';
  }

  function updateDetailHeader(c) {
    const nameEl = document.getElementById('ct-detail-name');
    const statusEl = document.getElementById('ct-detail-status');
    const startBtn = document.getElementById('ct-detail-start');
    const stopBtn = document.getElementById('ct-detail-stop');
    const delBtn = document.getElementById('ct-detail-delete');
    const deviceEl = document.getElementById('ct-detail-active-device');
    if (deviceEl) deviceEl.textContent = `Active Device: ${activeDeviceLabelSafe()}`;
    if (!nameEl || !statusEl || !startBtn || !stopBtn || !delBtn) return;
    const fx = fixtureMode();
    if (!c) {
      const prevName = ct.detailLastContainer && ct.detailLastContainer.name;
      nameEl.textContent = prevName ? `${prevName} (removed)` : 'Container (removed)';
      statusEl.textContent = 'Removed';
      statusEl.className = 'ct-status-badge muted';
      startBtn.disabled = true;
      stopBtn.disabled = true;
      delBtn.disabled = true;
      return;
    }
    const name = cName(c);
    const status = cStatus(c);
    ct.detailLastContainer = { name };
    nameEl.textContent = name;
    statusEl.textContent = status;
    statusEl.className = 'ct-status-badge' + (isExitedStatus(status) ? ' exited' : '');
    startBtn.disabled = fx || !(isExitedStatus(status) || status === 'Created');
    stopBtn.disabled = fx || !isRunningStatus(status);
    delBtn.disabled = fx;
  }

  function openContainerDetail(id) {
    const c = findContainer(id);
    if (!c) return;
    stopLogsSession();
    hideContextMenu();
    ct.detailLastContainer = { name: cName(c) };
    ct.selectedId = cid(c);
    ct.selectedName = cName(c);
    ct.detailBusy = false;
    ct.activeTab = 'logs';
    ct.actionError = '';
    renderActionError();
    const accessToken = ++ct.access.requestToken;
    ct.access = { status: '', allow: false, endpoints: [], canChange: false, running: false, loading: true, info: null, requestToken: accessToken + 1 };
    renderAccessState();
    ct.inspect = { json: '', raw: '', status: '', loaded: false, token: ct.inspect.token + 1 };
    renderInspect();
    ct.shell.output = fixtureMode() ? '--- Shell is read-only in Fixture Mode\n' : '--- Shell ready (use /bin/bash)\n--- Type a command and press Run or Enter\n';
    ct.shell.running = false;
    renderShell();
    ct.files = initialFilesState();
    renderFiles();
    ct.logs = initLogsState(cid(c));
    renderLogs();
    const listView = document.getElementById('ct-list-view');
    const detailView = document.getElementById('ct-detail-view');
    if (listView) listView.hidden = true;
    if (detailView) detailView.hidden = false;
    updateDetailHeader(c);
    selectDetailTab('logs');
    loadAccessInfo();
    loadInspect();
    loadFileList('/');
    startLogsSession(cid(c));
    applyFixtureUI();
  }

  function closeDetail() {
    stopLogsSession();
    hideContextMenu();
    ct.selectedId = null;
    ct.selectedName = null;
    ct.detailLastContainer = null;
    ct.detailBusy = false;
    ct.actionError = '';
    ct.access.requestToken += 1;
    const listView = document.getElementById('ct-list-view');
    const detailView = document.getElementById('ct-detail-view');
    if (detailView) detailView.hidden = true;
    if (listView) listView.hidden = false;
    renderCtList();
  }

  function clearActionError() {
    ct.actionError = '';
    renderActionError();
  }

  function showActionError(message) {
    ct.actionError = String(message || '');
    renderActionError();
  }

  function renderActionError() {
    const bar = document.getElementById('ct-action-error');
    const text = document.getElementById('ct-action-error-text');
    if (text) text.textContent = ct.actionError || '';
    if (bar) bar.hidden = !ct.actionError;
  }

  async function runDetailAction(action) {
    if (fixtureBlocked()) return;
    const c = currentDetailContainer();
    if (!c || ct.detailBusy) return;
    const key = cid(c);
    const name = cName(c);
    if (action === 'stop' && !(await confirmContainerAction('Stop container', `Stop container '${name}'?`, 'Stop'))) return;
    if (action === 'delete' && !(await confirmContainerAction('Delete container', `Delete container '${name}'?`, 'Delete'))) return;
    ct.detailBusy = true;
    clearActionError();
    try {
      let data;
      if (action === 'start') {
        data = await ctApi(`/api/containers/${encodeURIComponent(key)}/start`, { method: 'POST', body: '{}' });
      } else if (action === 'stop') {
        data = await ctApi(`/api/containers/${encodeURIComponent(key)}/stop`, { method: 'POST', body: '{}' });
      } else {
        data = await ctApi(`/api/containers/${encodeURIComponent(key)}`, { method: 'DELETE' });
      }
      const output = actionOutput(data);
      if (isErrorOutput(output)) showActionError(output.trim());
    } catch (e) {
      showActionError(e.message);
    }
    await refreshContainers(false);
    const found = findContainer(key) || findContainer(name);
    if (found) {
      ct.selectedId = cid(found);
      ct.selectedName = cName(found);
      updateDetailHeader(found);
    } else {
      updateDetailHeader(null);
    }
    if (action === 'start' && found && isExitedStatus(cStatus(found))) {
      try {
        const logsData = await ctApi(`/api/containers/${encodeURIComponent(cid(found))}/logs?tail=500`);
        const logs = actionOutput(logsData);
        if (isRuntimeFailureMessage(logs)) throw new Error(logs);
        showActionError(`Container '${cName(found)}' exited after start.\n\nContainer logs:\n${String(logs).trim()}`);
      } catch (e) {
        showActionError(`Failed to get exit details: ${e.message}`);
      }
    }
    ct.detailBusy = false;
    if (action === 'delete') closeDetail();
  }

  function selectDetailTab(tab) {
    ct.activeTab = tab;
    document.querySelectorAll('.ct-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.ctTab === tab));
    document.querySelectorAll('.ct-pane').forEach((pane) => pane.classList.toggle('active', pane.id === `ct-pane-${tab}`));
    if (tab === 'logs') {
      renderLogs(true);
    }
  }

  // ---- LAN access ----

  function renderAccessState() {
    const toggle = document.getElementById('ct-access-toggle');
    const statusEl = document.getElementById('ct-access-status');
    const endpointsEl = document.getElementById('ct-access-endpoints');
    const spinner = document.getElementById('ct-access-spinner');
    const s = ct.access;
    const remote = remoteDevice();
    if (toggle) {
      toggle.checked = !!s.allow;
      toggle.disabled = fixtureMode() || remote || !s.canChange || s.running || s.loading;
    }
    if (statusEl) statusEl.textContent = s.status || '';
    if (endpointsEl) {
      endpointsEl.innerHTML = (s.endpoints || []).map((ep) => `<div class="ct-endpoint"><span>${esc(ep)}</span><button class="mini-button" type="button" data-ct-copy="${esc(ep)}" aria-label="Copy container endpoint">Copy</button></div>`).join('');
    }
    if (spinner) spinner.hidden = !s.running;
    const notice = document.getElementById('ct-access-device-local-notice');
    if (notice) notice.hidden = !remote;
  }

  async function loadAccessInfo() {
    const c = currentDetailContainer();
    if (!c) return;
    const key = cid(c);
    const name = cName(c);
    const token = ++ct.access.requestToken;
    if (remoteDevice()) {
      ct.access.info = null;
      ct.access.allow = false;
      ct.access.endpoints = [];
      ct.access.canChange = false;
      ct.access.running = false;
      ct.access.loading = false;
      ct.access.status = '';
      renderAccessState();
      return;
    }
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(key)}/access-info?name=${encodeURIComponent(name)}`);
      if (ct.access.requestToken !== token) return;
      const available = !!data.available;
      const ports = Array.isArray(data.ports) ? data.ports : [];
      const allow = !!(data.allowLocalNetworkAccess !== undefined ? data.allowLocalNetworkAccess : data.AllowLocalNetworkAccess);
      const endpoints = Array.isArray(data.endpoints) ? data.endpoints : [];
      ct.access.info = data;
      ct.access.allow = allow;
      ct.access.endpoints = endpoints;
      ct.access.canChange = available && ports.length > 0;
      ct.access.running = false;
      ct.access.loading = false;
      ct.access.status = !available ? 'Saved container configuration unavailable.'
        : ports.length === 0 ? 'No published ports'
        : allow ? 'Local-network access enabled'
        : 'Local-only access';
    } catch (e) {
      if (ct.access.requestToken !== token) return;
      ct.access.info = null;
      ct.access.allow = false;
      ct.access.endpoints = [];
      ct.access.canChange = false;
      ct.access.running = false;
      ct.access.loading = false;
      const localOnly = typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e);
      ct.access.status = localOnly ? deviceLocalNotice() : 'Saved container configuration unavailable.';
    }
    renderAccessState();
  }

  async function onAccessToggle() {
    if (fixtureBlocked()) return;
    const toggle = document.getElementById('ct-access-toggle');
    if (!toggle) return;
    if (remoteDevice()) {
      toggle.checked = !!ct.access.allow;
      renderAccessState();
      if (typeof guardDeviceLocalAction === 'function') guardDeviceLocalAction();
      return;
    }
    const requested = !!toggle.checked;
    const s = ct.access;
    if (s.running || s.loading || !s.canChange || requested === !!s.allow) {
      toggle.checked = !!s.allow;
      return;
    }
    if (requested) {
      const choice = await showCtDialog({
        title: 'Enable local-network access?',
        html: '<p>Other devices on your local network will be able to reach this container\'s published ports. If recreation fails after removal, recovery may be required.</p>',
        buttons: [
          { label: 'Enable', value: 'enable', primary: true },
          { label: 'Cancel', value: 'cancel' },
        ],
      });
      if (choice !== 'enable') {
        toggle.checked = !!s.allow;
        return;
      }
    }
    const c = currentDetailContainer();
    if (!c) {
      toggle.checked = !!s.allow;
      return;
    }
    const key = cid(c);
    const name = cName(c);
    const previous = !!s.allow;
    s.allow = requested;
    s.running = true;
    s.status = 'Recreating container...';
    renderAccessState();
    try {
      const raw = await postContainerAccessRaw(key, requested, name);
      const result = normalizeAccessResult(raw);
      if (!result.success) {
        s.running = false;
        s.allow = previous;
        s.status = result.message || 'Access change failed.';
        renderAccessState();
        showActionError(s.status);
        return;
      }
      s.running = false;
      s.status = result.message || s.status;
      renderAccessState();
      await refreshContainers(false);
      const found = findContainer(key) || findContainer(name);
      if (found) {
        ct.selectedId = cid(found);
        ct.selectedName = cName(found);
        updateDetailHeader(found);
      } else {
        updateDetailHeader(null);
      }
      await loadAccessInfo();
      if (!(ct.access.info && ct.access.info.available)) {
        ct.access.allow = result.allow;
        ct.access.status = result.message || ct.access.status;
        renderAccessState();
      }
    } catch (e) {
      s.running = false;
      s.allow = previous;
      s.status = typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e) ? deviceLocalNotice() : e.message;
      renderAccessState();
      showActionError(s.status);
    }
  }

  // ---- Logs ----

  function initLogsState(id) {
    return {
      id,
      lines: [],
      text: '',
      status: 'Polling every 3s',
      details: '',
      canRetry: false,
      detached: false,
      removed: false,
      popup: null,
      popupTimer: null,
      failures: 0,
      active: true,
      loopActive: false,
      lastRenderedText: null,
    };
  }

  function stopLogsSession() {
    ct.logsRun += 1;
    const l = ct.logs;
    if (l) {
      l.active = false;
      if (l.popupTimer) {
        clearInterval(l.popupTimer);
        l.popupTimer = null;
      }
    }
    ct.logs = null;
  }

  function splitLogLines(text) {
    if (text == null) return [];
    const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  function overlapSkipCount(buffered, polled) {
    const max = Math.min(buffered.length, polled.length);
    for (let length = max; length > 0; length--) {
      const bufferStart = buffered.length - length;
      for (let end = length - 1; end < polled.length; end++) {
        let matches = true;
        for (let i = 0; i < length; i++) {
          if (buffered[bufferStart + i] !== polled[end - length + 1 + i]) {
            matches = false;
            break;
          }
        }
        if (matches) return end + 1;
      }
    }
    return 0;
  }

  function appendPollText(l, text) {
    const lines = splitLogLines(text);
    if (!lines.length) return;
    const tail = l.lines.slice(-lines.length);
    const skip = overlapSkipCount(tail, lines);
    for (let i = skip; i < lines.length; i++) l.lines.push(lines[i]);
    if (l.lines.length > CT_LOG_MAX_LINES) l.lines = l.lines.slice(-CT_LOG_MAX_LINES);
    l.text = l.lines.join('\n');
  }

  function renderLogs(forceScroll) {
    const l = ct.logs;
    const statusEl = document.getElementById('ct-logs-status');
    const retryBtn = document.getElementById('ct-logs-retry');
    const detachedEl = document.getElementById('ct-logs-detached');
    const reattachBtn = document.getElementById('ct-logs-reattach');
    const pre = document.getElementById('ct-logs-text');
    if (!statusEl || !retryBtn || !detachedEl || !reattachBtn || !pre) return;
    if (!l) {
      statusEl.textContent = '';
      statusEl.title = '';
      retryBtn.hidden = true;
      detachedEl.hidden = true;
      reattachBtn.hidden = true;
      pre.textContent = '';
      return;
    }
    statusEl.textContent = l.status || '';
    statusEl.title = l.details || '';
    retryBtn.hidden = !l.canRetry;
    detachedEl.hidden = !l.detached;
    reattachBtn.hidden = !l.detached;
    if (l.lastRenderedText !== l.text) {
      const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
      const firstRender = l.lastRenderedText === null;
      pre.textContent = l.text;
      l.lastRenderedText = l.text;
      if (forceScroll || firstRender || atBottom) pre.scrollTop = pre.scrollHeight;
    } else if (forceScroll) {
      pre.scrollTop = pre.scrollHeight;
    }
  }

  function startLogsSession(id) {
    const l = initLogsState(id);
    ct.logs = l;
    renderLogs();
    const runId = ++ct.logsRun;
    logsPollLoop(l, runId);
  }

  async function logsPollLoop(l, runId) {
    if (l.loopActive) return;
    l.loopActive = true;
    while (ct.logs === l && l.active && l.id && ct.logsRun === runId) {
      try {
        const data = await ctApi(`/api/containers/${encodeURIComponent(l.id)}/logs?tail=${CT_LOG_TAIL}`);
        if (ct.logs !== l || ct.logsRun !== runId || !l.active) break;
        const text = actionOutput(data);
        if (isRuntimeFailureMessage(text)) {
          if (isMissingContainerMessage(text)) {
            l.removed = true;
            l.status = 'Container removed';
            l.details = text;
            l.canRetry = false;
            l.loopActive = false;
            renderLogs();
            return;
          }
          throw new Error(text);
        }
        l.details = '';
        if (l.failures > 0) l.failures = 0;
        l.status = 'Polling every 3s';
        l.canRetry = false;
        appendPollText(l, text);
      } catch (e) {
        if (ct.logs !== l || ct.logsRun !== runId || !l.active) break;
        l.failures += 1;
        l.details = e.message || 'Log request failed';
        if (l.failures >= 5) {
          l.status = 'Failed';
          l.canRetry = true;
          l.loopActive = false;
          renderLogs();
          return;
        }
        l.status = 'Polling every 3s';
      }
      renderLogs();
      await sleep(CT_LOG_POLL_MS);
    }
    l.loopActive = false;
  }

  function retryLogs() {
    const l = ct.logs;
    if (!l || l.status !== 'Failed') return;
    l.failures = 0;
    l.canRetry = false;
    l.details = '';
    l.status = 'Polling every 3s';
    renderLogs();
    const runId = ++ct.logsRun;
    logsPollLoop(l, runId);
  }

  function popOutLogs() {
    const l = ct.logs;
    if (!l || !l.id) return;
    if (l.popup && !l.popup.closed) {
      l.popup.focus();
      return;
    }
    const c = findContainer(l.id);
    const name = c ? cName(c) : l.id;
    const w = window.open('', `ct-logs-${l.id}`, 'width=960,height=640,resizable=yes,scrollbars=yes');
    if (!w) {
      toast('Pop-up blocked. Allow pop-ups to view logs in a separate window.', 'error');
      return;
    }
    const url = `${location.origin}/api/containers/${encodeURIComponent(l.id)}/logs?tail=${CT_LOG_TAIL}`;
    const idJson = JSON.stringify(l.id).replace(/</g, '\\u003c');
    const urlJson = JSON.stringify(url).replace(/</g, '\\u003c');
    const title = `Logs - ${escHtml(name)}`;
    const deviceIdJson = JSON.stringify(activeDeviceId()).replace(/</g, '\\u003c');
    const script = `
      const id = ${idJson};
      const url = ${urlJson};
      const out = document.getElementById('out');
      const statusEl = document.getElementById('status');
      let lines = [];
      function splitLines(text) {
        const normalized = String(text == null ? '' : text).replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');
        const arr = normalized.split('\\n');
        while (arr.length && arr[arr.length - 1] === '') arr.pop();
        return arr;
      }
      function overlapSkip(buffered, polled) {
        const max = Math.min(buffered.length, polled.length);
        for (let length = max; length > 0; length--) {
          const start = buffered.length - length;
          for (let end = length - 1; end < polled.length; end++) {
            let ok = true;
            for (let i = 0; i < length; i++) {
              if (buffered[start + i] !== polled[end - length + 1 + i]) { ok = false; break; }
            }
            if (ok) return end + 1;
          }
        }
        return 0;
      }
      function append(text) {
        const incoming = splitLines(text);
        if (!incoming.length) return;
        const tail = lines.slice(-incoming.length);
        const skip = overlapSkip(tail, incoming);
        for (let i = skip; i < incoming.length; i++) lines.push(incoming[i]);
        if (lines.length > 5000) lines = lines.slice(-5000);
        out.textContent = lines.join('\\n');
        out.scrollTop = out.scrollHeight;
      }
      async function poll() {
        try {
          const res = await fetch(url, { cache: 'no-store', headers: { 'X-Wincontainer-Device': ${deviceIdJson} } });
          const data = await res.json().catch(function () { return {}; });
          if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
          const text = data.output !== undefined ? data.output : (data.Output !== undefined ? data.Output : '');
          if (typeof text === 'string' && text.startsWith('wslc error (')) {
            const lower = text.toLowerCase();
            if (lower.includes('wslc_e_container_not_found') || lower.includes('no such container') || lower.includes('no longer exists') || (lower.includes('container') && lower.includes('not found'))) {
              statusEl.textContent = 'Container removed';
              return false;
            }
            throw new Error(text);
          }
          append(text);
          statusEl.textContent = 'Polling every 3s';
        } catch (e) {
          statusEl.textContent = 'Polling every 3s';
        }
        return true;
      }
      (async function loop() {
        while (await poll()) {
          await new Promise(function (resolve) { setTimeout(resolve, ${CT_LOG_POLL_MS}); });
        }
      })();`;
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title>'
      + '<style>'
      + 'html,body{margin:0;background:#06130f;color:#a9d2b4;height:100%;font-family:\'DM Mono\',Consolas,monospace}'
      + '.bar{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#0b1929;border-bottom:1px solid #173149;color:#7890a6;font-size:11px}'
      + '#status{color:#7890a6}'
      + '#out{margin:0;padding:14px;white-space:pre-wrap;word-break:break-word;font:12px/1.65 \'DM Mono\',Consolas,monospace;height:calc(100% - 48px);overflow:auto;box-sizing:border-box}'
      + '</style></head><body><div class="bar"><strong>' + title + '</strong><span id="status">Polling every 3s</span></div><pre id="out"></pre><script>' + script + '<\/script></body></html>';
    w.document.open();
    w.document.write(html);
    w.document.close();
    l.popup = w;
    l.detached = true;
    renderLogs();
    const onClose = () => {
      if (l.popup === w) {
        l.popup = null;
        l.detached = false;
        if (l.popupTimer) {
          clearInterval(l.popupTimer);
          l.popupTimer = null;
        }
        if (ct.logs === l) renderLogs();
      }
    };
    try { w.addEventListener('beforeunload', onClose); } catch (e) { /* ignore */ }
    if (l.popupTimer) clearInterval(l.popupTimer);
    l.popupTimer = setInterval(() => {
      if (!l.popup || l.popup.closed) {
        clearInterval(l.popupTimer);
        l.popupTimer = null;
        onClose();
      }
    }, 700);
  }

  function reattachLogs() {
    const l = ct.logs;
    if (!l) return;
    if (l.popup && !l.popup.closed) {
      try { l.popup.close(); } catch (e) { /* ignore */ }
    }
    l.popup = null;
    if (l.popupTimer) {
      clearInterval(l.popupTimer);
      l.popupTimer = null;
    }
    l.detached = false;
    renderLogs();
  }

  // ---- Inspect ----

  function renderInspect() {
    const statusEl = document.getElementById('ct-inspect-status');
    const pre = document.getElementById('ct-inspect-json');
    if (statusEl) statusEl.textContent = ct.inspect.status || '';
    if (pre) pre.innerHTML = ct.inspect.json ? highlightJson(ct.inspect.json) : '';
  }

  function highlightJson(src) {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(last, m.index));
      if (m[1]) {
        if (m[2]) out += `<span class="ct-j-key">${esc(m[1])}</span>${esc(m[2])}`;
        else out += `<span class="ct-j-str">${esc(m[1])}</span>`;
      } else if (m[3]) {
        out += `<span class="ct-j-bool">${esc(m[3])}</span>`;
      } else if (m[4]) {
        out += `<span class="ct-j-num">${esc(m[4])}</span>`;
      }
      last = re.lastIndex;
    }
    out += esc(src.slice(last));
    return out;
  }

  async function loadInspect() {
    const c = currentDetailContainer();
    if (!c) return;
    const key = cid(c);
    const token = ++ct.inspect.token;
    ct.inspect.status = 'Loading...';
    renderInspect();
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(key)}/inspect`);
      if (ct.inspect.token !== token) return;
      let raw = actionOutput(data);
      let pretty = raw;
      if (typeof raw === 'string' && raw.trim()) {
        try { pretty = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { pretty = raw; }
      }
      ct.inspect.raw = raw;
      ct.inspect.json = pretty || '{}';
      ct.inspect.status = 'Ready';
      ct.inspect.loaded = true;
    } catch (e) {
      if (ct.inspect.token !== token) return;
      ct.inspect.status = `Failed: ${e.message}`;
    }
    renderInspect();
  }

  async function copyInspect() {
    const text = ct.inspect.json || '';
    try {
      await navigator.clipboard.writeText(text);
      const btn = document.getElementById('ct-inspect-copy');
      if (btn) {
        const original = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = original; }, 1500);
      }
    } catch (e) {
      toast('Copy failed', 'error');
    }
  }

  // ---- Shell ----

  function renderShell() {
    const out = document.getElementById('ct-shell-output');
    const runBtn = document.getElementById('ct-shell-run');
    if (out) {
      out.textContent = ct.shell.output;
      out.scrollTop = out.scrollHeight;
    }
    if (runBtn) runBtn.disabled = fixtureMode() || !!ct.shell.running;
  }

  async function runShellCommand() {
    if (fixtureBlocked()) return;
    const input = document.getElementById('ct-shell-command');
    const selector = document.getElementById('ct-shell-selector');
    if (!input || ct.shell.running) return;
    const command = input.value.trim();
    if (!command) return;
    const c = currentDetailContainer();
    if (!c) return;
    const shell = (selector && selector.value) || '/bin/sh';
    const st = ct.shell;
    st.output += `> [${shell}] ${command}\n`;
    input.value = '';
    st.running = true;
    renderShell();
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(cid(c))}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command, useShell: true, shell }),
      });
      const output = actionOutput(data);
      st.output += (!output || !output.trim() ? '(no output)' : output) + '\n';
    } catch (e) {
      st.output += `Error: ${e.message}\n`;
    }
    st.running = false;
    renderShell();
  }

  // ---- Files ----

  const CT_TEXT_EXTENSIONS = new Set([
    '.txt', '.conf', '.json', '.xml', '.yaml', '.yml', '.md', '.sh', '.env',
    '.log', '.cfg', '.ini', '.py', '.js', '.ts', '.html', '.css', '.go', '.cs',
    '.java', '.rs', '.rb', '.php', '.sql', '.lua', '.toml', '.lock', '.gradle',
    '.properties', '.makefile', '.dockerfile', '.bashrc', '.profile', '.gitignore',
    '.gitattributes', '.editorconfig', '.dockerignore', '.hcl', '.tf', '.proto',
    '.vim', '.ps1', '.psm1', '.psd1', '.bat', '.cmd',
  ]);
  const CT_TEXT_FILENAMES = new Set([
    'dockerfile', 'makefile', 'readme', 'license', 'changelog',
    '.dockerignore', '.editorconfig', '.gitignore', '.gitattributes',
    '.env', '.bashrc', '.profile',
  ]);

  function isTextViewableFile(name) {
    if (!name) return false;
    const base = String(name).split('/').pop();
    const dot = base.lastIndexOf('.');
    const ext = dot >= 0 ? base.slice(dot).toLowerCase() : '';
    if (ext && CT_TEXT_EXTENSIONS.has(ext)) return true;
    return CT_TEXT_FILENAMES.has(base.toLowerCase());
  }

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'";
  }

  function joinContainerPath(dir, name) {
    const trimmed = String(dir || '/').replace(/\/+$/, '');
    return (trimmed === '' ? '' : trimmed) + '/' + name;
  }

  function permissionsToNumeric(symbolic) {
    if (!symbolic) return '?';
    const trimmed = String(symbolic).trim();
    if (/^[dlcbps-][rwxstST-]{9}$/.test(trimmed)) {
      const toValue = (segment) => {
        switch (segment) {
          case 'rwx': return 7;
          case 'rw-': return 6;
          case 'r-x': return 5;
          case 'r--': return 4;
          case '-wx': return 3;
          case '-w-': return 2;
          case '--x': return 1;
          case '---': return 0;
          default: return 0;
        }
      };
      return `${toValue(trimmed.slice(1, 4))}${toValue(trimmed.slice(4, 7))}${toValue(trimmed.slice(7, 10))}`;
    }
    return trimmed;
  }

  function parseFileEntries(raw) {
    if (raw == null) return [];
    const text = String(raw);
    if (!text) return [];
    const entries = [];
    if (text.includes('\0')) {
      for (const record of text.split('\0')) {
        if (!record) continue;
        const parts = record.split('\t');
        if (parts.length < 2) continue;
        const type = parts[0];
        if (type !== 'd' && type !== 'f') continue;
        let perms = '';
        let name = '';
        if (parts.length >= 3) {
          perms = parts[1];
          name = parts.slice(2).join('\t');
        } else {
          name = parts.slice(1).join('\t');
        }
        if (!name || name === '.' || name === '..') continue;
        entries.push({ name, type: type === 'd' ? 'dir' : 'file', permissions: perms || (type === 'd' ? 'd' : '-') });
      }
    } else {
      const cleaned = text.trim();
      if (!cleaned || cleaned === '[]') return [];
      try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const name = item.name != null ? String(item.name) : '';
            if (!name.trim()) continue;
            const type = item.type === 'dir' ? 'dir' : 'file';
            entries.push({ name, type, permissions: type === 'dir' ? 'd' : '-' });
          }
        }
      } catch (e) {
        return [];
      }
    }
    entries.sort((a, b) => {
      const ad = a.type !== 'dir' ? 1 : 0;
      const bd = b.type !== 'dir' ? 1 : 0;
      if (ad !== bd) return ad - bd;
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });
    return entries;
  }

  function execOutput(data) {
    return actionOutput(data);
  }

  function renderFiles() {
    const f = ct.files;
    const listPanel = document.getElementById('ct-files-list-panel');
    const contentPanel = document.getElementById('ct-files-content-panel');
    if (!listPanel || !contentPanel) return;
    if (f.showContent) {
      listPanel.hidden = true;
      contentPanel.hidden = false;
    } else {
      listPanel.hidden = false;
      contentPanel.hidden = true;
    }
    const importBtn = document.getElementById('ct-files-import');
    const refreshBtn = document.getElementById('ct-files-refresh');
    const fixture = fixtureMode();
    if (importBtn) importBtn.disabled = fixture || !f.importEnabled;
    if (refreshBtn) refreshBtn.disabled = fixture || !f.refreshEnabled;
    const crumb = document.getElementById('ct-files-breadcrumb');
    if (crumb) {
      const segments = String(f.path || '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      const crumbs = (f.path === '/' || f.path === '' || !segments.length) ? ['/'] : ['/', ...segments];
      crumb.innerHTML = crumbs.map((seg) => `<span class="ct-crumb">${esc(seg)}</span><span class="ct-crumb-sep">/</span>`).join('');
    }
    const loadingEl = document.getElementById('ct-files-loading');
    const listEl = document.getElementById('ct-files-list');
    if (loadingEl && listEl) {
      if (f.loading) {
        loadingEl.hidden = false;
        loadingEl.textContent = f.loadingText || '';
        listEl.hidden = true;
      } else {
        loadingEl.hidden = true;
        listEl.hidden = false;
        listEl.innerHTML = f.entries.map((e, i) => {
          const perms = e.permissions || '';
          const numeric = permissionsToNumeric(perms);
          const permText = perms && numeric && numeric !== perms ? `${perms} / ${numeric}` : perms;
          const icon = e.name === '..' ? '↑' : (e.type === 'dir' ? '📁' : '📄');
          return `<div class="ct-file-row" data-ct-file-index="${i}">
            <span class="ct-file-name"><span class="ct-file-icon">${icon}</span>${esc(e.name)}</span>
            <span class="ct-file-perms">${esc(permText)}</span>
          </div>`;
        }).join('');
      }
    }
    const pre = document.getElementById('ct-file-content');
    const editor = document.getElementById('ct-file-editor');
    const binary = document.getElementById('ct-file-binary');
    const pathEl = document.getElementById('ct-file-path');
    const editBtn = document.getElementById('ct-file-edit');
    const saveBtn = document.getElementById('ct-file-save');
    const cancelBtn = document.getElementById('ct-file-cancel');
    const exportBtn = document.getElementById('ct-file-export');
    const deleteBtn = document.getElementById('ct-file-delete');
    if (pathEl) pathEl.textContent = f.viewingPath || '';
    if (editBtn) editBtn.hidden = f.isEditing;
    if (saveBtn) saveBtn.hidden = !f.isEditing;
    if (cancelBtn) cancelBtn.hidden = !f.isEditing;
    if (exportBtn) exportBtn.hidden = f.isEditing;
    if (deleteBtn) deleteBtn.hidden = f.isEditing;
    if (pre && editor && binary) {
      if (f.isEditing) {
        pre.hidden = true;
        binary.hidden = true;
        editor.hidden = false;
        editor.value = f.editContent;
      } else {
        editor.hidden = true;
        pre.hidden = !!f.isBinary;
        binary.hidden = !f.isBinary;
        pre.textContent = f.content;
      }
    }
  }

  async function loadFileList(path) {
    const c = currentDetailContainer();
    if (!c) return;
    const f = ct.files;
    const token = ++f.token;
    f.path = path || '/';
    f.loading = true;
    f.showContent = false;
    f.entries = [];
    f.loadingText = '';
    f.importEnabled = false;
    f.refreshEnabled = false;
    if (fixtureMode()) {
      f.loadingText = 'File access is read-only in Fixture Mode.';
      renderFiles();
      applyFixtureUI();
      return;
    }
    renderFiles();
    const id = cid(c);
    const quoted = shellQuote(f.path);
    const listingCommand = `for entry in ${quoted}/* ${quoted}/.[!.]* ${quoted}/..?*; do [ -e "$entry" ] || [ -L "$entry" ] || continue; p=$(stat -c %A "$entry" 2>/dev/null); if [ -d "$entry" ]; then printf 'd\\t%s\\t%s\\0' "\${p:-d}" "\${entry##*/}"; else printf 'f\\t%s\\t%s\\0' "\${p:--}" "\${entry##*/}"; fi; done`;
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(id)}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command: listingCommand, useShell: true, shell: '/bin/sh' }),
        nonBlockingSwitch: true,
      });
      if (ct.files !== f || f.token !== token || !currentDetailContainer()) return;
      const output = execOutput(data);
      const entries = [];
      if (f.path && f.path !== '/') {
        entries.push({ name: '..', type: 'dir', permissions: 'd../..' });
      }
      if (output && !output.startsWith('error')) {
        for (const entry of parseFileEntries(output)) {
          entries.push({ ...entry, permissions: entry.permissions || (entry.type === 'dir' ? 'd' : '-') });
        }
      }
      f.entries = entries;
      f.loading = false;
      f.loadingText = `${entries.length} item(s)`;
      f.importEnabled = true;
      f.refreshEnabled = true;
    } catch (e) {
      if (f.token !== token) return;
      f.loading = false;
      f.loadingText = `Failed: ${e.message}`;
      f.importEnabled = true;
      f.refreshEnabled = true;
    }
    renderFiles();
  }

  async function openFileViewer(entry) {
    if (fixtureBlocked()) return;
    const f = ct.files;
    if (!entry || entry.type === 'dir') return;
    const filePath = joinContainerPath(f.path, entry.name);
    f.viewingPath = filePath;
    const isText = isTextViewableFile(entry.name);
    f.isTextViewable = isText;
    f.isBinary = !isText;
    f.isEditing = false;
    f.content = '';
    f.editContent = '';
    f.showContent = true;
    renderFiles();
    if (!isText) return;
    const c = currentDetailContainer();
    if (!c) return;
    const token = f.token;
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(cid(c))}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command: `cat ${shellQuote(filePath)}`, useShell: true, shell: '/bin/sh' }),
        nonBlockingSwitch: true,
      });
      if (ct.files !== f || f.viewingPath !== filePath) return;
      const output = execOutput(data);
      if (/^cat:/i.test(output.trim())) throw new Error(output.trim());
      f.content = output === undefined || output === null || output === '' ? (output === '' ? '' : '(empty or error)') : output;
      f.editContent = f.content;
    } catch (e) {
      f.content = `Failed to read file: ${e.message}`;
      f.editContent = f.content;
    }
    renderFiles();
  }

  function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(text == null ? '' : String(text));
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function writeFileViaStdin(filePath, content) {
    const c = currentDetailContainer();
    if (!c) throw new Error('Container is no longer available.');
    const encoded = utf8ToBase64(content == null ? '' : content);
    const script = `printf '%s' '${encoded}' | base64 -d > ${shellQuote(filePath)}`;
    const data = await ctApi(`/api/containers/${encodeURIComponent(cid(c))}/exec`, {
      method: 'POST',
      body: JSON.stringify({ command: script, useShell: true, shell: '/bin/sh' }),
    });
    const output = execOutput(data);
    if (output && output.trim()) throw new Error(output.trim());
  }

  function onFileListClick(event) {
    if (fixtureBlocked()) return;
    const row = event.target.closest('.ct-file-row');
    if (!row) return;
    const f = ct.files;
    const idx = Number(row.dataset.ctFileIndex);
    const entry = f.entries[idx];
    if (!entry) return;
    if (entry.type === 'dir') {
      let newPath;
      if (entry.name === '..') {
        const current = String(f.path || '/').replace(/\/+$/, '');
        const last = current.lastIndexOf('/');
        newPath = last <= 0 ? '/' : current.slice(0, last);
      } else {
        newPath = joinContainerPath(f.path, entry.name);
      }
      loadFileList(newPath);
    } else {
      openFileViewer(entry);
    }
  }

  function onFileListContextMenu(event) {
    if (fixtureBlocked()) return;
    const row = event.target.closest('.ct-file-row');
    if (!row) return;
    event.preventDefault();
    const f = ct.files;
    const idx = Number(row.dataset.ctFileIndex);
    const entry = f.entries[idx];
    if (!entry) return;
    const menu = document.getElementById('ct-context-menu');
    if (!menu) return;
    const items = [];
    if (entry.type === 'file') {
      items.push({ label: 'Export', fn: () => exportFileEntry(entry) });
    }
    items.push({ label: 'Change permissions', fn: () => changePermissionsFlow(entry) });
    items.push({ label: 'Delete', fn: () => showCtErrorDialog('File delete not available via WSLC API') });
    menu.innerHTML = '';
    items.forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ct-context-item';
      btn.textContent = item.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideContextMenu();
        item.fn();
      });
      menu.appendChild(btn);
    });
    const left = Math.max(4, Math.min(event.clientX, window.innerWidth - 210));
    const top = Math.max(4, Math.min(event.clientY, window.innerHeight - (items.length * 36 + 16)));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.hidden = false;
  }

  function hideContextMenu() {
    const menu = document.getElementById('ct-context-menu');
    if (menu) menu.hidden = true;
  }

  function onFileBack() {
    const f = ct.files;
    if (f.isEditing) {
      f.editContent = f.content;
      f.isEditing = false;
    }
    f.showContent = false;
    renderFiles();
  }

  function onFileEdit() {
    if (fixtureBlocked()) return;
    const f = ct.files;
    if (f.isEditing) return;
    f.editContent = f.content;
    f.isEditing = true;
    renderFiles();
    const editor = document.getElementById('ct-file-editor');
    if (editor) setTimeout(() => editor.focus(), 0);
  }

  function onFileCancel() {
    const f = ct.files;
    f.editContent = f.content;
    f.isEditing = false;
    renderFiles();
  }

  async function onFileSave() {
    if (fixtureBlocked()) return;
    const f = ct.files;
    if (!f.viewingPath) return;
    const content = f.editContent;
    try {
      await writeFileViaStdin(f.viewingPath, content);
      f.content = content;
      f.isEditing = false;
      renderFiles();
    } catch (e) {
      await showCtErrorDialog(`Failed to save file: ${e.message}`);
    }
  }

  async function exportFilePath(filePath, fileName) {
    if (fixtureBlocked()) return;
    const c = currentDetailContainer();
    if (!c) return;
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(cid(c))}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command: `cat ${shellQuote(filePath)}`, useShell: true, shell: '/bin/sh' }),
        nonBlockingSwitch: true,
      });
      const output = execOutput(data);
      const trimmed = String(output || '').trim();
      if (isRuntimeFailureMessage(trimmed) || /^cat:/i.test(trimmed)) throw new Error(trimmed);
      const blob = new Blob([output == null ? '' : output], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || String(filePath).split('/').pop() || 'file';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      await showCtErrorDialog(`Export failed: ${e.message}`);
    }
  }

  function onFileViewerExport() {
    const f = ct.files;
    if (!f.viewingPath) return;
    exportFilePath(f.viewingPath, String(f.viewingPath).split('/').pop());
  }

  function exportFileEntry(entry) {
    const f = ct.files;
    const path = joinContainerPath(f.path, entry.name);
    exportFilePath(path, entry.name);
  }

  async function changePermissionsFlow(entry) {
    if (fixtureBlocked()) return;
    const f = ct.files;
    const filePath = joinContainerPath(f.path, entry.name);
    const currentMode = String(entry.permissions || '').trim();
    const currentText = currentMode || '(unknown)';
    const initialMode = currentMode === '-rw-r--r--' ? '644'
      : currentMode === 'drwxr-xr-x' ? '755'
      : currentMode === '-rw-------' ? '600'
      : currentMode;
    const fixed = initialMode === '644' || initialMode === '755' || initialMode === '600';
    const preset = fixed ? initialMode : 'custom';
    const html = `<p>Set permissions for '${esc(entry.name)}'</p>
      <div class="ct-dialog-current">Current: ${esc(currentText)}</div>
      <div class="ct-field"><label for="ct-perm-preset">Preset</label><select id="ct-perm-preset">
        <option value="644"${preset === '644' ? ' selected' : ''}>Read/write for owner, read-only for others (644)</option>
        <option value="755"${preset === '755' ? ' selected' : ''}>Read/write/execute for owner, read/execute for others (755)</option>
        <option value="600"${preset === '600' ? ' selected' : ''}>Read/write for owner, no access for others (600)</option>
        <option value="custom"${preset === 'custom' ? ' selected' : ''}>Custom</option>
      </select></div>
      <div class="ct-field"><label for="ct-perm-mode">Mode (octal)</label><input type="text" id="ct-perm-mode" placeholder="e.g. 755" value="${esc(fixed ? initialMode : currentMode)}"${preset === 'custom' ? '' : ' disabled'}></div>
      <p class="ct-dialog-note">Use a classic octal mode such as 644, 755, 600, or 777.</p>`;
    const promise = showCtDialog({
      title: 'Change permissions',
      html,
      buttons: [
        { label: 'Apply', value: 'apply', primary: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    });
    const presetEl = document.getElementById('ct-perm-preset');
    const modeEl = document.getElementById('ct-perm-mode');
    if (presetEl && modeEl) {
      presetEl.addEventListener('change', () => {
        if (presetEl.value === 'custom') {
          modeEl.disabled = false;
          modeEl.focus();
        } else {
          modeEl.disabled = true;
          modeEl.value = presetEl.value;
        }
      });
    }
    const choice = await promise;
    if (choice !== 'apply') return;
    const mode = modeEl ? modeEl.value.trim() : '';
    if (!mode) {
      await showCtErrorDialog('Please enter a permission mode.');
      return;
    }
    const c = currentDetailContainer();
    if (!c) return;
    try {
      const data = await ctApi(`/api/containers/${encodeURIComponent(cid(c))}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command: `chmod ${mode} ${shellQuote(filePath)}`, useShell: true, shell: '/bin/sh' }),
      });
      const output = execOutput(data);
      if (output && output.trim()) throw new Error(output.trim());
      await loadFileList(f.path);
    } catch (e) {
      await showCtErrorDialog(`Failed to change permissions: ${e.message}`);
    }
  }

  async function onImportFile(event) {
    if (fixtureBlocked()) return;
    const input = event.target;
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const content = await file.text();
      const f = ct.files;
      const destPath = joinContainerPath(f.path, file.name);
      await writeFileViaStdin(destPath, content);
      await loadFileList(f.path);
    } catch (e) {
      await showCtErrorDialog(`Import failed: ${e.message}`);
    } finally {
      input.value = '';
    }
  }

  // ---- Dialogs ----

  let activeDialogCancel = null;

  function closeCtDialog() {
    const cancel = activeDialogCancel;
    activeDialogCancel = null;
    if (cancel) cancel();
  }

  function showCtDialog(opts) {
    return new Promise((resolve) => {
      const dlg = document.getElementById('ct-dialog');
      const title = document.getElementById('ct-dialog-title');
      const content = document.getElementById('ct-dialog-content');
      const actions = document.getElementById('ct-dialog-actions');
      if (!dlg || !title || !content || !actions) {
        resolve(null);
        return;
      }
      if (activeDialogCancel) activeDialogCancel();
      title.textContent = opts.title || '';
      content.innerHTML = `<div class="dialog-device-target" role="note">Active Device: ${escHtml(activeDeviceLabelSafe())}</div>` + (opts.html || '');
      actions.innerHTML = '';
      let resolved = false;
      const done = (value) => {
        if (resolved) return;
        resolved = true;
        if (activeDialogCancel === cancel) activeDialogCancel = null;
        else activeDialogCancel = null;
        dlg.removeEventListener('cancel', onCancel);
        try { dlg.close(); } catch (e) { /* ignore */ }
        resolve(value);
      };
      const cancel = () => done(null);
      const onCancel = (e) => {
        e.preventDefault();
        done(null);
      };
      activeDialogCancel = cancel;
      (opts.buttons || [{ label: 'OK', value: 'ok', primary: true }]).forEach((button) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = button.primary ? 'primary-button' : 'secondary-button';
        btn.textContent = button.label;
        btn.addEventListener('click', () => done(button.value !== undefined ? button.value : button.label));
        actions.appendChild(btn);
      });
      dlg.addEventListener('cancel', onCancel);
      if (dlg.open) {
        try { dlg.close(); } catch (e) { /* ignore */ }
      }
      dlg.showModal();
      const focusEl = content.querySelector('input,select,textarea');
      if (focusEl) setTimeout(() => focusEl.focus(), 0);
    });
  }

  function showCtErrorDialog(message, title) {
    return showCtDialog({
      title: title || 'Error',
      html: `<p>${esc(message)}</p>`,
      buttons: [{ label: 'OK', value: 'ok', primary: true }],
    });
  }

  function escHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
  }

  function copyText(value) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;
    navigator.clipboard.writeText(String(value == null ? '' : value)).catch(() => { /* ignore */ });
  }

  // ---- Events ----

  function onViewClick(event) {
    const copyBtn = event.target.closest('[data-ct-copy]');
    if (copyBtn) {
      event.preventDefault();
      event.stopPropagation();
      copyText(copyBtn.dataset.ctCopy || '');
      return;
    }
    const rowAct = event.target.closest('[data-ct-row-action]');
    if (rowAct) {
      event.preventDefault();
      event.stopPropagation();
      handleRowAction(rowAct.dataset.ctRowAction, rowAct.dataset.ctId);
      return;
    }
    const groupAct = event.target.closest('[data-ct-group-action]');
    if (groupAct) {
      event.preventDefault();
      event.stopPropagation();
      handleGroupAction(groupAct.dataset.ctGroupAction, groupAct.dataset.ctProject);
      return;
    }
    const tab = event.target.closest('[data-ct-tab]');
    if (tab) {
      selectDetailTab(tab.dataset.ctTab);
      return;
    }
    const groupHeader = event.target.closest('[data-ct-group-toggle]');
    if (groupHeader) {
      const project = groupHeader.dataset.ctGroupToggle;
      if (ct.expanded.has(project)) ct.expanded.delete(project);
      else ct.expanded.add(project);
      renderCtList();
      return;
    }
    if (event.target.closest('button, a')) return;
    const row = event.target.closest('[data-ct-open]');
    if (row) {
      openContainerDetail(row.dataset.ctOpen);
      return;
    }
  }

  function bind(id, eventName, handler) {
    const el = document.getElementById(id);
    if (el) el.addEventListener(eventName, handler);
  }

  function init() {
    const view = document.getElementById('view-containers');
    if (!view) return;

    bind('ct-refresh', 'click', () => { refreshContainers(true); refreshRuntimeStats(); });
    bind('ct-back', 'click', closeDetail);
    bind('ct-detail-start', 'click', () => runDetailAction('start'));
    bind('ct-detail-stop', 'click', () => runDetailAction('stop'));
    bind('ct-detail-delete', 'click', () => runDetailAction('delete'));
    bind('ct-action-error-close', 'click', clearActionError);
    bind('ct-access-toggle', 'change', onAccessToggle);
    view.addEventListener('click', onViewClick);

    bind('ct-files-import', 'click', () => {
      const input = document.getElementById('ct-files-import-input');
      if (!input) return;
      input.value = '';
      input.click();
    });
    bind('ct-files-import-input', 'change', onImportFile);
    bind('ct-files-refresh', 'click', () => loadFileList(ct.files.path));
    bind('ct-files-list', 'click', onFileListClick);
    bind('ct-files-list', 'contextmenu', onFileListContextMenu);
    bind('ct-file-back', 'click', onFileBack);
    bind('ct-file-edit', 'click', onFileEdit);
    bind('ct-file-save', 'click', onFileSave);
    bind('ct-file-cancel', 'click', onFileCancel);
    bind('ct-file-export', 'click', onFileViewerExport);
    bind('ct-file-delete', 'click', () => showCtErrorDialog('File delete not available via WSLC API'));
    bind('ct-file-editor', 'input', (e) => { ct.files.editContent = e.target.value; });

    bind('ct-shell-form', 'submit', (e) => {
      e.preventDefault();
      runShellCommand();
    });
    bind('ct-shell-clear', 'click', () => {
      ct.shell.output = '';
      renderShell();
    });

    bind('ct-logs-retry', 'click', retryLogs);
    bind('ct-logs-popout', 'click', popOutLogs);
    bind('ct-logs-reattach', 'click', reattachLogs);

    bind('ct-inspect-refresh', 'click', loadInspect);
    bind('ct-inspect-copy', 'click', copyInspect);

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#ct-context-menu')) hideContextMenu();
    });
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('#ct-files-list')) hideContextMenu();
    });
    window.addEventListener('resize', hideContextMenu);
    window.addEventListener('scroll', hideContextMenu, true);

    window.renderContainersTab = () => {
      if (state.offline) ct.containers = [];
      syncFromSnapshot();
      renderCtList();
      updateDetailFromList();
    };
    window.onConsoleViewChange = onViewChange;

    if (state.snapshot) {
      syncFromSnapshot();
      renderCtList();
    }
    if (view.classList.contains('active')) onViewChange('containers');
  }

  function closeLogsPopup() {
    const l = ct.logs;
    if (l && l.popup && !l.popup.closed) {
      try { l.popup.close(); } catch (e) { /* ignore */ }
    }
    if (l) l.popup = null;
  }

  function resetAccessState() {
    return { status: '', allow: false, endpoints: [], canChange: false, running: false, loading: false, info: null, requestToken: ct.access.requestToken + 1 };
  }

  function suspend() {
    stopPolling();
    closeCtDialog();
    closeLogsPopup();
    stopLogsSession();
    if (ct.selectedId || ct.selectedName) {
      ct.selectedId = null;
      ct.selectedName = null;
      ct.detailLastContainer = null;
      const listView = document.getElementById('ct-list-view');
      const detailView = document.getElementById('ct-detail-view');
      if (detailView) detailView.hidden = true;
      if (listView) listView.hidden = false;
    }
  }

  function clear() {
    ct.epoch += 1;
    ct.refreshInFlight = false;
    ct.containers = [];
    ct.expanded = new Set();
    ct.projectNames = {};
    ct.busyContainers = new Set();
    ct.busyGroups = new Set();
    ct.selectedId = null;
    ct.selectedName = null;
    ct.detailLastContainer = null;
    ct.detailBusy = false;
    ct.actionError = '';
    ct.statsText = 'Stats unavailable';
    ct.lastRefreshText = '';
    ct.logsRun += 1;
    ct.logs = null;
    ct.access = resetAccessState();
    ct.inspect = { json: '', raw: '', status: '', loaded: false, token: ct.inspect.token + 1 };
    ct.shell = { output: '', running: false };
    ct.files = initialFilesState();
    const list = document.getElementById('ct-list');
    if (list) list.innerHTML = '';
    const listDevice = document.getElementById('ct-list-active-device');
    if (listDevice) listDevice.textContent = '';
    const stats = document.getElementById('ct-runtime-stats');
    if (stats) stats.textContent = 'Stats unavailable';
    const last = document.getElementById('ct-last-refresh');
    if (last) last.textContent = '';
    const listView = document.getElementById('ct-list-view');
    const detailView = document.getElementById('ct-detail-view');
    if (detailView) detailView.hidden = true;
    if (listView) listView.hidden = false;
    const detailName = document.getElementById('ct-detail-name');
    if (detailName) detailName.textContent = '';
    const detailStatus = document.getElementById('ct-detail-status');
    if (detailStatus) { detailStatus.textContent = ''; detailStatus.className = 'ct-status-badge'; }
    ['ct-detail-start', 'ct-detail-stop', 'ct-detail-delete', 'ct-access-toggle'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    });
    const logs = document.getElementById('ct-logs-text');
    if (logs) logs.textContent = '';
    const inspect = document.getElementById('ct-inspect-json');
    if (inspect) inspect.textContent = '';
    renderLogs();
    renderInspect();
    renderAccessState();
    renderShell();
    renderFiles();
  }

  if (typeof registerConsoleLifecycle === 'function') {
    registerConsoleLifecycle({ suspend, clear });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
