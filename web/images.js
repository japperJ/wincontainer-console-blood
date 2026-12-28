(function () {
  'use strict';

  function fixtureMode() { return typeof isFixtureMode === 'function' && isFixtureMode(); }
  function fixtureBlocked() { if (!fixtureMode()) return false; if (typeof guardFixtureMutation === 'function') return guardFixtureMutation(); return true; }
  function applyFixtureUI() { if (typeof applyFixtureModeUI === 'function') applyFixtureModeUI(); }
  function remoteDevice() { return typeof isRemoteActiveDevice === 'function' && isRemoteActiveDevice(); }
  function deviceLocalNotice() { return typeof DEVICE_LOCAL_NOTICE === 'string' ? DEVICE_LOCAL_NOTICE : 'Not available on a Remote Device in this version'; }
  function deviceLocalBlocked() { if (!remoteDevice()) return false; if (typeof guardDeviceLocalAction === 'function') return guardDeviceLocalAction(); return true; }
  function applyImagesDeviceLocalUI(remote) {
    const isRemote = remote !== undefined ? !!remote : remoteDevice();
    const fixture = fixtureMode();
    ['im-device-local-notice', 'im-detail-device-local-notice', 'im-build-device-local-notice'].forEach((id) => {
      const notice = document.getElementById(id);
      if (notice) notice.hidden = !isRemote;
    });
    const buildBtn = document.getElementById('im-build-open');
    if (buildBtn) buildBtn.disabled = fixture || isRemote;
    document.querySelectorAll('#im-list [data-im-update]').forEach((btn) => { btn.disabled = fixture || isRemote; });
    const detailUpdate = document.getElementById('im-detail-update');
    if (detailUpdate) detailUpdate.disabled = fixture || isRemote;
    const detailDelete = document.getElementById('im-detail-delete');
    if (detailDelete) detailDelete.disabled = fixture;
    renderDialogActiveDevice('im-folder-active-device');
    updateBuildControls();
  }
  window.applyImagesDeviceLocalUI = applyImagesDeviceLocalUI;

  function activeDeviceLabelSafe() {
    return typeof activeDeviceName === 'function' ? activeDeviceName() : 'This PC';
  }

  function renderDialogActiveDevice(id) {
    const el = document.getElementById(id);
    if (el) el.textContent = `Active Device: ${activeDeviceLabelSafe()}`;
  }

  const IM_POLL_MS = 10000;
  const IM_BUILD_POLL_MS = 500;
  const IM_POLICY_GUIDANCE = 'The image build was blocked by WSLC registry policy. Add the base image registry to WSLContainerRegistryAllowlist or use an allowlisted base image.';
  const IM_TIMEOUT_GUIDANCE = 'The image build timed out after 30 minutes and was stopped.';
  const IM_TRUNCATED_NOTICE = '(output truncated to the last 256 KiB)';

  const im = {
    images: [],
    loaded: false,
    error: null,
    refreshInFlight: false,
    epoch: 0,
    busy: false,
    pollTimer: null,
    detail: { open: false, token: 0, inspectJson: '', layers: [], layersCountText: '' },
    selected: null,
  };

  const build = {
    building: false,
    cancelling: false,
    timer: null,
    pollToken: 0,
    tag: '',
    argsValues: [],
    progressText: '',
    outcome: null,
    hasResult: false,
  };

  const folder = { path: '', parent: null, dirs: [], token: 0, loading: false };

  function imApi(url, options) {
    const base = (typeof API_BASE !== 'undefined') ? API_BASE : '';
    return fetchJson(base + url, options || {});
  }

  function outputOf(data) {
    if (!data) return '';
    if (typeof data === 'string') return data;
    const v = data.output !== undefined ? data.output : data.Output;
    return v == null ? '' : String(v);
  }

  function startsWithCI(text, prefix) {
    return String(text || '').toLowerCase().startsWith(String(prefix || '').toLowerCase());
  }

  function normalizeImage(row) {
    const repository = row.Repository != null && String(row.Repository) !== '' ? String(row.Repository) : '(none)';
    const tag = row.Tag != null && String(row.Tag) !== '' ? String(row.Tag) : '(none)';
    const id = String(row.ID || row.Id || '');
    const createdAt = row.CreatedAt != null && String(row.CreatedAt) !== '' ? String(row.CreatedAt) : '(unknown)';
    const size = row.Size != null && String(row.Size) !== '' ? String(row.Size) : '(unknown)';
    return {
      Repository: repository,
      Tag: tag,
      ID: id,
      CreatedAt: createdAt,
      Size: size,
      InUse: !!row.InUse,
      FullTag: row.FullTag || `${repository}:${tag}`,
    };
  }

  function setStatus(text) {
    const el = document.getElementById('im-status');
    if (el) el.textContent = text || '';
  }

  function countStatus() {
    return `${im.images.length} image(s)`;
  }

  // ---- list loading ----

  function mergeImages(list) {
    im.images = (Array.isArray(list) ? list : []).map(normalizeImage);
    im.loaded = true;
    im.error = null;
  }

  async function loadImages(quiet) {
    if (im.refreshInFlight) return;
    const epoch = im.epoch;
    im.refreshInFlight = true;
    if (!quiet) setStatus('Loading images...');
    try {
      const data = await imApi('/api/images/list');
      if (epoch !== im.epoch) return;
      mergeImages(data.images || []);
      if (!quiet) setStatus(countStatus());
      if (im.detail.open && im.selected) {
        const refreshed = im.images.find((x) => x.ID === im.selected.ID);
        if (refreshed) im.selected = refreshed;
      }
      renderList();
      renderDetailHeader();
    } catch (e) {
      if (epoch !== im.epoch || isCancelledError(e)) return;
      im.error = e.message;
      im.loaded = true;
      if (isOfflineError(e) || (typeof state !== 'undefined' && state.offline)) im.images = [];
      setStatus(im.images.length ? countStatus() : 'Unavailable');
      renderList();
      renderDetailHeader();
      if (!quiet && !isOfflineError(e)) toast(e.message, 'error');
    } finally {
      if (epoch === im.epoch) im.refreshInFlight = false;
    }
  }

  function startPolling() {
    if (im.pollTimer) return;
    im.pollTimer = setInterval(() => {
      const view = document.getElementById('view-images');
      if (view && view.classList.contains('active')) loadImages(true);
    }, IM_POLL_MS);
  }

  function stopPolling() {
    if (im.pollTimer) {
      clearInterval(im.pollTimer);
      im.pollTimer = null;
    }
  }

  // ---- list rendering ----

  function renderList() {
    const list = document.getElementById('im-list');
    if (!list) return;
    if (!im.images.length) {
      let message = im.loaded ? 'No images found.' : 'Loading images...';
      if (typeof state !== 'undefined' && state.offline) message = emptyStateText('No images found.');
      else if (im.error) message = `Images unavailable: ${im.error}`;
      list.innerHTML = `<div class="im-empty">${esc(message)}</div>`;
    } else {
      list.innerHTML = im.images.map((img) => {
        const dot = img.InUse
          ? '<span class="im-use-dot" title="In use by a container" aria-label="In use by a container"></span>'
          : '';
        return `<div class="im-row" data-im-open="${esc(img.ID)}" role="button" tabindex="0">
          <span class="im-col-dot">${dot}</span>
          <span class="im-name"><strong>${esc(img.Repository)}</strong><small>${esc(img.Tag)}</small></span>
          <span class="im-cell im-id">${esc(img.ID)}</span>
          <span class="im-cell im-created">${esc(img.CreatedAt)}</span>
          <span class="im-cell im-size">${esc(img.Size)}</span>
          <span class="im-row-actions"><button class="im-row-btn" type="button" data-im-delete="${esc(img.ID)}" aria-label="Delete image">Delete</button></span>
          <span class="im-row-actions"><button class="im-row-btn" type="button" data-im-update="${esc(img.ID)}" aria-label="Update image">Update</button></span>
        </div>`;
      }).join('');
    }
    applyFixtureUI();
    renderVisibility();
  }

  function renderVisibility() {
    const listPanel = document.getElementById('im-list-panel');
    const detailPanel = document.getElementById('im-detail-panel');
    if (listPanel) listPanel.hidden = !!im.detail.open;
    if (detailPanel) detailPanel.hidden = !im.detail.open;
  }

  // ---- detail ----

  function renderDetailHeader() {
    const title = document.getElementById('im-detail-title');
    const deviceEl = document.getElementById('im-detail-active-device');
    if (deviceEl) deviceEl.textContent = `Active Device: ${activeDeviceLabelSafe()}`;
    if (!title) return;
    title.textContent = im.selected ? (im.selected.FullTag || im.selected.ID) : '';
  }

  function extractLayers(jsonText) {
    const layers = [];
    let root;
    try { root = JSON.parse(jsonText); } catch (e) { return layers; }
    if (Array.isArray(root)) root = root[0];
    if (!root || typeof root !== 'object') return layers;
    const history = root.History;
    if (!Array.isArray(history)) return layers;
    for (const item of history) {
      if (!item || typeof item !== 'object') continue;
      layers.push({
        Size: formatHistorySize(item.Size),
        CreatedSince: item.CreatedSince || item.Created || '',
        CreatedBy: item.CreatedBy || item.Comment || '',
      });
    }
    return layers;
  }

  function formatHistorySize(value) {
    if (value == null || value === '') return '';
    if (typeof value === 'number' && isFinite(value)) {
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let v = value;
      let i = 0;
      while (Math.abs(v) >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return i === 0 ? `${value} B` : `${v.toFixed(1)} ${units[i]}`;
    }
    return String(value);
  }

  function renderDetail() {
    renderDetailHeader();
    const pre = document.getElementById('im-inspect-json');
    if (pre) pre.textContent = im.detail.inspectJson || '';
    const layersBlock = document.getElementById('im-layers-block');
    const layersCount = document.getElementById('im-layers-count');
    const layersEl = document.getElementById('im-layers');
    const layers = im.detail.layers || [];
    if (layersBlock && layersCount && layersEl) {
      if (!layers.length) {
        layersBlock.hidden = true;
        layersCount.textContent = '';
        layersEl.innerHTML = '';
      } else {
        layersBlock.hidden = false;
        layersCount.textContent = im.detail.layersCountText || `${layers.length} layer(s)`;
        layersEl.innerHTML = layers.map((l) => `<div class="im-layer">
          <span class="im-layer-size">${esc(l.Size)}</span>
          <span class="im-layer-since">${esc(l.CreatedSince)}</span>
          <span class="im-layer-by">${esc(l.CreatedBy)}</span>
        </div>`).join('');
      }
    }
    applyFixtureUI();
  }

  async function loadInspect(img) {
    const token = ++im.detail.token;
    setStatus(`Loading details for ${img.ID}...`);
    try {
      const data = await imApi(`/api/images/${encodeURIComponent(img.ID)}/inspect`);
      if (im.detail.token !== token || !im.selected || im.selected.ID !== img.ID) return;
      const raw = outputOf(data);
      im.detail.inspectJson = raw.trim() ? raw : JSON.stringify({ info: 'Inspect returned no data for this image' }, null, 2);
      im.detail.layers = extractLayers(im.detail.inspectJson);
      im.detail.layersCountText = im.detail.layers.length ? `${im.detail.layers.length} layer(s)` : '';
      setStatus(im.selected.FullTag || img.ID);
    } catch (e) {
      if (im.detail.token !== token || !im.selected || im.selected.ID !== img.ID) return;
      im.detail.inspectJson = JSON.stringify({ error: `Inspect unavailable: ${e.message}` }, null, 2);
      im.detail.layers = [];
      im.detail.layersCountText = '';
      setStatus(`Inspect unavailable for ${img.ID}`);
    }
    renderDetail();
  }

  function openDetail(img) {
    im.selected = img;
    im.detail.open = true;
    im.detail.inspectJson = '';
    im.detail.layers = [];
    im.detail.layersCountText = '';
    renderDetail();
    renderVisibility();
    loadInspect(img);
  }

  function closeDetail() {
    im.detail.open = false;
    im.detail.token += 1;
    im.selected = null;
    im.detail.inspectJson = '';
    im.detail.layers = [];
    im.detail.layersCountText = '';
    setStatus(countStatus());
    renderVisibility();
    renderList();
  }

  // ---- dialogs ----

  let activeImDialogCancel = null;

  function closeImDialog() {
    const cancel = activeImDialogCancel;
    activeImDialogCancel = null;
    if (cancel) cancel();
  }

  function showImDialog(opts) {
    return new Promise((resolve) => {
      const dlg = document.getElementById('im-dialog');
      const title = document.getElementById('im-dialog-title');
      const content = document.getElementById('im-dialog-content');
      const actions = document.getElementById('im-dialog-actions');
      if (!dlg || !title || !content || !actions) { resolve(null); return; }
      if (activeImDialogCancel) activeImDialogCancel();
      title.textContent = opts.title || '';
      content.innerHTML = `<div class="dialog-device-target" role="note">Active Device: ${esc(activeDeviceLabelSafe())}</div>` + (opts.html || '');
      actions.innerHTML = '';
      let resolved = false;
      const done = (value) => {
        if (resolved) return;
        resolved = true;
        if (activeImDialogCancel === cancel) activeImDialogCancel = null;
        dlg.removeEventListener('cancel', onCancel);
        try { dlg.close(); } catch (e) { /* ignore */ }
        resolve(value);
      };
      const cancel = () => done(null);
      const onCancel = (event) => { event.preventDefault(); done(null); };
      activeImDialogCancel = cancel;
      const buttons = opts.buttons || [{ label: 'OK', value: 'ok', primary: true }];
      buttons.forEach((b) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = b.primary ? 'primary-button' : 'secondary-button';
        btn.textContent = b.label;
        btn.addEventListener('click', () => done(b.value !== undefined ? b.value : b.label));
        actions.appendChild(btn);
      });
      dlg.addEventListener('cancel', onCancel);
      if (dlg.open) { try { dlg.close(); } catch (e) { /* ignore */ } }
      dlg.showModal();
      const focusEl = actions.querySelector('button');
      if (focusEl) setTimeout(() => focusEl.focus(), 0);
    });
  }

  // ---- delete ----

  async function deleteFlow(img) {
    if (fixtureBlocked()) return;
    if (!img) return;
    if (img.InUse) {
      await showImDialog({
        title: 'Image in use',
        html: `<p>'${esc(img.FullTag)}' is currently used by one or more containers. Stop and remove those containers first.</p>`,
        buttons: [{ label: 'OK', value: 'ok', primary: true }],
      });
      return;
    }
    const choice = await showImDialog({
      title: 'Delete image',
      html: `<p>Remove image '${esc(img.FullTag)}'?</p>`,
      buttons: [
        { label: 'Delete', value: 'delete', primary: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    });
    if (choice !== 'delete') return;
    try {
      const data = await imApi(`/api/images/${encodeURIComponent(img.ID)}`, { method: 'DELETE' });
      const out = outputOf(data);
      if (out && (startsWithCI(out, 'error') || startsWithCI(out, 'wslc error'))) throw new Error(out);
      if (typeof addActivity === 'function') addActivity(`Removed image ${img.FullTag}`);
      await loadImages(false);
    } catch (e) {
      await showImDialog({
        title: 'Delete failed',
        html: `<p>${esc(e.message)}</p>`,
        buttons: [{ label: 'OK', value: 'ok', primary: true }],
      });
    }
  }

  // ---- update / recreate ----

  async function updateFlow(img) {
    if (fixtureBlocked()) return;
    if (!img) return;
    const choice = await showImDialog({
      title: 'Update image',
      html: `<p>Pull the latest version of '${esc(img.FullTag)}'? Containers using this image may need to be recreated to use the new version.</p>`,
      buttons: [
        { label: 'Update', value: 'update', primary: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    });
    if (choice !== 'update') return;
    if (im.busy) return;
    im.busy = true;
    setStatus(`Pulling latest version of ${img.FullTag}...`);
    try {
      const data = await imApi('/api/images/pull', { method: 'POST', body: JSON.stringify({ image: img.FullTag }) });
      const out = outputOf(data);
      if (out && (startsWithCI(out, 'wslc error') || startsWithCI(out, 'error'))) throw new Error(out);
      if (typeof addActivity === 'function') addActivity(`Updated image ${img.FullTag}`);
      im.busy = false;
      await loadImages(false);
      const refreshed = im.images.find((x) => x.ID === img.ID) || img;
      if (refreshed.InUse) {
        const recreate = await showImDialog({
          title: 'Recreate containers?',
          html: `<p>'${esc(refreshed.FullTag)}' has been updated. It is used by running containers. Recreate them now? Stopped containers will be recreated too. The original name, ports, and volume mounts are preserved.</p>`,
          buttons: [
            { label: 'Recreate', value: 'recreate', primary: true },
            { label: 'Later', value: 'later' },
          ],
        });
        if (recreate === 'recreate') await recreateForImage(refreshed);
      }
    } catch (e) {
      im.busy = false;
      setStatus(countStatus());
      const localOnly = typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e);
      await showImDialog({
        title: localOnly ? 'Update unavailable' : 'Update failed',
        html: `<p>${esc(localOnly ? deviceLocalNotice() : e.message)}</p>`,
        buttons: [{ label: 'OK', value: 'ok', primary: true }],
      });
    }
  }

  async function recreateForImage(img) {
    if (fixtureBlocked()) return;
    if (deviceLocalBlocked()) return;
    if (!img) return;
    im.busy = true;
    setStatus(`Recreating containers using ${img.FullTag}...`);
    try {
      const res = await imApi('/api/images/recreate', { method: 'POST', body: JSON.stringify({ fullTag: img.FullTag }) });
      const results = Array.isArray(res.results) ? res.results : [];
      for (const r of results) {
        if (typeof addActivity === 'function') addActivity(r.message || (r.success ? `Recreated ${r.name}` : `Failed to recreate ${r.name}`), r.success ? 'action' : 'error');
      }
      const failed = results.filter((r) => !r.success);
      if (failed.length) toast(`${failed.length} container(s) failed to recreate`, 'error');
    } catch (e) {
      const localOnly = typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e);
      im.busy = false;
      await loadImages(false);
      await showImDialog({
        title: localOnly ? 'Recreate unavailable' : 'Recreate failed',
        html: `<p>${esc(localOnly ? deviceLocalNotice() : e.message)}</p>`,
        buttons: [{ label: 'OK', value: 'ok', primary: true }],
      });
      return;
    }
    im.busy = false;
    await loadImages(false);
  }

  // ---- build dialog ----

  function buildEls() {
    return {
      dialog: document.getElementById('im-build-dialog'),
      context: document.getElementById('im-build-context'),
      browse: document.getElementById('im-build-browse'),
      dockerfile: document.getElementById('im-build-dockerfile'),
      tag: document.getElementById('im-build-tag'),
      args: document.getElementById('im-build-args'),
      target: document.getElementById('im-build-target'),
      labels: document.getElementById('im-build-labels'),
      noCache: document.getElementById('im-build-nocache'),
      pull: document.getElementById('im-build-pull'),
      progressWrap: document.getElementById('im-build-progress-wrap'),
      progressText: document.getElementById('im-build-progress-text'),
      cancel: document.getElementById('im-build-cancel'),
      status: document.getElementById('im-build-status'),
      statusTitle: document.getElementById('im-build-status-title'),
      statusMessage: document.getElementById('im-build-status-message'),
      output: document.getElementById('im-build-output'),
      submit: document.getElementById('im-build-submit'),
      close: document.getElementById('im-build-close'),
    };
  }

  function updateBuildControls() {
    const els = buildEls();
    if (!els.dialog) return;
    const disabled = build.building || fixtureMode() || remoteDevice();
    [els.context, els.browse, els.dockerfile, els.tag, els.args, els.target, els.labels, els.noCache, els.pull, els.submit].forEach((el) => {
      if (el) el.disabled = disabled;
    });
    if (els.close) els.close.disabled = fixtureMode();
    if (els.progressWrap) els.progressWrap.hidden = !build.building;
    if (els.cancel) {
      els.cancel.hidden = !build.building;
      els.cancel.disabled = build.cancelling || fixtureMode() || remoteDevice();
    }
    if (els.progressText) {
      els.progressText.textContent = build.cancelling ? 'Cancelling image build...' : (build.progressText || '');
    }
    updateBackgroundBuildIndicator();
  }

  function updateBackgroundBuildIndicator() {
    const box = document.getElementById('background-build-indicator');
    if (!box) return;
    const dialog = document.getElementById('im-build-dialog');
    const dialogOpen = !!(dialog && dialog.open);
    const running = build.building && !dialogOpen;
    const outcome = (!build.building && !dialogOpen && build.outcome) ? build.outcome : null;
    const show = running || !!outcome;
    box.hidden = !show;
    box.classList.toggle('running', running);
    box.classList.toggle('success', !!outcome && outcome.kind === 'success');
    box.classList.toggle('error', !!outcome && outcome.kind === 'error');
    const text = document.getElementById('background-build-indicator-text');
    if (text) {
      if (running) text.textContent = build.cancelling ? `Cancelling image build ${build.tag}...` : (build.progressText || `Building image ${build.tag}...`);
      else if (outcome) text.textContent = outcome.text;
      else text.textContent = '';
    }
    const openBtn = document.getElementById('background-build-open');
    if (openBtn) openBtn.hidden = !show;
    const dismissBtn = document.getElementById('background-build-dismiss');
    if (dismissBtn) dismissBtn.hidden = !outcome;
  }

  function recordBuildOutcome(kind, text) {
    build.hasResult = true;
    build.outcome = { kind, text };
    updateBackgroundBuildIndicator();
  }

  function showBuildStatus(kind, title, message) {
    const els = buildEls();
    if (!els.status) return;
    els.status.className = `im-infobar ${kind || 'info'}`;
    els.status.hidden = false;
    if (els.statusTitle) els.statusTitle.textContent = title || '';
    if (els.statusMessage) els.statusMessage.textContent = message || '';
  }

  function hideBuildStatus() {
    const els = buildEls();
    if (els.status) els.status.hidden = true;
  }

  function showBuildOutput(text) {
    const els = buildEls();
    if (!els.output) return;
    els.output.hidden = !text;
    els.output.textContent = text || '';
    if (text) els.output.scrollTop = 0;
  }

  function openBuildDialog() {
    if (fixtureBlocked()) return;
    if (deviceLocalBlocked()) return;
    const els = buildEls();
    if (!els.dialog) return;
    renderDialogActiveDevice('im-build-active-device');
    if (build.building || build.hasResult) {
      build.outcome = null;
      if (!els.dialog.open) els.dialog.showModal();
      updateBuildControls();
      return;
    }
    if (els.context) els.context.value = '';
    if (els.dockerfile) els.dockerfile.value = '';
    if (els.tag) els.tag.value = '';
    if (els.args) els.args.value = '';
    if (els.target) els.target.value = '';
    if (els.labels) els.labels.value = '';
    if (els.noCache) els.noCache.checked = false;
    if (els.pull) els.pull.checked = false;
    build.building = false;
    build.cancelling = false;
    build.pollToken += 1;
    build.argsValues = [];
    build.tag = '';
    build.progressText = '';
    build.outcome = null;
    build.hasResult = false;
    hideBuildStatus();
    showBuildOutput('');
    if (!els.dialog.open) els.dialog.showModal();
    updateBuildControls();
  }

  function closeBuildDialog() {
    const els = buildEls();
    if (els.dialog && els.dialog.open) els.dialog.close();
    if (!build.building) {
      build.hasResult = false;
      build.outcome = null;
    }
    updateBackgroundBuildIndicator();
  }

  function readBuildForm() {
    const els = buildEls();
    return {
      contextPath: els.context ? els.context.value : '',
      dockerfile: els.dockerfile ? els.dockerfile.value : '',
      tag: els.tag ? els.tag.value : '',
      buildArguments: els.args ? els.args.value : '',
      target: els.target ? els.target.value : '',
      labels: els.labels ? els.labels.value : '',
      noCache: !!(els.noCache && els.noCache.checked),
      pull: !!(els.pull && els.pull.checked),
    };
  }

  function parseKeyValueLines(text, itemName) {
    if (!text || !String(text).trim()) return { map: null, error: null };
    const map = {};
    const lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trim();
      if (!line.length) continue;
      const eq = line.indexOf('=');
      if (eq < 0) return { map: null, error: `${itemName} line ${index + 1} must use KEY=VALUE.` };
      const key = line.slice(0, eq).trim();
      if (!key.length) return { map: null, error: `${itemName} line ${index + 1} must have a name before '='.` };
      if (Object.prototype.hasOwnProperty.call(map, key)) return { map: null, error: `${itemName} '${key}' is listed more than once.` };
      map[key] = line.slice(eq + 1).trim();
    }
    return { map: Object.keys(map).length ? map : null, error: null };
  }

  function parseBuildForm(raw) {
    const tag = String(raw.tag || '').trim();
    if (!tag.length) return { request: null, error: 'Enter an image tag.' };
    const contextPath = String(raw.contextPath || '').trim();
    if (!contextPath.length) return { request: null, error: 'Choose a Build Context.' };
    const buildArgs = parseKeyValueLines(raw.buildArguments, 'Build Argument');
    if (buildArgs.error) return { request: null, error: buildArgs.error };
    const labels = parseKeyValueLines(raw.labels, 'Label');
    if (labels.error) return { request: null, error: labels.error };
    const dockerfile = String(raw.dockerfile || '').trim();
    const target = String(raw.target || '').trim();
    return {
      request: {
        tag,
        contextPath,
        dockerfile: dockerfile.length ? dockerfile : null,
        buildArgs: buildArgs.map,
        target: target.length ? target : null,
        labels: labels.map,
        noCache: !!raw.noCache,
        pull: !!raw.pull,
      },
      error: null,
    };
  }

  function redactBuildValues(text, values) {
    let out = String(text == null ? '' : text);
    if (!values || !values.length || !out) return out;
    const unique = [];
    for (const v of values) {
      if (v && !unique.includes(v)) unique.push(v);
    }
    unique.sort((a, b) => b.length - a.length);
    for (const value of unique) out = out.split(value).join('***');
    return out;
  }

  function formatBuildDialogOutput(result) {
    const output = result && result.output != null ? String(result.output) : '';
    if (!result || !result.truncated) return output;
    return output ? `${IM_TRUNCATED_NOTICE}\n${output}` : IM_TRUNCATED_NOTICE;
  }

  function finishBuild() {
    build.building = false;
    build.cancelling = false;
    if (build.timer) { clearTimeout(build.timer); build.timer = null; }
    updateBuildControls();
  }

  function handleBuildResult(data) {
    const statusCode = Number(data.statusCode || 0);
    const body = String(data.body == null ? '' : data.body);
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
    const vals = build.argsValues;
    const displayTag = build.tag || 'image';
    finishBuild();

    if (statusCode === 200 && parsed && typeof parsed === 'object') {
      const result = parsed;
      const tag = result.tag || build.tag;
      const displayOutput = redactBuildValues(formatBuildDialogOutput(result), vals);
      showBuildOutput(displayOutput || '(no output)');
      if (result.success) {
        showBuildStatus('success', 'Build succeeded', `Built image ${tag}.`);
        recordBuildOutcome('success', `Build succeeded: ${tag}`);
        if (typeof addActivity === 'function') addActivity(`Built image ${tag}`);
        if (!remoteDevice()) loadImages(false);
        return;
      }
      const fk = result.failureKind || 'build_failed';
      if (fk === 'policy_blocked') {
        showBuildStatus('error', 'Blocked by policy', IM_POLICY_GUIDANCE);
        recordBuildOutcome('error', `Build blocked by policy: ${displayTag}`);
      } else if (fk === 'timeout') {
        showBuildStatus('error', 'Build timed out', `${IM_TIMEOUT_GUIDANCE} Partial output is shown below.`);
        recordBuildOutcome('error', `Build timed out: ${displayTag}`);
      } else {
        showBuildStatus('error', 'Build failed', `The image build failed with exit code ${result.exitCode}. See the output below for details.`);
        recordBuildOutcome('error', `Build failed: ${displayTag}`);
      }
      return;
    }
    if (statusCode === 400) {
      const msg = redactBuildValues((parsed && (parsed.error || parsed.message)) || 'Check the image build request and try again.', vals);
      showBuildStatus('error', 'Validation error', msg);
      showBuildOutput('');
      recordBuildOutcome('error', `Build validation failed: ${displayTag}`);
      return;
    }
    if (statusCode === 403) {
      const msg = redactBuildValues((parsed && (parsed.error || parsed.message)) || '', vals);
      const fk = parsed && parsed.failureKind;
      let title = 'Build failed';
      let message = 'The image build request failed.';
      if (fk === 'policy_blocked') {
        title = 'Blocked by policy';
        message = IM_POLICY_GUIDANCE;
      } else if (fk === 'timeout') {
        title = 'Build timed out';
        message = `${IM_TIMEOUT_GUIDANCE} Partial output is shown below.`;
      } else if (msg) {
        message = 'The image build request failed. See the output below for details.';
      }
      showBuildStatus('error', title, message);
      showBuildOutput(msg);
      recordBuildOutcome('error', `Build failed: ${displayTag}`);
      return;
    }
    if (statusCode === 0) {
      showBuildStatus('error', 'Connection error', 'Could not reach the Wincontainer service or read its response. Check that the service is running and try again.');
      showBuildOutput('');
      recordBuildOutcome('error', `Build connection error: ${displayTag}`);
      return;
    }
    const msg = redactBuildValues((parsed && (parsed.error || parsed.message)) || body || '', vals);
    showBuildStatus('error', 'Build failed', msg ? 'The image build request failed. See the output below for details.' : 'The image build request failed.');
    showBuildOutput(msg);
    recordBuildOutcome('error', `Build failed: ${displayTag}`);
  }

  async function pollBuildStatus(token) {
    if (token !== build.pollToken || !build.building) return;
    let data;
    try {
      data = await imApi('/api/images/build/status', { deviceId: 'local', nonBlockingSwitch: true, backgroundBuild: true });
    } catch (e) {
      if (token !== build.pollToken || !build.building) return;
      finishBuild();
      if (typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e)) {
        showBuildStatus('error', 'Not available', deviceLocalNotice());
        recordBuildOutcome('error', `Build unavailable: ${build.tag || 'image'}`);
      } else {
        showBuildStatus('error', 'Connection error', 'Could not reach the Wincontainer service or read its response. Check that the service is running and try again.');
        recordBuildOutcome('error', `Build connection error: ${build.tag || 'image'}`);
      }
      showBuildOutput('');
      return;
    }
    if (token !== build.pollToken || !build.building) return;
    if (data.running || data.idle) {
      if (data.running && data.progress) {
        build.progressText = String(data.progress);
        updateBuildControls();
      }
      build.timer = setTimeout(() => pollBuildStatus(token), data.running ? IM_BUILD_POLL_MS : 300);
      return;
    }
    handleBuildResult(data);
  }

  async function submitBuild() {
    if (fixtureBlocked()) return;
    if (deviceLocalBlocked()) return;
    if (build.building) return;
    const raw = readBuildForm();
    const parsed = parseBuildForm(raw);
    if (!parsed.request) {
      showBuildStatus('error', 'Validation error', parsed.error);
      showBuildOutput('');
      return;
    }
    const request = parsed.request;
    const els = buildEls();
    if (els.args) els.args.value = '';
    build.argsValues = Object.values(request.buildArgs || {}).filter((v) => v && v.length);
    build.tag = request.tag;
    build.building = true;
    build.cancelling = false;
    build.progressText = `Building image ${request.tag}...`;
    build.outcome = null;
    build.hasResult = false;
    hideBuildStatus();
    showBuildOutput('');
    updateBuildControls();
    try {
      await imApi('/api/images/build/start', { method: 'POST', body: JSON.stringify(request), deviceId: 'local' });
    } catch (e) {
      finishBuild();
      if (typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e)) {
        showBuildStatus('error', 'Not available', deviceLocalNotice());
        return;
      }
      const title = e.status === 400 ? 'Validation error' : (e.status === 409 ? 'Build failed' : 'Connection error');
      showBuildStatus('error', title, redactBuildValues(e.message, build.argsValues));
      return;
    }
    if (!build.building) return;
    const token = ++build.pollToken;
    pollBuildStatus(token);
  }

  async function cancelBuild() {
    if (fixtureBlocked()) return;
    if (!build.building || build.cancelling) return;
    build.cancelling = true;
    updateBuildControls();
    const token = ++build.pollToken;
    if (build.timer) { clearTimeout(build.timer); build.timer = null; }
    try {
      await imApi('/api/images/build/cancel', { method: 'POST', body: '{}', deviceId: 'local', backgroundBuild: true });
    } catch (e) {
      if (token !== build.pollToken) return;
      finishBuild();
      if (typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e)) {
        showBuildStatus('error', 'Not available', deviceLocalNotice());
        recordBuildOutcome('error', `Build unavailable: ${build.tag || 'image'}`);
      } else {
        showBuildStatus('error', 'Connection error', 'Could not reach the Wincontainer service or read its response. Check that the service is running and try again.');
        recordBuildOutcome('error', `Build connection error: ${build.tag || 'image'}`);
      }
      showBuildOutput('');
      return;
    }
    if (token !== build.pollToken) return;
    finishBuild();
    showBuildOutput('');
    showBuildStatus('info', 'Build cancelled', 'The image build was cancelled before it completed.');
    recordBuildOutcome('info', `Build cancelled: ${build.tag || 'image'}`);
  }

  // ---- folder picker ----

  async function folderLoad(path) {
    const token = ++folder.token;
    if (remoteDevice()) {
      folder.loading = false;
      folder.dirs = [];
      folder.path = path || '';
      folder.parent = null;
      folder.error = deviceLocalNotice();
      renderFolder();
      return;
    }
    folder.loading = true;
    renderFolder();
    try {
      const data = await imApi(`/api/fs/dirs?path=${encodeURIComponent(path || '')}`);
      if (folder.token !== token) return;
      folder.loading = false;
      if (data.error) {
        folder.dirs = [];
        folder.path = path || '';
        folder.parent = null;
        folder.error = String(data.error);
      } else {
        folder.error = '';
        folder.path = data.path != null ? String(data.path) : '';
        folder.parent = data.parent != null && data.parent !== '' ? String(data.parent) : null;
        const dirs = data.dirs;
        folder.dirs = Array.isArray(dirs) ? dirs.map(String) : (dirs ? [String(dirs)] : []);
      }
    } catch (e) {
      if (folder.token !== token) return;
      folder.loading = false;
      folder.dirs = [];
      folder.error = typeof isDeviceLocalOnlyError === 'function' && isDeviceLocalOnlyError(e) ? deviceLocalNotice() : (e.message || 'Unable to list folders');
    }
    renderFolder();
  }

  function folderLeaf(fullPath) {
    const text = String(fullPath || '');
    if (/^[A-Za-z]:\\?$/.test(text)) return text;
    const trimmed = text.replace(/[\\/]+$/, '');
    const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  }

  function renderFolder() {
    renderDialogActiveDevice('im-folder-active-device');
    const pathEl = document.getElementById('im-folder-path');
    const listEl = document.getElementById('im-folder-list');
    const upBtn = document.getElementById('im-folder-up');
    const selectBtn = document.getElementById('im-folder-select');
    if (pathEl) pathEl.textContent = folder.loading ? 'Loading...' : (folder.path || 'Drives');
    if (upBtn) upBtn.disabled = folder.loading || !folder.parent || fixtureMode() || remoteDevice();
    if (selectBtn) selectBtn.disabled = folder.loading || !folder.path || fixtureMode() || remoteDevice();
    if (!listEl) return;
    if (folder.error) {
      listEl.innerHTML = `<div class="im-folder-error">${esc(folder.error)}</div>`;
      return;
    }
    if (!folder.dirs.length) {
      listEl.innerHTML = `<div class="im-folder-empty">${folder.loading ? 'Loading folders...' : 'No subfolders.'}</div>`;
      return;
    }
    listEl.innerHTML = folder.dirs.map((dir) => `<button type="button" class="im-folder-item" data-im-folder-path="${esc(dir)}"><span class="im-folder-icon">▸</span><span>${esc(folderLeaf(dir))}</span></button>`).join('');
  }

  function openFolderPicker() {
    if (fixtureBlocked()) return;
    if (deviceLocalBlocked()) return;
    const contextInput = document.getElementById('im-build-context');
    const dlg = document.getElementById('im-folder-dialog');
    if (!dlg) return;
    folder.path = '';
    folder.parent = null;
    folder.dirs = [];
    folder.error = '';
    folder.loading = false;
    folder.token += 1;
    const startPath = contextInput ? contextInput.value.trim() : '';
    renderFolder();
    if (!dlg.open) dlg.showModal();
    folderLoad(startPath);
  }

  function closeFolderPicker() {
    const dlg = document.getElementById('im-folder-dialog');
    if (dlg && dlg.open) dlg.close();
  }

  function selectFolder() {
    if (fixtureBlocked()) return;
    if (deviceLocalBlocked()) return;
    if (!folder.path) return;
    const input = document.getElementById('im-build-context');
    if (input) input.value = folder.path;
    closeFolderPicker();
    hideBuildStatus();
  }

  // ---- events ----

  function findImage(id) {
    return im.images.find((x) => x.ID === id) || (im.selected && im.selected.ID === id ? im.selected : null);
  }

  function onImagesClick(event) {
    const del = event.target.closest('[data-im-delete]');
    if (del) {
      event.preventDefault();
      event.stopPropagation();
      deleteFlow(findImage(del.dataset.imDelete));
      return;
    }
    const upd = event.target.closest('[data-im-update]');
    if (upd) {
      event.preventDefault();
      event.stopPropagation();
      updateFlow(findImage(upd.dataset.imUpdate));
      return;
    }
    if (event.target.closest('button')) return;
    const row = event.target.closest('[data-im-open]');
    if (row) {
      const img = findImage(row.dataset.imOpen);
      if (img) openDetail(img);
    }
  }

  function init() {
    const view = document.getElementById('view-images');
    if (!view) return;

    view.addEventListener('click', onImagesClick);
    document.getElementById('im-back')?.addEventListener('click', closeDetail);
    document.getElementById('im-detail-delete')?.addEventListener('click', () => deleteFlow(im.selected));
    document.getElementById('im-detail-update')?.addEventListener('click', () => updateFlow(im.selected));
    document.getElementById('im-detail-refresh')?.addEventListener('click', () => loadImages(false));
    document.getElementById('im-build-open')?.addEventListener('click', openBuildDialog);

    document.getElementById('im-build-browse')?.addEventListener('click', openFolderPicker);
    document.getElementById('im-build-submit')?.addEventListener('click', submitBuild);
    document.getElementById('im-build-cancel')?.addEventListener('click', cancelBuild);
    document.getElementById('im-build-close')?.addEventListener('click', closeBuildDialog);
    document.getElementById('im-build-dialog')?.addEventListener('cancel', (e) => { e.preventDefault(); closeBuildDialog(); });
    document.getElementById('im-build-dialog')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeBuildDialog(); });
    document.getElementById('background-build-open')?.addEventListener('click', () => {
      if (remoteDevice()) {
        const message = build.building
          ? 'The Local Device image build is still running in the background. Switch to This PC to monitor it.'
          : (build.outcome ? `${build.outcome.text}. Switch to This PC to view details.` : 'Switch to This PC to view the Local Device image build.');
        if (typeof toast === 'function') toast(message, 'info');
        return;
      }
      if (!build.building && !build.hasResult) return;
      openBuildDialog();
    });
    document.getElementById('background-build-dismiss')?.addEventListener('click', () => {
      build.outcome = null;
      build.hasResult = false;
      updateBackgroundBuildIndicator();
    });

    document.getElementById('im-folder-up')?.addEventListener('click', () => { if (folder.parent) folderLoad(folder.parent); });
    document.getElementById('im-folder-cancel')?.addEventListener('click', closeFolderPicker);
    document.getElementById('im-folder-select')?.addEventListener('click', selectFolder);
    document.getElementById('im-folder-list')?.addEventListener('click', (event) => {
      const item = event.target.closest('[data-im-folder-path]');
      if (item) folderLoad(item.dataset.imFolderPath);
    });
    document.getElementById('im-folder-dialog')?.addEventListener('cancel', (e) => { e.preventDefault(); closeFolderPicker(); });
    document.getElementById('im-folder-dialog')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeFolderPicker(); });

    window.addEventListener('console:view', (event) => {
      const name = event && event.detail ? event.detail.view : '';
      if (name === 'images') {
        startPolling();
        loadImages(false);
      } else {
        stopPolling();
      }
    });

    window.renderImagesTab = () => {
      renderList();
      if (im.detail.open) renderDetail();
    };

    if (view.classList.contains('active')) {
      startPolling();
      loadImages(false);
    }
  }

  function stopBuildPollTimer() {
    if (build.timer) {
      clearTimeout(build.timer);
      build.timer = null;
    }
    build.pollToken += 1;
  }

  function closeBuildDialogs() {
    const buildDlg = document.getElementById('im-build-dialog');
    if (buildDlg && buildDlg.open) { try { buildDlg.close(); } catch (e) { /* ignore */ } }
    const folderDlg = document.getElementById('im-folder-dialog');
    if (folderDlg && folderDlg.open) { try { folderDlg.close(); } catch (e) { /* ignore */ } }
    folder.token += 1;
  }

  function suspend() {
    stopPolling();
    closeImDialog();
    closeBuildDialogs();
    updateBackgroundBuildIndicator();
    if (im.detail.open) {
      im.detail.open = false;
      im.detail.token += 1;
      im.selected = null;
      im.detail.inspectJson = '';
      im.detail.layers = [];
      im.detail.layersCountText = '';
      renderVisibility();
    }
  }

  function clear() {
    im.epoch += 1;
    im.refreshInFlight = false;
    im.images = [];
    im.loaded = false;
    im.error = null;
    im.busy = false;
    im.detail.open = false;
    im.detail.token += 1;
    im.detail.inspectJson = '';
    im.detail.layers = [];
    im.detail.layersCountText = '';
    im.selected = null;
    const list = document.getElementById('im-list');
    if (list) list.innerHTML = '';
    const status = document.getElementById('im-status');
    if (status) status.textContent = '';
    const detailTitle = document.getElementById('im-detail-title');
    if (detailTitle) detailTitle.textContent = '';
    const inspect = document.getElementById('im-inspect-json');
    if (inspect) inspect.textContent = '';
    const layers = document.getElementById('im-layers');
    if (layers) layers.innerHTML = '';
    const layersBlock = document.getElementById('im-layers-block');
    if (layersBlock) layersBlock.hidden = true;
    renderVisibility();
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
