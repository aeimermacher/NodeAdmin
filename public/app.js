const $ = (sel) => document.querySelector(sel);
let refreshTimer = null;
let logsFor = null;
let editingService = null;
const pendingActions = new Map();
let instances = [];
const localInstance = { id: '', name: 'Local' };
const instancePath = (instance, url) => instance.id ? `/api/instances/${encodeURIComponent(instance.id)}/proxy${url.slice(4)}` : url;
const actionKey = (instance, name) => `${instance.id}:${name}`;
const compareInstanceNames = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
  a.name.localeCompare(b.name);
const sortedInstances = (items) => [...items].sort(compareInstanceNames);

async function api(method, url, body) {
  const headers = { 'X-Requested-With': 'NodeAdmin' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401 && url !== '/api/login' && !url.includes('/proxy/')) {
    showLogin();
    throw new Error('Session expired');
  }
  const isJson = res.headers.get('content-type')?.includes('application/json');
  const data = res.status === 204 ? null : isJson ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error(data?.error || res.statusText), { status: res.status });
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function toast(message, isError = true) {
  const t = $('#toast');
  t.textContent = message;
  t.className = isError ? 'error' : 'ok';
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 5000);
}

function showLogin() {
  clearInterval(refreshTimer);
  if ($('#settings-dialog').open) $('#settings-dialog').close();
  if ($('#instances-dialog').open) $('#instances-dialog').close();
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
}

function showApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  refresh();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(refresh, 5000);
}

function stateClass(state) {
  if (state === 'active') return 'ok';
  if (state === 'failed') return 'bad';
  if (state === 'activating' || state === 'deactivating' || state === 'reloading') return 'warn';
  return 'off';
}

async function doAction(instance, name, action, branch = '') {
  const key = actionKey(instance, name);
  if (pendingActions.has(key)) return;
  if (action === 'update' && !confirm(`Pull ${branch ? `branch "${branch}"` : 'the upstream GitHub branch'}, run the configured build and restart "${name}" on ${instance.name}?`)) return;
  pendingActions.set(key, action);
  refresh();
  try {
    const status = await api('POST', instancePath(instance, `/api/services/${encodeURIComponent(name)}/${action}`), {});
    if (action === 'update' && status.activeState !== 'active') {
      toast(`${instance.name} / ${name}: source updated and restart requested; service is ${status.activeState}. Check logs.`);
    } else {
      toast(`${instance.name} / ${name}: ${action === 'update' ? 'pulled, built if configured, and restarted' : `${action} OK`}`, false);
    }
  } catch (err) {
    toast(`${instance.name} / ${name}: ${err.message}`);
  } finally {
    pendingActions.delete(key);
    refresh();
  }
}

async function removeService(instance, svc) {
  const question = svc.managed
    ? `Remove service "${svc.name}" on ${instance.name}? It will be stopped and its unit file deleted.`
    : `Remove "${svc.name}" on ${instance.name} from the panel? The unit ${svc.unit} itself is left untouched.`;
  if (!confirm(question)) return;
  const name = svc.name;
  try {
    await api('DELETE', instancePath(instance, `/api/services/${encodeURIComponent(name)}`));
    toast(`${instance.name} / ${name} removed`, false);
  } catch (err) {
    toast(err.message);
  }
  refresh();
}

