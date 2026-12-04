(() => {
  'use strict';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  let lastVersionList = '';
  let synopticView = '';
  let synopticSignature = '';
  let alarmMarkup = '';
  let requestGeneration = 0;
  let connected = false;
  let state = null, selectedPump = null, dialogRevision = null, dialogMapping = '', lastError = '', fetching = false;
  const role = () => $('#role').value;
  const canOperate = () => window.gaiaAccess?.mode === 'protected' ? ['operator','engineer','admin'].includes(window.gaiaAccess.role) : role() !== 'lecture';
  const canEdit = () => window.gaiaAccess?.mode === 'protected' ? ['engineer','admin'].includes(window.gaiaAccess.role) : role() === 'ingenieur';
  const point = name => state?.points?.[name] || {};
  const value = (name, fallback = '—') => point(name).value ?? fallback;
  const isOn = name => { const v = value(name, false); return v === true || v === 1 || v === 'true' || v === '1'; };
  const alarms = () => Array.isArray(state?.alarms) ? state.alarms : Object.values(state?.alarms || {});
  const activeAlarms = () => alarms().filter(a => a.active !== false && a.state !== 'cleared' && a.state !== 'Clear');
  const alarmId = (a, i) => a.id ?? a.name ?? i;
  const alarmName = a => a.message ?? a.label ?? a.name ?? a.source ?? a.id ?? 'Alarme';
  const acknowledged = a => !!(a.acknowledged ?? a.acked ?? a.ack);
  function notice(message, error = false) { const el = $('#notice'); el.textContent = message; el.hidden = !message; el.style.background = error ? '#fff0e5' : '#edf6eb'; }
  async function request(url, options) { const res = await fetch(url, options); let data; try { data = await res.json(); } catch { data = {}; } if (!res.ok) throw Object.assign(new Error(data.error || data.message || `Erreur ${res.status}`), {status:res.status}); return data; }
  async function post(url, body) {
    const snapshot = await request(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
    requestGeneration += 1;
    receive(snapshot);
    return snapshot;
  }
  function receive(snapshot) {
    state = snapshot;
    render();
    window.dispatchEvent(new CustomEvent('gaia-state', {detail:{state, connected}}));
  }
  function deployedProject() {
    return state?.versions?.find(version => version.id === state.active_version)?.project;
  }
  function binding(id, key) {
    const defaults = {run:'Marche', fault:'Defaut', pressure:'Pression', speed:'Vitesse', setpoint:'Consigne'};
    const project = deployedProject();
    if (!project) return `${id}.${defaults[key]}`;
    const instance = project.instances?.find(item => item.id === id);
    return typeof instance?.bindings?.[key] === 'string' ? instance.bindings[key] : '';
  }
  const bound = (id, key) => binding(id, key);
  const bindingSignature = id => JSON.stringify(['run','fault','pressure','speed','setpoint'].map(key => bound(id,key)));
  function writable(id, key) {
    const name = bound(id,key), target = state?.points?.[name];
    const suffix = key === 'run' ? '.Marche' : key === 'setpoint' ? '.Consigne' : '';
    return canOperate() && !!target?.writable && !!suffix && name.endsWith(suffix) && (key === 'run' ? typeof target.value === 'boolean' : typeof target.value === 'number');
  }
  const canSimulateFault = id => canEdit() && /^(P101|P102)\.Defaut$/.test(bound(id,'fault')) && !!state?.points?.[bound(id,'fault')];
  async function refresh() {
    if (fetching) return;
    if (window.gaiaAccess?.mode === 'protected' && !window.gaiaAccess.authenticated) {
      state = null;
      $('#connection-label').textContent = 'Connexion requise';
      $('#connection-short').textContent = 'SESSION FERMÉE';
      lastError = 'connection';
      notice('Connectez-vous pour accéder aux données de conduite.', true);
      return;
    }
    fetching = true;
    const generation = requestGeneration;
    try { const snapshot = await request('/api/state?compact=true', {cache:'no-store'}); connected = true; if (generation === requestGeneration) receive(snapshot); $('#connection-label').textContent = 'Connectée · données en direct'; $('#connection-short').textContent = 'EN DIRECT'; if (lastError === 'connection') { notice(''); lastError = ''; } }
    catch (error) { connected = false;
      if (error.status === 401) {
        state = null;
        $('#connection-label').textContent = 'Connexion requise';
        $('#connection-short').textContent = 'SESSION FERMÉE';
        lastError = 'connection';
        notice('Connectez-vous pour accéder aux données de conduite.', true);
        document.dispatchEvent(new CustomEvent('gaia:session-expired'));
        return;
      }
      refreshDialogStats(); $('#connection-label').textContent = 'Connexion interrompue'; $('#connection-short').textContent = 'HORS LIGNE'; lastError = 'connection'; notice('Connexion à la passerelle interrompue. Nouvelle tentative en cours.', true); }
    finally { fetching = false; }
  }
  function displayQuality(name) { if (!connected) return '<span class="quality-bad">Périmée</span>'; const q = point(name).quality; if (!state?.points?.[name]) return '<span class="quality-bad">Indisponible</span>'; return q && !/^good$/i.test(String(q)) ? `<span class="quality-bad">${escapeHtml(q)}</span>` : 'Bonne'; }
  function pumpCard(id) { const on = isOn(bound(id,'run')), fault = isOn(bound(id,'fault')); return `<button class="pump-card" data-pump="${id}"><span class="card-icon">◉</span><span class="card-body"><strong>${id.replace('P','P-')}</strong><small>${id === 'P101' ? 'Pompe principale' : 'Pompe secondaire'} · ${fault ? 'Défaut' : on ? 'En marche' : 'À l’arrêt'}</small></span><span class="card-value">VITESSE<strong>${escapeHtml(value(bound(id,'speed')))} <small>%</small></strong></span><span>↗</span></button>`; }
  function render() {
    if (!state) return;
    const active = activeAlarms();
    $('#running-count').innerHTML = `${['P101','P102'].filter(p => isOn(bound(p,'run'))).length} <small>/ 02</small>`;
    $('#alarm-count').textContent = active.length; $('#nav-alarm-count').textContent = String(active.length).padStart(2,'0');
    $('#revision').textContent = state.active_version ?? '—'; $('#footer-revision').textContent = `RÉV. ${state.revision ?? '—'}`;
    for (const p of ['P101','P102']) { const node = $(`#node-${p}`); if (!node) continue; node.textContent = isOn(bound(p,'fault')) ? 'DÉFAUT' : isOn(bound(p,'run')) ? 'EN MARCHE' : 'ARRÊT'; node.classList.toggle('quality-bad', isOn(bound(p,'fault'))); }
    $('#pump-cards').innerHTML = ['P101','P102'].map(pumpCard).join('');
    $('#equipment-cards').innerHTML = ['P101','P102'].map(pumpCard).join('') + instanceTable();
    $('#alarm-ribbon').classList.toggle('has-alarms', active.length > 0);
    $('#ribbon-title').textContent = active.length ? `${active.length} alarme${active.length > 1 ? 's' : ''} active${active.length > 1 ? 's' : ''}` : 'Aucune alarme active';
    $('#ribbon-detail').textContent = active.length ? alarmName(active[0]) : 'L’installation est sous surveillance';
    const severity = {Critique:4, Haute:3, Moyenne:2, Basse:1};
    const pending = alarms().filter(event => event.active || !acknowledged(event))
      .sort((a,b) => Number(b.active) - Number(a.active)
        || (severity[b.priority] || 0) - (severity[a.priority] || 0) || b.at - a.at);
    const columns = '<div class="alarm-row header"><span>ÉTAT</span><span>DESCRIPTION</span><span>SOURCE / PRIORITÉ</span><span>ACTION</span></div>';
    const rows = pending.map(event => {
      const ack = acknowledged(event);
      const phase = event.active ? 'Active' : 'Terminée';
      return '<div class="alarm-row"><span><b class="status-dot '
        + (event.active ? 'orange' : 'green') + '"></b>' + phase
        + (ack ? ' · acquittée' : ' · à acquitter') + '</span><strong>' + escapeHtml(alarmName(event))
        + '</strong><span>' + escapeHtml([event.name,event.priority].filter(Boolean).join(' · '))
        + '</span><button data-ack="' + escapeHtml(alarmId(event)) + '" '
        + (ack || !canOperate() ? 'disabled' : '') + '>' + (ack ? 'ACQUITTÉE' : 'ACQUITTER') + '</button></div>';
    }).join('');
    const nextAlarmMarkup = pending.length ? columns + rows : '<div class="empty">Aucune alarme active ou à acquitter.</div>';
    if (nextAlarmMarkup !== alarmMarkup) {
      alarmMarkup = nextAlarmMarkup;
      $('#alarm-table').innerHTML = alarmMarkup;
    }
    $('#editor-open').disabled = !canEdit(); $('#editor-open').title = canEdit() ? '' : 'Disponible avec le profil Ingénieur';
    renderSynoptic();
    renderVersions();
    refreshDialogStats();
  }
  function instanceTable() { const instances = (deployedProject() || (state?.active_version == null ? state?.project : null))?.instances || []; if (!instances.length) return ''; return `<div class="instance-list"><span class="section-index">INSTANCES / LIAISONS</span><h3>Objets du projet</h3>${instances.map(instance => `<div><b>${escapeHtml(instance.id)}</b><span>${escapeHtml(instance.type || 'Objet')}</span><small>${escapeHtml(Object.entries(instance.bindings || {}).map(([a,b]) => `${a} → ${b}`).join(' · ') || 'Aucune liaison')}</small></div>`).join('')}</div>`; }
  function renderSynoptic() {
    const project = deployedProject();
    const choices = [{id:'', name:'Vue principale', shapes:project?.shapes || []}, ...(project?.views || [])]
      .filter(view => view.shapes.length);
    let box = $('#custom-synoptic');
    if (!choices.length) { if (box) box.remove(); synopticSignature = ''; return; }
    const active = choices.find(view => view.id === synopticView) || choices[0];
    synopticView = active.id;
    const {shapes} = active;
    const signature = JSON.stringify([state.active_version, choices.map(view => [view.id,view.name]),
      active.id, shapes.map(shape => shape.binding ? value(shape.binding, null) : null)]);
    if (signature === synopticSignature && box) return;
    synopticSignature = signature;
    if (!box) { box = document.createElement('section'); box.id = 'custom-synoptic'; box.className = 'custom-synoptic'; $('.process-card').after(box); }
    const svg = 'http://www.w3.org/2000/svg'; box.replaceChildren();
    const heading = document.createElement('div'); heading.className = 'custom-heading'; heading.innerHTML = '<div><span class="section-index">VUE PERSONNALISÉE</span><h2>Synoptique du projet</h2></div><span class="section-caption">DESSIN ENREGISTRÉ</span>'; box.append(heading);
    if (choices.length > 1) {
      const switcher = document.createElement('select');
      switcher.setAttribute('aria-label', 'Vue publiée');
      for (const choice of choices) {
        const option = document.createElement('option');
        option.value = choice.id;
        option.textContent = choice.name;
        switcher.append(option);
      }
      switcher.value = active.id;
      switcher.addEventListener('change', () => {
        synopticView = switcher.value;
        renderSynoptic();
        box.querySelector('select')?.focus();
      });
      heading.append(switcher);
    } else {
      heading.querySelector('h2').textContent = active.name;
    }
    const canvas = document.createElementNS(svg, 'svg'); canvas.setAttribute('viewBox','0 0 960 540'); canvas.setAttribute('role','img'); canvas.setAttribute('aria-label','Synoptique personnalisé');
    for (const shape of shapes) {
      if (!['rect', 'ellipse', 'line', 'text', 'path'].includes(shape.type)) continue;
      const element = document.createElementNS(svg, shape.type);
      const x = number(shape.x), y = number(shape.y);
      const width = number(shape.w), height = number(shape.h);
      let geometry;
      switch (shape.type) {
        case 'rect':
          geometry = {x, y, width: Math.max(0, width), height: Math.max(0, height)};
          break;
        case 'ellipse':
          geometry = {cx: x + width / 2, cy: y + height / 2,
            rx: Math.abs(width / 2), ry: Math.abs(height / 2)};
          break;
        case 'line':
          geometry = {x1:x, y1:y, x2:x + width, y2:y + height};
          break;
        case 'path':
          geometry = {d: typeof shape.d === 'string' ? shape.d : '',
            transform: 'translate(' + x + ' ' + y + ') scale(' + number(shape.pathScale, 1) + ')'};
          break;
        case 'text': {
          const alphabetic = shape.textBaseline === 'alphabetic';
          geometry = {x, y: alphabetic ? y : y + height / 2,
            'dominant-baseline': alphabetic ? 'alphabetic' : 'middle',
            'font-size': number(shape.fontSize, 20), 'font-family': 'sans-serif'};
          element.textContent = shape.binding ? String(value(shape.binding, shape.text || '—')) : (shape.text || '');
          break;
        }
      }
      const boundValue = shape.binding ? value(shape.binding, null) : null;
      const fill = shape.type !== 'text' && boundValue === false && shape.fill !== 'none' ? '#75837b' : shape.fill;
      const appearance = {
        fill: paint(fill, shape.type === 'line' ? 'none' : '#8fc5a9'),
        stroke: paint(shape.stroke, '#397a64'),
        'stroke-width': Math.max(0, number(shape.strokeWidth, shape.type === 'line' ? 4 : shape.type === 'text' ? 0 : 2)),
      };
      for (const [key, attrValue] of Object.entries({...geometry, ...appearance})) element.setAttribute(key, attrValue);
      if (shape.binding) {
        const title = document.createElementNS(svg, 'title');
        title.textContent = shape.binding + ' : ' + value(shape.binding);
        element.append(title);
      }
      canvas.append(element);
    }
    box.append(canvas);
  }
  function number(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }
  function paint(value, fallback) {
    return typeof value === 'string' && /^(none|transparent|#[\da-f]{3,8}|[a-z]{1,20})$/i.test(value) ? value : fallback;
  }
  function renderVersions() {
    const signature = JSON.stringify([state.active_version, state.pending_version, canEdit(), (state.versions || []).map(v => [v.id,v.mode])]);
    if (signature === lastVersionList) return;
    lastVersionList = signature;
    $('#publish-version').disabled = !canEdit();
    $('#publish-cold').disabled = !canEdit();
    $('#pending-version-status').textContent = state.pending_version == null ? 'Aucune activation en attente de redémarrage.' : `Version ${state.pending_version} préparée : elle deviendra active au prochain redémarrage du serveur. La version active reste en service jusque-là.`;
    const versions = [...(state.versions || [])].reverse();
    $('#versions-table').innerHTML = versions.length ? versions.map(v => { const phase = state.active_version === v.id ? 'Active' : state.pending_version === v.id ? 'En attente de redémarrage' : v.mode === 'draft' || v.mode === 'save' ? 'Brouillon' : 'Inactive'; const deletable = canEdit() && v.id !== state.active_version && v.id !== state.pending_version; return `<div class="alarm-row version-row"><b>Version ${escapeHtml(v.id)}</b><span>${escapeHtml(new Date(v.created_at).toLocaleString('fr-CA'))}</span><span>${phase}</span><div class="version-row-actions"><button data-restore="${escapeHtml(v.id)}" ${canEdit() ? '' : 'disabled'}>Charger au brouillon</button><button class="delete-version" data-delete-version="${escapeHtml(v.id)}" aria-label="Supprimer la version ${escapeHtml(v.id)}, ${phase}" ${deletable ? '' : 'disabled'} title="${deletable ? 'Supprimer cette version' : 'Version active ou en attente protégée, ou profil ingénieur requis'}">Supprimer</button></div></div>`; }).join('') : '<div class="empty">Aucune version enregistrée.</div>';
  }
  async function changeVersion(id) {
    if (!canEdit()) return;
    try {
      if (id) {
        await post(`/api/versions/${id}/restore`, {});
        notice(`Version ${id} chargée au brouillon. Publie le brouillon pour l’activer.`);
      } else {
        await post('/api/versions', {mode:'hot', expected_revision:state.project_revision});
        notice(`Version ${state.active_version} activée.`);
      }
    } catch (error) { notice(error.message, true); }
  }
  async function stageCold() {
    if (!canEdit()) return;
    try { await post('/api/versions', {mode:'cold', expected_revision:state.project_revision}); notice(`Version ${state.pending_version} préparée pour le prochain redémarrage du serveur. La version active reste en service jusque-là.`); }
    catch (error) { notice(error.message, true); }
  }
  async function deleteVersion(id) {
    if (!canEdit()) return;
    const version = (state.versions || []).find(v => String(v.id) === id);
    if (!version || version.id === state.active_version || version.id === state.pending_version) { notice('Cette version est active, en attente ou indisponible : suppression impossible.', true); return; }
    const phase = version.mode === 'draft' || version.mode === 'save' ? 'brouillon' : 'inactive';
    if (!window.confirm(`Supprimer définitivement la version ${version.id} (${phase}) de l’historique ?`)) return;
    try { receive(await request(`/api/versions/${encodeURIComponent(id)}`, {method:'DELETE'})); notice(`Version ${version.id} (${phase}) supprimée.`); }
    catch (error) { notice(error.message, true); await refresh(); }
  }
  function refreshDialogStats() {
    if (!selectedPump || !$('#dialog-live-state')) return;
    const quality = $('#dialog-live-quality');
    if (quality) quality.innerHTML = displayQuality(bound(selectedPump,'speed'));
    if (bindingSignature(selectedPump) !== dialogMapping) {
      dialogMapping = bindingSignature(selectedPump);
      dialogRevision = point(bound(selectedPump,'setpoint')).revision;
      renderDialog('Les liaisons actives ont changé. Vérifiez les nouvelles valeurs avant de commander.');
      return;
    }
    $('#dialog-live-state').textContent = isOn(bound(selectedPump,'fault')) ? 'Défaut' : isOn(bound(selectedPump,'run')) ? 'Marche' : 'Arrêt';
    $('#dialog-live-pressure').textContent = `${value(bound(selectedPump,'pressure'))} bar`;
    const runButton = $('[data-command]', $('#dialog-content'));
    if (runButton) { const on = isOn(bound(selectedPump,'run')); runButton.dataset.value = String(!on); runButton.textContent = on ? 'ARRÊTER LA POMPE' : 'DÉMARRER LA POMPE'; runButton.disabled = !writable(selectedPump,'run'); }
  }
  function showPump(id) { selectedPump = id; dialogMapping = bindingSignature(id); dialogRevision = point(bound(id,'setpoint')).revision; $('#dialog-title').textContent = `Pompe ${id.replace('P','P-')}`; $('#dialog-subtitle').textContent = `${id === 'P101' ? 'Pompe principale' : 'Pompe secondaire'} · Commande et surveillance en temps réel.`; renderDialog(); if (!$('#pump-dialog').open) $('#pump-dialog').showModal(); }
  function renderDialog(message = '') { if (!selectedPump) return; const id = selectedPump; const on = isOn(bound(id,'run')); $('#dialog-content').innerHTML = `<div class="dialog-stats"><div class="dialog-stat"><span>ÉTAT</span><b id="dialog-live-state">${isOn(bound(id,'fault')) ? 'Défaut' : on ? 'Marche' : 'Arrêt'}</b></div><div class="dialog-stat"><span>PRESSION</span><b id="dialog-live-pressure">${escapeHtml(value(bound(id,'pressure')))} bar</b></div><div class="dialog-stat"><span>QUALITÉ</span><b id="dialog-live-quality">${displayQuality(bound(id,'speed'))}</b></div></div><div class="dialog-actions"><button class="action-button" data-command="${escapeHtml(bound(id,'run'))}" data-value="${!on}" ${writable(id,'run')?'':'disabled'} title="${writable(id,'run')?'':'Écriture non disponible pour cette liaison'}">${on ? 'ARRÊTER LA POMPE' : 'DÉMARRER LA POMPE'}</button><button class="action-button secondary" data-demo="${escapeHtml(bound(id,'fault'))}" ${canSimulateFault(id)?'':'disabled'} title="${canSimulateFault(id)?'':'Simulation réservée à l’ingénieur et aux défauts natifs'}">${isOn(bound(id,'fault')) ? 'EFFACER LE DÉFAUT SIMULÉ' : 'SIMULER UN DÉFAUT'}</button></div><form class="setpoint" id="setpoint-form"><label for="setpoint-input">CONSIGNE DE PRESSION · BAR (0 À 10)</label><div class="setpoint-row"><input id="setpoint-input" type="number" min="0" max="10" step="any" value="${escapeHtml(value(bound(id,'setpoint'), 0))}" ${writable(id,'setpoint')?'':'disabled'} required><button class="action-button" title="${writable(id,'setpoint')?'':'Écriture non disponible pour cette liaison'}" ${writable(id,'setpoint')?'':'disabled'}>APPLIQUER</button></div></form><p class="dialog-message" role="status">${escapeHtml(message)}</p>`; }
  async function command(name, newValue, revision) { if (!canOperate()) return; try { await post('/api/command',{name,value:newValue,revision}); await refresh(); if (selectedPump) { dialogRevision = point(bound(selectedPump,'setpoint')).revision; renderDialog('Commande transmise.'); } } catch (e) { if (e.status === 409) { await refresh(); if (selectedPump) { dialogRevision = point(bound(selectedPump,'setpoint')).revision; renderDialog(e.message.includes('obsolète') ? 'La valeur a changé depuis l’ouverture. Vérifiez la nouvelle consigne avant de réessayer.' : e.message); } } else if (selectedPump) $('.dialog-message').textContent = e.message; else notice(e.message,true); } }
  function navigate(page) { $$('.page').forEach(el => el.hidden = el.id !== `${page}-page`); $$('.nav[data-page]').forEach(el => el.classList.toggle('active',el.dataset.page === page)); const labels={overview:['Vue d’ensemble','Surveillez les équipements et l’état de votre installation.'],trends:['Tendances','Historique des valeurs de procédé.'],gateway:['Passerelle','État des communications et des services.'],equipment:['Équipements','Retrouvez les équipements et leurs liaisons.'],alarms:['Alarmes','Suivez et acquittez les alarmes de la station.'],versions:['Versions','Consultez, restaurez et activez les versions de configuration.']}; $('#page-title').innerHTML = `${labels[page][0]}<span>.</span>`; $('#page-subtitle').textContent = labels[page][1]; $('#crumb').textContent = labels[page][0].toUpperCase(); window.dispatchEvent(new CustomEvent('gaia-page',{detail:page})); }
  document.addEventListener('click', async e => { const deletion=e.target.closest('[data-delete-version]'); if(deletion){await deleteVersion(deletion.dataset.deleteVersion);return;} if(e.target.closest('#publish-cold')){await stageCold();return;} const version=e.target.closest('[data-restore], #publish-version'); if(version){await changeVersion(version.dataset.restore);return;} const nav=e.target.closest('[data-page], [data-goto]'); if(nav){navigate(nav.dataset.page || nav.dataset.goto);return;} const pump=e.target.closest('[data-pump]'); if(pump){showPump(pump.dataset.pump);return;} const ack=e.target.closest('[data-ack]'); if(ack && canOperate()){try{await post('/api/alarms/ack',{id:ack.dataset.ack});await refresh();}catch(err){notice(err.message,true);}return;} const cmd=e.target.closest('[data-command]'); if(cmd && selectedPump && bindingSignature(selectedPump) === dialogMapping && writable(selectedPump,'run') && cmd.dataset.command === bound(selectedPump,'run')){await command(cmd.dataset.command,cmd.dataset.value==='true',point(cmd.dataset.command).revision);return;} const demo=e.target.closest('[data-demo]'); if(demo && selectedPump && canSimulateFault(selectedPump) && demo.dataset.demo === bound(selectedPump,'fault')){try{await post('/api/demo/toggle',{name:demo.dataset.demo});await refresh();renderDialog('État de démonstration mis à jour.');}catch(err){$('.dialog-message').textContent=err.message;}} });
  document.addEventListener('submit',e=>{if(e.target.id==='setpoint-form'){e.preventDefault();if (selectedPump && writable(selectedPump,'setpoint') && bindingSignature(selectedPump) === dialogMapping) command(bound(selectedPump,'setpoint'),Number($('#setpoint-input').value),dialogRevision);}});
  $('#dialog-close').addEventListener('click',()=>$('#pump-dialog').close()); $('#pump-dialog').addEventListener('close',()=>{selectedPump=null;});
  $('#role').addEventListener('change',()=>{render();if(selectedPump)renderDialog();}); document.addEventListener('gaia:access',()=>{render();if(selectedPump)renderDialog();refresh();});
  $('#editor-open').addEventListener('click',()=>{if(!canEdit())return;if(typeof window.openEditor==='function')window.openEditor(state,()=>refresh());else notice('L’éditeur est momentanément indisponible.',true);});
  function updateClock(){const now=new Date();$('#clock').textContent=now.toLocaleTimeString('fr-FR');$('#date').textContent=now.toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long',year:'numeric'});} updateClock();setInterval(updateClock,1000); refresh();setInterval(refresh,1000);
})();
