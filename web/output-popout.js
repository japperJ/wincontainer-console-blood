(() => {
  const params = new URLSearchParams(location.search);
  const deviceId = params.get('deviceId') || '';
  const deviceName = params.get('deviceName') || deviceId;
  const apiUrl = new URL('/api/output', location.origin).href;
  const log = document.getElementById('output-popout-log');
  const status = document.getElementById('output-popout-status');
  const device = document.getElementById('output-popout-device');
  if (!log || !status || !device) return;

  device.textContent = deviceName;
  document.title = `Output log - ${deviceName}`;
  if (!deviceId) {
    status.textContent = 'Device context is missing.';
    return;
  }

  function render(entries) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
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
      const level = String(entry.level || 'Info');
      const normalizedLevel = level.toLowerCase();
      row.className = `output-entry ${['debug', 'info', 'warning', 'error'].includes(normalizedLevel) ? normalizedLevel : 'info'}`;
      const label = document.createElement('strong');
      label.className = 'output-entry-level';
      label.textContent = level;
      const message = document.createElement('span');
      message.className = 'output-entry-message';
      message.textContent = String(entry.message || '');
      row.append(label, message);
      log.append(row);
    }
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  async function load() {
    try {
      const response = await fetch(apiUrl, {
        cache: 'no-store',
        headers: { 'X-Wincontainer-Device': deviceId },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
      render(Array.isArray(data.entries) ? data.entries : []);
      status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    } catch (error) {
      status.textContent = error && error.message ? error.message : 'Unable to load output.';
    }
  }

  load();
  const timer = setInterval(load, 2000);
  window.addEventListener('beforeunload', () => clearInterval(timer));
})();