function renderRow(instance, svc) {
  const st = svc.status || {};
  const git = svc.git || {};
  const active = st.activeState === 'active';
  const pending = pendingActions.get(actionKey(instance, svc.name));
  const runningDiffers = git.latestCommit && git.runningCommit && git.latestCommit !== git.runningCommit;
  const checkoutDiffers = git.latestCommit && git.checkoutCommit && git.latestCommit !== git.checkoutCommit;
  const runningDiffersFromCheckout = git.runningCommit && git.checkoutCommit && git.runningCommit !== git.checkoutCommit;
  const commit = (hash) => hash ? hash.slice(0, 12) : 'Unknown';
  const btn = (label, onclick, disabled = false, className = '') =>
    el('button', { textContent: label, onclick, disabled: disabled || Boolean(pending), className });

  return el(
    'tr',
    {},
    el('td', { textContent: instance.name }),
    el(
      'td',
      {},
      el('strong', { textContent: svc.name }),
      svc.managed ? '' : el('span', { className: 'tag', textContent: svc.scope, title: svc.unit }),
      el('div', { className: 'muted', textContent: svc.description }),
      svc.workingDirectory
        ? el('a', {
            href: '#',
            className: 'readme-link',
            textContent: 'README',
            onclick: (e) => {
              e.preventDefault();
              openReadme(instance, svc.name);
            },
          })
        : '',
    ),
    el('td', {}, el('span', {
      className: `badge ${pending ? 'warn' : stateClass(st.activeState)}`,
      textContent: pending ? (pending === 'update' ? 'Pulling, building & restarting...' : `${pending}...`)
        : st.subState ? `${st.activeState} (${st.subState})` : st.activeState,
      title: st.error || '',
    })),
    el('td', { textContent: st.pid ?? '' }),
    el('td', { textContent: active && st.since ? st.since : '' }),
    el('td', {}, btn(st.enabled ? 'On' : 'Off', () => doAction(instance, svc.name, st.enabled ? 'disable' : 'enable'))),
    el('td', { className: runningDiffers || checkoutDiffers || runningDiffersFromCheckout ? 'commit-status outdated' : 'commit-status' },
      el('div', {}, 'Running: ', el('span', {
        className: 'mono', textContent: commit(git.runningCommit),
        title: git.runningCommit || 'Commit is unknown until NodeAdmin starts or restarts a clean checkout',
      })),
      el('div', {}, 'Checkout: ', el('span', {
        className: 'mono', textContent: commit(git.checkoutCommit),
        title: git.checkoutError || git.checkoutCommit || '',
      })),
      el('div', {}, svc.deploymentBranch ? `Latest (${svc.deploymentBranch}): ` : 'Latest: ', el('span', {
        className: 'mono', textContent: git.pending ? 'Checking...' : commit(git.latestCommit),
        title: git.error || git.latestCommit || '',
      })),
      git.checkoutError && git.checkoutError !== git.error
        ? el('div', { className: 'commit-error', textContent: git.checkoutError }) : '',
      git.error ? el('div', { className: 'commit-error', textContent: git.error }) : '',
      runningDiffers ? el('div', { className: 'commit-warning', textContent: 'Running differs from latest' }) : '',
      checkoutDiffers ? el('div', { className: 'commit-warning', textContent: 'Checkout differs from latest' }) : '',
      runningDiffersFromCheckout ? el('div', { className: 'commit-warning', textContent: 'Running differs from checkout' }) : '',
    ),
    el(
      'td',
      { className: 'row-actions' },
      btn('Start', () => doAction(instance, svc.name, 'start'), active),
      btn('Stop', () => doAction(instance, svc.name, 'stop'), !active),
      btn('Restart', () => doAction(instance, svc.name, 'restart')),
      btn('Pull & restart', () => doAction(instance, svc.name, 'update', svc.deploymentBranch), !svc.workingDirectory),
      btn('Edit', () => openEdit(instance, svc.name), !svc.workingDirectory),
      btn('Logs', () => openLogs(instance, svc.name)),
      btn(svc.managed ? 'Remove' : 'Unregister', () => removeService(instance, svc), false, 'danger'),
    ),
  );
}

function renderStatistics(instance, result) {
  const card = el('div', { className: 'statistics-card' }, el('strong', { textContent: instance.name }));
  if (result.status === 'rejected') {
    card.append(el('p', { className: 'form-error', textContent: `Statistics unavailable: ${result.reason.message}` }));
    return card;
  }
  const { cpu, memory, disk } = result.value || {};
  const validUsage = (value) => value && [value.percent, value.used, value.total].every(Number.isFinite);
  if ((cpu !== null && !Number.isFinite(cpu)) || !validUsage(memory) || !validUsage(disk)) {
    card.append(el('p', { className: 'form-error', textContent: 'Statistics unavailable: Invalid response' }));
    return card;
  }
  const percent = (value) => `${value.toFixed(1)}%`;
  const size = (value) => `${(value / 1024 ** 3).toFixed(1)} GiB`;
  card.append(
    el('div', { textContent: `CPU average: ${cpu === null ? 'Collecting...' : percent(cpu)}` }),
    el('div', { textContent: `RAM average: ${percent(memory.percent)} (now ${size(memory.used)} / ${size(memory.total)})` }),
    el('div', { textContent: `Root disk: ${percent(disk.percent)} (${size(disk.used)} / ${size(disk.total)})` }),
  );
  return card;
}

let refreshing = null;
function refresh() {
  if (refreshing) return refreshing;
  refreshing = refreshDashboard().finally(() => { refreshing = null; });
  return refreshing;
}

