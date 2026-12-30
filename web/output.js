(() => {
  const view = document.getElementById('view-output');
  if (!view) return;

  const log = document.getElementById('output-log');
  const status = document.getElementById('output-status');
  const deviceLabel = document.getElementById('output-device');
  const pauseButton = document.getElementById('output-pause');
  let timer = null;
  let paused = false;
  let loading = false;
  let lastDeviceId = '';
  let requestGeneration = 0;
  let popup = null;
  let popupTimer = null;
  let detached = false;

  function renderPopupControls() {
    const detachedStatus = document.getElementById('output-detached');
    const reattachButton = document.getElementById('output-reattach');
    if (detachedStatus) detachedStatus.hidden = !detached;
    if (reattachButton) reattachButton.hidden = !detached;
  }

  function popOut() {
    if (popup && !popup.closed) {
      popup.focus();
      return;
    }

    const deviceId = activeDeviceId();
    const deviceName = activeDeviceName();
    const popupUrl = new URL('/output-popout.html', location.origin);
    popupUrl.searchParams.set('deviceId', deviceId);
    popupUrl.searchParams.set('deviceName', deviceName);
    const windowRef = window.open(popupUrl.href, 'output-log', 'width=960,height=640,resizable=yes,scrollbars=yes');
    if (!windowRef) {
      toast('Pop-up blocked. Allow pop-ups to view the output log in a separate window.', 'error');
      return;
    }

    popup = windowRef;
    detached = true;
    renderPopupControls();

    const onClose = () => {
      if (popup !== windowRef) return;
      popup = null;
      detached = false;
      if (popupTimer !== null) clearInterval(popupTimer);
      popupTimer = null;
      renderPopupControls();
      load();
    };
    windowRef.addEventListener('beforeunload', onClose);
    if (popupTimer !== null) clearInterval(popupTimer);
    popupTimer = setInterval(() => {
      if (!popup || popup.closed) onClose();
    }, 700);
  }

  function reattach() {
    if (popup && !popup.closed) {
      popup.close();
    }
    popup = null;
    if (popupTimer !== null) clearInterval(popupTimer);
    popupTimer = null;
    detached = false;
    renderPopupControls();
    load();
  }

  function render(entries) {
    const shouldScroll = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'No output yet.';
      log.append(empty);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      const level = String(entry.level || 'Info').toLowerCase();
      row.className = `output-entry ${['debug', 'info', 'warning', 'error'].includes(level) ? level : 'info'}`;
      const label = document.createElement('strong');
      label.className = 'output-entry-level';
      label.textContent = String(entry.level || 'Info');
      const message = document.createElement('span');
      message.className = 'output-entry-message';
      message.textContent = String(entry.message || '');
      row.append(label, message);
      log.append(row);
    }
    if (shouldScroll) log.scrollTop = log.scrollHeight;
  }

  async function load() {
    if (paused || loading || detached || !view.classList.contains('active')) return;
    const deviceId = activeDeviceId();
    if (deviceId !== lastDeviceId) {
      lastDeviceId = deviceId;
      requestGeneration += 1;
      log.replaceChildren();
    }
    const generation = requestGeneration;
    loading = true;
    if (deviceLabel) deviceLabel.textContent = activeDeviceName();
    try {
      const result = await api('/api/output');
      if (deviceId !== activeDeviceId() || generation !== requestGeneration) return;
      render(Array.isArray(result.entries) ? result.entries : []);
      status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    } catch (error) {
      if (error && (error.cancelled || error.code === 'request-cancelled')) return;
      status.textContent = error && error.message ? error.message : 'Unable to load output.';
    } finally {
      loading = false;
    }
  }

  function startPolling() {
    stopPolling();
    load();
    timer = setInterval(load, 2000);
  }

  function stopPolling() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  document.getElementById('output-refresh')?.addEventListener('click', load);
  document.getElementById('output-popout')?.addEventListener('click', popOut);
  document.getElementById('output-reattach')?.addEventListener('click', reattach);
  pauseButton?.addEventListener('click', () => {
    paused = !paused;
    pauseButton.textContent = paused ? 'Resume' : 'Pause';
    status.textContent = paused ? 'Paused' : 'Polling for output…';
    if (!paused) load();
  });
  document.getElementById('output-clear')?.addEventListener('click', async () => {
    if (guardFixtureMutation()) return;
    requestGeneration += 1;
    try {
      await api('/api/output', { method: 'DELETE' });
      render([]);
      status.textContent = 'Output cleared';
    } catch (error) {
      status.textContent = error && error.message ? error.message : 'Unable to clear output.';
    }
  });

  window.addEventListener('console:view', (event) => {
    if (event && event.detail && event.detail.view === 'output') startPolling();
    else stopPolling();
  });
  if (view.classList.contains('active')) startPolling();
})();
