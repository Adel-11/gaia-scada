(() => {
  'use strict';
  const root = document.querySelector('#alarm-rules');
  if (!root) return;
  const history = document.querySelector('#alarm-history');
  const form = root.querySelector('form');
  const tags = form.elements.name;
  const roster = root.querySelector('.rules-list');
  const feedback = root.querySelector('[role="status"]');
  const role = document.querySelector('#role');
  const priority = {low:'Basse', medium:'Moyenne', high:'Haute', critical:'Critique'};
  const conditions = {high:'Au-dessus', low:'En dessous', bool_on:'BOOL actif', bool_off:'BOOL inactif'};
  let state, selected, names = '', rulesSignature = '', historySignature = '';

  function canEdit() {
    const access = window.gaiaAccess;
    return access?.mode === 'protected' ? ['engineer','admin'].includes(access.role) : role.value === 'ingenieur';
  }
  function cell(container, text) {
    const span = document.createElement('span');
    span.textContent = text;
    container.append(span);
  }
  function refreshUI() {
    root.hidden = !canEdit();
    const events = (state?.alarms || []).slice(-50).reverse();
    const stamp = JSON.stringify(events);
    if (stamp !== historySignature) {
      historySignature = stamp;
      const list = history.querySelector('.rules-list');
      list.replaceChildren();
      for (const event of events) {
        const row = document.createElement('div');
        row.className = 'alarm-history-row';
        cell(row, event.message);
        cell(row, event.priority || '—');
        cell(row, event.active ? 'Active' : 'Terminée');
        cell(row, event.acknowledged ? ('Acquittée' + (event.ack_by ? ' · ' + event.ack_by : '')) : 'À acquitter');
        cell(row, new Date(event.at).toLocaleString('fr-CA'));
        list.append(row);
      }
      if (!events.length) cell(list, 'Aucun événement.');
    }
    if (root.hidden || !state) return;
    const variables = [...new Set([...Object.keys(state.points || {}),
      ...(state.project?.variables || []).map(tag => typeof tag === 'string' ? tag : tag.name || tag.id).filter(Boolean)])].sort();
    const key = JSON.stringify(variables);
    if (names !== key) {
      names = key;
      const previous = tags.value;
      tags.replaceChildren();
      for (const name of variables) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        tags.append(option);
      }
      if (variables.includes(previous)) tags.value = previous;
    }
    const rules = state.project?.alarm_rules || [];
    const signature = JSON.stringify(rules);
    if (signature === rulesSignature) return;
    rulesSignature = signature;
    roster.replaceChildren();
    for (const rule of rules) {
      const row = document.createElement('div');
      row.className = 'alarm-history-row';
      cell(row, rule.message);
      cell(row, rule.name);
      cell(row, priority[rule.priority]);
      cell(row, rule.enabled ? 'Activée' : 'Désactivée');
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Modifier';
      edit.addEventListener('click', () => select(rule));
      row.append(edit);
      roster.append(row);
    }
    if (!rules.length) cell(roster, 'Aucune règle dans le brouillon.');
  }

  function select(rule) {
    selected = rule?.id;
    form.reset();
    if (rule) {
      for (const key of ['name','message','priority','mode','threshold','deadband','delay_ms']) {
        form.elements[key].value = rule[key];
      }
      form.elements.enabled.checked = rule.enabled;
    }
    form.elements.message.focus();
    feedback.textContent = rule ? 'Modification du brouillon en cours.' : '';
    setMode();
  }
  function setMode() {
    const numeric = ['high','low'].includes(form.elements.mode.value);
    form.elements.threshold.disabled = !numeric;
    form.elements.deadband.disabled = !numeric;
  }

  form.elements.mode.addEventListener('change', setMode);
  root.querySelector('[data-new-rule]').addEventListener('click', () => select());
  document.addEventListener('gaia:access', refreshUI);
  role.addEventListener('change', refreshUI);
  window.addEventListener('gaia-state', event => { state = event.detail.state; refreshUI(); });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!state || !canEdit()) return;
    const data = new FormData(form);
    const rules = state.project.alarm_rules || [];
    const id = selected || crypto.randomUUID();
    const rule = {
      id, name:data.get('name'), message:data.get('message'), priority:data.get('priority'),
      mode:data.get('mode'), threshold:Number(data.get('threshold') || 0),
      deadband:Number(data.get('deadband') || 0), delay_ms:Number(data.get('delay_ms') || 0),
      enabled:data.get('enabled') === 'on',
    };
    const project = structuredClone(state.project);
    project.alarm_rules = rules.some(item => item.id === id)
      ? rules.map(item => item.id === id ? rule : item) : [...rules, rule];
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const response = await fetch('/api/project', {method:'PUT', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({project, expected_revision:state.project_revision})});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Sauvegarde refusée.');
      state = result;
      refreshUI();
      select();
      feedback.textContent = 'Règle enregistrée. Publiez le brouillon dans Versions pour l’activer.';
    } catch (error) { feedback.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  refreshUI();
})();