async function refreshDashboard() {
  try {
    instances = await api('GET', '/api/instances');
    const targets = [localInstance, ...sortedInstances(instances)];
    const [results, statistics] = await Promise.all([
      Promise.allSettled(targets.map((instance) => api('GET', instancePath(instance, '/api/services')))),
      Promise.allSettled(targets.map((instance) => api('GET', instancePath(instance, '/api/statistics')))),
    ]);
    const rows = [];
    const errors = [];
    const differingServices = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && Array.isArray(result.value)) {
        rows.push(...result.value.map((svc) => renderRow(targets[index], svc)));
        differingServices.push(...result.value.filter(({ git }) =>
          git?.runningCommit && git.latestCommit && git.runningCommit !== git.latestCommit)
          .map((service) => ({ instance: targets[index], service })));
      } else {
        errors.push(`${targets[index].name}: ${result.status === 'rejected' ? result.reason.message : 'Invalid service list'}`);
      }
    });
    $('#services').replaceChildren(...rows);
    $('#statistics').replaceChildren(...statistics.map((result, index) => renderStatistics(targets[index], result)));
    $('#empty').hidden = rows.length > 0 || errors.length > 0;
    $('#instance-errors').textContent = errors.join('; ');
    $('#instance-errors').hidden = errors.length === 0;
    $('#update-notice').hidden = differingServices.length === 0;
    $('#update-summary').textContent = `${differingServices.length} ${differingServices.length === 1 ? 'service is' : 'services are'} running a different commit than the latest.`;
    $('#update-services').replaceChildren(...differingServices.map(({ instance, service }) => {
      const pending = pendingActions.get(actionKey(instance, service.name));
      const label = `${instance.name} / ${service.name}`;
      const button = el('button', {
        type: 'button',
        textContent: pending ? 'Action in progress...' : 'Pull & restart',
        disabled: Boolean(pending) || !service.workingDirectory,
        onclick: () => doAction(instance, service.name, 'update', service.deploymentBranch),
      });
      button.setAttribute('aria-label', `Pull and restart ${label}`);
      return el('div', { className: 'update-service' },
        el('span', { textContent: `${label}${service.deploymentBranch ? ` (${service.deploymentBranch})` : ''}` }),
        button);
    }));
  } catch (err) {
    toast(err.message);
  }
}

$('#refresh-git-btn').addEventListener('click', async () => {
  const button = $('#refresh-git-btn');
  button.disabled = true;
  button.textContent = 'Refreshing...';
  try {
    const targets = [localInstance, ...sortedInstances(await api('GET', '/api/instances'))];
    const results = await Promise.allSettled(targets.map((instance) =>
      api('POST', instancePath(instance, '/api/services/refresh-commits'))));
    const errors = results.flatMap((result, index) =>
      result.status === 'rejected' ? [`${targets[index].name}: ${result.reason.message}`] : []);
    if (refreshing) await refreshing;
    await refresh();
    if (errors.length) toast(`Could not refresh Git checks: ${errors.join('; ')}`);
  } catch (err) {
    toast(`Could not refresh Git checks: ${err.message}`);
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh all';
  }
});

let osUpdateRunning = false;
let osDialogVersion = 0;
let osTargets = [];

function renderOsTargets() {
  $('#os-updates-list').replaceChildren(...osTargets.map((target) => {
    const checkbox = el('input', {
      type: 'checkbox', checked: target.selected, disabled: osUpdateRunning || !target.available,
      onchange: (event) => {
        target.selected = event.target.checked;
        $('#os-updates-run').disabled = !osTargets.some((item) => item.selected && item.available);
      },
    });
    const row = el('div', {},
      el('label', { className: 'inline' }, checkbox, target.instance.name),
      el('p', {
        className: target.error ? 'form-error' : target.rebootRequired ? 'muted os-update-warning' : 'muted',
        textContent: target.message,
      }),
    );
    if (target.automaticSchedule) row.append(el('p', {
      className: 'muted',
      textContent: 'Automatic updates daily at 02:00; reboot if required Monday at 03:00 (server local time).',
    }));
    if (target.output) row.append(el('details', {},
      el('summary', { textContent: 'Package manager output' }),
      el('pre', { className: 'os-update-output', textContent: target.output }),
    ));
    if (target.rebootRequired) {
      row.append(el('button', {
        type: 'button', textContent: 'Reboot', disabled: osUpdateRunning || !target.available,
        onclick: async () => {
          if (!confirm(`Reboot ${target.instance.name}? All services on that server will be interrupted.`)) return;
          osUpdateRunning = true;
          renderOsTargets();
          try {
            await api('POST', instancePath(target.instance, '/api/os-updates/reboot'), {});
            target.message = 'Reboot requested. The server may become unreachable.';
            target.available = false;
          } catch (error) {
            target.message = `${!error.status || error.status >= 500 ? 'Outcome unknown; check the server. ' : 'Reboot failed: '}${error.message}`;
            target.error = true;
            if (!error.status || error.status >= 500) target.available = false;
          } finally {
            osUpdateRunning = false;
            renderOsTargets();
          }
        },
      }));
    }
    return row;
  }));
  $('#os-updates-run').disabled = osUpdateRunning || !osTargets.some((target) => target.selected && target.available);
  $('#os-updates-close').disabled = osUpdateRunning;
}

$('#os-updates-btn').addEventListener('click', async () => {
  const version = ++osDialogVersion;
  osTargets = [];
  renderOsTargets();
  $('#os-updates-status').textContent = 'Checking servers...';
  $('#os-updates-dialog').showModal();
  try {
    const targets = [localInstance, ...sortedInstances(await api('GET', '/api/instances'))];
    const results = await Promise.allSettled(targets.map((instance) =>
      api('GET', instancePath(instance, '/api/os-updates'))));
    if (version !== osDialogVersion) return;
    osTargets = targets.map((instance, index) => {
      const result = results[index];
      if (result.status === 'rejected') return {
        instance, available: false, error: true, message: `Unavailable: ${result.reason.message}`,
      };
      const { busy, rebootRequired } = result.value || {};
      if (typeof busy !== 'boolean' || typeof rebootRequired !== 'boolean') return {
        instance, available: false, error: true, message: 'Unavailable: Invalid response',
      };
      return {
        instance, available: !busy, selected: false, rebootRequired, automaticSchedule: result.value.automaticSchedule === true,
        message: busy ? 'An OS operation is in progress.' : rebootRequired ? 'Reboot required.' : 'Ready.',
      };
    });
    $('#os-updates-status').textContent = 'Select one or more available servers.';
    renderOsTargets();
  } catch (error) {
    if (version === osDialogVersion) $('#os-updates-status').textContent = `Could not load servers: ${error.message}`;
  }
});

$('#os-updates-close').addEventListener('click', () => { if (!osUpdateRunning) $('#os-updates-dialog').close(); });
$('#os-updates-dialog').addEventListener('close', () => { osDialogVersion++; });
$('#os-updates-dialog').addEventListener('cancel', (event) => { if (osUpdateRunning) event.preventDefault(); });
$('#os-updates-run').addEventListener('click', async () => {
  const selected = osTargets.filter((target) => target.selected && target.available)
    .sort((a, b) => Number(!a.instance.id) - Number(!b.instance.id));
  if (osUpdateRunning || !selected.length) return;
  if (!confirm(`Upgrade installed packages on ${selected.map((target) => target.instance.name).join(', ')}? Services may restart.`)) return;
  osUpdateRunning = true;
  renderOsTargets();
  for (const [index, target] of selected.entries()) {
    $('#os-updates-status').textContent = `Updating ${index + 1} of ${selected.length}...`;
    target.message = 'Updating package lists and upgrading packages...';
    target.error = false;
    renderOsTargets();
    try {
      const result = await api('POST', instancePath(target.instance, '/api/os-updates'), {});
      if (typeof result?.rebootRequired !== 'boolean') throw new Error('Invalid response; check the server before retrying');
      target.rebootRequired = result.rebootRequired;
      target.output = result.output;
      target.message = result.rebootRequired ? 'Update complete. Reboot required.' : 'Update complete. No reboot required.';
    } catch (error) {
      target.message = `${!error.status || error.status >= 500 ? 'Outcome unknown; check the server before retrying. ' : 'Update failed; packages may have changed. '}${error.message}`;
      target.error = true;
      if (!error.status || error.status >= 500) target.available = false;
    }
    target.selected = false;
    renderOsTargets();
  }
  osUpdateRunning = false;
  $('#os-updates-status').textContent = 'Updates finished. Check each result.';
  renderOsTargets();
  refresh();
});

let bulkGroups = new Map();
let bulkRunning = false;
let bulkDialogVersion = 0;

function renderBulkPreview() {
  const group = bulkGroups.get($('#bulk-target').value) || [];
  $('#bulk-preview').replaceChildren(...group.map(({ instance, service }) =>
    el('div', { textContent: `${instance.name} / ${service.name}${service.isCurrentInstance ? ' (NodeAdmin instance)' : ''}` })));
  $('#bulk-run').disabled = bulkRunning || !group.length;
}

$('#bulk-update-btn').addEventListener('click', async () => {
  const version = ++bulkDialogVersion;
  bulkGroups = new Map();
  $('#bulk-target').replaceChildren();
  $('#bulk-target').disabled = true;
  $('#bulk-run').disabled = true;
  $('#bulk-errors').replaceChildren();
  $('#bulk-preview').replaceChildren();
  $('#bulk-status').textContent = 'Loading services and deployment targets...';
  $('#bulk-dialog').showModal();
  try {
    const targets = [localInstance, ...sortedInstances(await api('GET', '/api/instances'))];
    const lists = await Promise.allSettled(targets.map((instance) => api('GET', instancePath(instance, '/api/services'))));
    const errors = [];
    const services = [];
    lists.forEach((result, index) => {
      if (result.status === 'fulfilled' && Array.isArray(result.value)) {
        for (const service of result.value) {
          if (service.workingDirectory) services.push({ instance: targets[index], service });
          else errors.push(`${targets[index].name} / ${service.name}: No working directory`);
        }
      } else {
        errors.push(`${targets[index].name}: ${result.status === 'rejected' ? result.reason.message : 'Invalid service list'}`);
      }
    });
    const results = await Promise.allSettled(services.map(({ instance, service }) =>
      api('GET', instancePath(instance, `/api/services/${encodeURIComponent(service.name)}/deployment-target`))));
    if (version !== bulkDialogVersion) return;
    results.forEach((result, index) => {
      const { instance, service } = services[index];
      if (result.status === 'rejected' || typeof result.value?.repository !== 'string' || !result.value.repository ||
          typeof result.value?.branch !== 'string' || !result.value.branch) {
        errors.push(`${instance.name} / ${service.name}: ${result.status === 'rejected' ? result.reason.message : 'Invalid deployment target'}`);
        return;
      }
      const target = { repository: result.value.repository, branch: result.value.branch };
      const key = JSON.stringify(target);
      if (!bulkGroups.has(key)) bulkGroups.set(key, []);
      bulkGroups.get(key).push({ instance, service, target });
    });
    const keys = [...bulkGroups.keys()].sort((a, b) => a.localeCompare(b));
    $('#bulk-target').replaceChildren(...keys.map((key) => {
      const target = JSON.parse(key);
      return el('option', { value: key, textContent: `${target.repository} — ${target.branch} (${bulkGroups.get(key).length})` });
    }));
    $('#bulk-target').disabled = keys.length === 0;
    $('#bulk-status').textContent = keys.length ? 'Review the matching services before updating.' : 'No deployment targets available.';
    $('#bulk-errors').replaceChildren(...errors.map((error) => el('div', { textContent: `Excluded: ${error}` })));
    renderBulkPreview();
  } catch (error) {
    if (version === bulkDialogVersion) $('#bulk-status').textContent = `Could not load bulk updates: ${error.message}`;
  }
});

$('#bulk-target').addEventListener('change', renderBulkPreview);
$('#bulk-close').addEventListener('click', () => { if (!bulkRunning) $('#bulk-dialog').close(); });
$('#bulk-dialog').addEventListener('close', () => { bulkDialogVersion++; });
$('#bulk-dialog').addEventListener('cancel', (event) => { if (bulkRunning) event.preventDefault(); });
$('#bulk-run').addEventListener('click', async () => {
  const group = bulkGroups.get($('#bulk-target').value);
  if (bulkRunning || !group?.length) return;
  const target = group[0].target;
  if (!confirm(`Pull ${target.repository} branch "${target.branch}", build and restart ${group.length} service(s)?`)) return;
  bulkRunning = true;
  $('#bulk-run').disabled = true;
  $('#bulk-close').disabled = true;
  $('#bulk-target').disabled = true;
  const ordered = [...group].sort((a, b) =>
    Number(!a.instance.id) - Number(!b.instance.id) ||
    Number(Boolean(a.service.isCurrentInstance)) - Number(Boolean(b.service.isCurrentInstance)));
  const results = ordered.map(({ instance, service }) => el('div', { textContent: `${instance.name} / ${service.name}: Waiting` }));
  $('#bulk-preview').replaceChildren(...results);
  for (const [index, { instance, service, target: expectedTarget }] of ordered.entries()) {
    const label = `${instance.name} / ${service.name}`;
    const key = actionKey(instance, service.name);
    if (pendingActions.has(key)) {
      results[index].textContent = `${label}: Skipped; another action is in progress`;
      continue;
    }
    pendingActions.set(key, 'update');
    results[index].textContent = `${label}: Pulling, building and restarting...`;
    $('#bulk-status').textContent = `Updating ${index + 1} of ${ordered.length}...`;
    try {
      const status = await api('POST', instancePath(instance, `/api/services/${encodeURIComponent(service.name)}/update`), { expectedTarget });
      results[index].textContent = status.activeState === 'active'
        ? `${label}: Updated and restarted`
        : `${label}: Restart requested; service is ${status.activeState}. Check logs.`;
    } catch (error) {
      results[index].textContent = `${label}: ${!error.status || error.status === 502 ? 'Outcome unknown; check service and logs. ' : 'Failed: '}${error.message}`;
    } finally {
      pendingActions.delete(key);
    }
  }
  bulkRunning = false;
  $('#bulk-status').textContent = 'Bulk update finished. Check the results below.';
  $('#bulk-close').disabled = false;
  $('#bulk-target').disabled = false;
  refresh();
});

async function loadLogs() {
  $('#logs').textContent = 'Loading...';
  try {
    $('#logs').textContent = (await api('GET', instancePath(logsFor.instance, `/api/services/${encodeURIComponent(logsFor.name)}/logs?lines=300`))) || '(no output)';
    $('#logs').scrollTop = $('#logs').scrollHeight;
  } catch (err) {
    $('#logs').textContent = err.message;
  }
}

function openLogs(instance, name) {
  logsFor = { instance, name };
  $('#logs-title').textContent = `Logs: ${name} (${instance.name})`;
  $('#logs-dialog').showModal();
  loadLogs();
}

async function openReadme(instance, name) {
  $('#readme-title').textContent = `README: ${name} (${instance.name})`;
  $('#readme-file').textContent = '';
  $('#readme').textContent = 'Loading...';
  $('#readme-dialog').showModal();
  try {
    const { file, html } = await api('GET', instancePath(instance, `/api/services/${encodeURIComponent(name)}/readme`));
    $('#readme-file').textContent = file;
    // Server renders with raw HTML disabled, so this is escaped markup only.
    if (instance.id) $('#readme').textContent = new DOMParser().parseFromString(html || '(empty)', 'text/html').body.textContent;
    else $('#readme').innerHTML = html || '<p>(empty)</p>';
  } catch (err) {
    $('#readme').textContent = err.message;
  }
}

async function openEdit(instance, name) {
  const editing = { name, instance };
  editingService = editing;
  const form = $('#edit-form');
  form.reset();
  $('#edit-title').textContent = `Edit service: ${name} (${instance.name})`;
  $('#edit-remote').textContent = 'Loading repository...';
  $('#edit-error').hidden = true;
  form.repository.disabled = true;
  form.branch.disabled = true;
  form.buildCommand.disabled = true;
  $('#edit-save').disabled = true;
  $('#edit-dialog').showModal();
  try {
    const data = await api('GET', instancePath(instance, `/api/services/${encodeURIComponent(name)}/repository`));
    if (editingService !== editing) return;
    form.repository.value = data.repository;
    form.branch.value = data.branch;
    form.buildCommand.value = data.buildCommand;
    $('#edit-remote').textContent = `Remote: ${data.remote}`;
  } catch (err) {
    if (editingService !== editing) return;
    $('#edit-remote').textContent = '';
    $('#edit-error').textContent = err.message;
    $('#edit-error').hidden = false;
  } finally {
    if (editingService === editing) {
      form.repository.disabled = false;
      form.branch.disabled = false;
      form.buildCommand.disabled = false;
      $('#edit-save').disabled = false;
      form.repository.focus();
    }
  }
}

$('#edit-cancel').addEventListener('click', () => $('#edit-dialog').close());
$('#edit-dialog').addEventListener('close', () => { editingService = null; });
$('#edit-dialog').addEventListener('cancel', (event) => {
  if (editingService && pendingActions.has(actionKey(editingService.instance, editingService.name))) event.preventDefault();
});
$('#edit-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const editing = editingService;
  if (!editing || pendingActions.has(actionKey(editing.instance, editing.name))) return;
  const form = event.target;
  const repository = form.repository.value.trim();
  const branch = form.branch.value.trim();
  const buildCommand = form.buildCommand.value.trim();
  pendingActions.set(actionKey(editing.instance, editing.name), 'edit');
  form.repository.disabled = true;
  form.branch.disabled = true;
  form.buildCommand.disabled = true;
  $('#edit-save').disabled = true;
  $('#edit-cancel').disabled = true;
  $('#edit-error').hidden = true;
  refresh();
  try {
    await api('PATCH', instancePath(editing.instance, `/api/services/${encodeURIComponent(editing.name)}`), { repository, branch, buildCommand });
    $('#edit-dialog').close();
    toast(`${editing.instance.name} / ${editing.name}: deployment settings saved`, false);
  } catch (err) {
    $('#edit-error').textContent = err.message;
    $('#edit-error').hidden = false;
  } finally {
    pendingActions.delete(actionKey(editing.instance, editing.name));
    form.repository.disabled = false;
    form.branch.disabled = false;
    form.buildCommand.disabled = false;
    $('#edit-save').disabled = false;
    $('#edit-cancel').disabled = false;
    refresh();
  }
});

function parseEnv(text) {
  const env = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) throw new Error(`Invalid environment line: ${line}`);
    env[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return env;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await api('POST', '/api/login', { password: form.password.value });
    form.reset();
    showApp();
  } catch (err) {
    toast(err.message);
  }
});

$('#logout-btn').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  showLogin();
});

let savingSettings = false;
let settingsDialogVersion = 0;
function settingsStatus(source) {
  $('#settings-status').textContent = {
    settings: 'A token is saved in NodeAdmin settings.',
    environment: 'A token is configured through the environment.',
    none: 'No token is configured.',
  }[source];
  $('#settings-remove').disabled = source === 'none';
}

$('#settings-btn').addEventListener('click', async () => {
  const version = ++settingsDialogVersion;
  $('#settings-form').reset();
  $('#settings-error').hidden = true;
  $('#settings-status').textContent = 'Loading...';
  $('#settings-save').disabled = true;
  $('#settings-remove').disabled = true;
  $('#settings-dialog').showModal();
  try {
    const data = await api('GET', '/api/settings/github');
    if (version === settingsDialogVersion) settingsStatus(data.source);
  } catch (err) {
    if (version === settingsDialogVersion) {
      $('#settings-error').textContent = err.message;
      $('#settings-error').hidden = false;
    }
  } finally {
    if (version === settingsDialogVersion) $('#settings-save').disabled = false;
  }
});
$('#settings-cancel').addEventListener('click', () => $('#settings-dialog').close());
$('#settings-dialog').addEventListener('close', () => {
  settingsDialogVersion++;
  $('#settings-form').reset();
});
$('#settings-dialog').addEventListener('cancel', (event) => {
  if (savingSettings) event.preventDefault();
});

async function updateGithubSettings(method, body) {
  if (savingSettings) return;
  savingSettings = true;
  $('#settings-save').disabled = true;
  $('#settings-remove').disabled = true;
  $('#settings-cancel').disabled = true;
  $('#settings-error').hidden = true;
  try {
    const data = await api(method, '/api/settings/github', body);
    $('#settings-form').reset();
    settingsStatus(data.source);
    toast(method === 'DELETE' ? 'GitHub token removed' : 'GitHub token saved', false);
    refresh();
  } catch (err) {
    $('#settings-error').textContent = err.message;
    $('#settings-error').hidden = false;
    try {
      settingsStatus((await api('GET', '/api/settings/github')).source);
    } catch (statusError) {
      $('#settings-error').textContent += `; ${statusError.message}`;
    }
  } finally {
    savingSettings = false;
    $('#settings-save').disabled = false;
    $('#settings-cancel').disabled = false;
  }
}

$('#settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  updateGithubSettings('PUT', { token: event.target.token.value });
});
$('#settings-remove').addEventListener('click', () => {
  if (confirm('Remove the GitHub token? This also disables any GITHUB_TOKEN from the environment.')) {
    updateGithubSettings('DELETE');
  }
});

function populateInstances(select) {
  select.replaceChildren(...[localInstance, ...sortedInstances(instances)].map((instance) =>
    el('option', { value: instance.id, textContent: instance.name })));
}

function selectedInstance(select) {
  const instance = [localInstance, ...instances].find((item) => item.id === select.value);
  if (!instance) throw new Error('Instance is no longer available');
  return instance;
}

function renderInstances() {
  $('#instances-list').replaceChildren(...sortedInstances(instances).map((instance) =>
    el('div', { className: 'instance-entry' },
      el('span', { textContent: `${instance.name} (${instance.url})` }),
      el('button', { type: 'button', textContent: 'Remove', onclick: async () => {
        if (!confirm(`Remove ${instance.name} from this console? Services on the instance will not be changed.`)) return;
        try {
          await api('DELETE', `/api/instances/${encodeURIComponent(instance.id)}`);
          instances = instances.filter((item) => item.id !== instance.id);
          renderInstances();
          refresh();
        } catch (error) {
          $('#instances-error').textContent = error.message;
          $('#instances-error').hidden = false;
        }
      } }),
    )));
}

let instancesDialogVersion = 0;
$('#instances-btn').addEventListener('click', async () => {
  const version = ++instancesDialogVersion;
  $('#instances-form').reset();
  $('#instances-error').hidden = true;
  $('#local-api-key').value = '';
  $('#local-key-container').hidden = true;
  $('#local-key-status').textContent = 'Loading this instance API key...';
  $('#instances-dialog').showModal();
  const localKeyRequest = api('GET', '/api/instances/local-key').then(({ apiKey }) => {
    if (version !== instancesDialogVersion) return;
    $('#local-api-key').value = apiKey || '';
    $('#local-key-container').hidden = !apiKey;
    $('#local-key-status').textContent = apiKey
      ? 'Keep this key private. It grants service-management access.'
      : 'No API key is configured. Set NODEADMIN_API_KEY and restart NodeAdmin.';
  }).catch((error) => {
    if (version === instancesDialogVersion) $('#local-key-status').textContent = `Unable to load API key: ${error.message}`;
  });
  try {
    instances = await api('GET', '/api/instances');
    if (version === instancesDialogVersion) renderInstances();
  } catch (error) {
    if (version === instancesDialogVersion) {
      $('#instances-error').textContent = error.message;
      $('#instances-error').hidden = false;
    }
  }
  await localKeyRequest;
});
$('#instances-close').addEventListener('click', () => $('#instances-dialog').close());
$('#instances-dialog').addEventListener('close', () => {
  instancesDialogVersion++;
  $('#instances-form').reset();
  $('#local-api-key').value = '';
  $('#local-key-container').hidden = true;
});
$('#instances-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  $('#instances-add').disabled = true;
  $('#instances-error').hidden = true;
  try {
    await api('POST', '/api/instances', {
      name: form.instanceName.value, url: form.url.value, apiKey: form.apiKey.value,
    });
    form.reset();
    instances = await api('GET', '/api/instances');
    renderInstances();
    refresh();
  } catch (error) {
    $('#instances-error').textContent = error.message;
    $('#instances-error').hidden = false;
  } finally {
    $('#instances-add').disabled = false;
  }
});

$('#add-btn').addEventListener('click', () => {
  populateInstances($('#add-form').instance);
  $('#add-dialog').showModal();
});
$('#add-cancel').addEventListener('click', () => $('#add-dialog').close());
let creatingService = false;
$('#add-dialog').addEventListener('cancel', (event) => {
  if (creatingService) event.preventDefault();
});

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (creatingService) return;
  const f = e.target;
  creatingService = true;
  $('#add-create').disabled = true;
  $('#add-create').textContent = f.repository.value.trim() ? 'Cloning & creating...' : 'Creating...';
  $('#add-cancel').disabled = true;
  try {
    const instance = selectedInstance(f.instance);
    await api('POST', instancePath(instance, '/api/services'), {
      name: f.name.value.trim(),
      description: f.description.value.trim(),
      repository: f.repository.value.trim(),
      workingDirectory: f.workingDirectory.value.trim(),
      script: f.script.value.trim(),
      args: f.args.value.match(/\S+/g) || [],
      env: parseEnv(f.env.value),
      autostart: f.autostart.checked,
      start: f.start.checked,
    });
    toast(`${instance.name} / ${f.name.value} created`, false);
    f.reset();
    $('#add-dialog').close();
    refresh();
  } catch (err) {
    toast(err.message);
  } finally {
    creatingService = false;
    $('#add-create').disabled = false;
    $('#add-create').textContent = 'Create';
    $('#add-cancel').disabled = false;
  }
});

async function loadUnitOptions() {
  const scope = $('#import-form').scope.value;
  try {
    const instance = selectedInstance($('#import-form').instance);
    const units = await api('GET', instancePath(instance, `/api/units?scope=${scope}`));
    if ($('#import-form').instance.value === instance.id && $('#import-form').scope.value === scope) {
      $('#unit-options').replaceChildren(...units.map((u) => el('option', { value: u })));
    }
  } catch (err) {
    toast(err.message);
  }
}

$('#import-btn').addEventListener('click', () => {
  populateInstances($('#import-form').instance);
  $('#import-dialog').showModal();
  loadUnitOptions();
});
$('#import-form').scope.addEventListener('change', loadUnitOptions);
$('#import-form').instance.addEventListener('change', loadUnitOptions);
$('#import-cancel').addEventListener('click', () => $('#import-dialog').close());

$('#import-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const instance = selectedInstance(f.instance);
    const svc = await api('POST', instancePath(instance, '/api/services/import'), {
      scope: f.scope.value,
      unit: f.unit.value.trim(),
      name: f.name.value.trim(),
    });
    toast(`${instance.name} / ${svc.unit} imported as ${svc.name}`, false);
    f.reset();
    $('#import-dialog').close();
    refresh();
  } catch (err) {
    toast(err.message);
  }
});

$('#logs-refresh').addEventListener('click', loadLogs);
$('#logs-close').addEventListener('click', () => $('#logs-dialog').close());
$('#readme-close').addEventListener('click', () => $('#readme-dialog').close());

api('GET', '/api/me')
  .then((me) => (me.authenticated ? showApp() : showLogin()))
  .catch(showLogin);
