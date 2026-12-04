(() => {
  'use strict';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  let state = null, selectedPump = null, dialogRevision = null, lastError = '', fetching = false;
  const role = () => $('#role').value;
  const canOperate = () => role() !== 'lecture';
  const canEdit = () => role() === 'ingenieur';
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
  async function post(url, body) { return request(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)}); }
  async function refresh() {
    if (fetching) return;
    fetching = true;
    try { state = await request('/api/state', {cache:'no-store'}); $('#connection-label').textContent = 'Connectée · données en direct'; $('#connection-short').textContent = 'EN DIRECT'; render(); if (lastError === 'connection') { notice(''); lastError = ''; } }
    catch { $('#connection-label').textContent = 'Connexion interrompue'; $('#connection-short').textContent = 'HORS LIGNE'; lastError = 'connection'; notice('Connexion à la passerelle interrompue. Nouvelle tentative en cours.', true); }
    finally { fetching = false; }
  }
  function displayQuality(name) { const q = point(name).quality; return q && !/^good$/i.test(String(q)) ? `<span class="quality-bad">${escapeHtml(q)}</span>` : 'Bonne'; }
  function pumpCard(id) { const on = isOn(`${id}.Marche`), fault = isOn(`${id}.Defaut`); return `<button class="pump-card" data-pump="${id}"><span class="card-icon">◉</span><span class="card-body"><strong>${id.replace('P','P-')}</strong><small>${id === 'P101' ? 'Pompe principale' : 'Pompe secondaire'} · ${fault ? 'Défaut' : on ? 'En marche' : 'À l’arrêt'}</small></span><span class="card-value">VITESSE<strong>${escapeHtml(value(`${id}.Vitesse`))} <small>%</small></strong></span><span>↗</span></button>`; }
  function render() {
    if (!state) return;
    const active = activeAlarms();
    $('#running-count').innerHTML = `${['P101','P102'].filter(p => isOn(`${p}.Marche`)).length} <small>/ 02</small>`;
    $('#alarm-count').textContent = active.length; $('#nav-alarm-count').textContent = String(active.length).padStart(2,'0');
    $('#revision').textContent = state.revision ?? '—'; $('#footer-revision').textContent = `RÉV. ${state.revision ?? '—'}`;
    for (const p of ['P101','P102']) { const node = $(`#node-${p}`); node.textContent = isOn(`${p}.Defaut`) ? 'DÉFAUT' : isOn(`${p}.Marche`) ? 'EN MARCHE' : 'ARRÊT'; node.classList.toggle('quality-bad', isOn(`${p}.Defaut`)); }
    $('#pump-cards').innerHTML = ['P101','P102'].map(pumpCard).join('');
    $('#equipment-cards').innerHTML = ['P101','P102'].map(pumpCard).join('') + instanceTable();
    $('#alarm-ribbon').classList.toggle('has-alarms', active.length > 0);
    $('#ribbon-title').textContent = active.length ? `${active.length} alarme${active.length > 1 ? 's' : ''} active${active.length > 1 ? 's' : ''}` : 'Aucune alarme active';
    $('#ribbon-detail').textContent = active.length ? alarmName(active[0]) : 'L’installation est sous surveillance';
    $('#alarm-table').innerHTML = active.length ? `<div class="alarm-row header"><span>ÉTAT</span><span>DESCRIPTION</span><span>SOURCE / PRIORITÉ</span><span>ACTION</span></div>${active.map((a,i) => `<div class="alarm-row"><span><b class="status-dot orange"></b>${acknowledged(a) ? 'Acquittée' : 'À acquitter'}</span><strong>${escapeHtml(alarmName(a))}</strong><span>${escapeHtml(a.source ?? a.priority ?? 'Station 01')}</span><button data-ack="${escapeHtml(alarmId(a,i))}" ${acknowledged(a) || !canOperate() ? 'disabled' : ''}>${acknowledged(a) ? 'ACQUITTÉE' : 'ACQUITTER'}</button></div>`).join('')}` : '<div class="empty"><strong>Tout est calme.</strong>Aucune alarme active sur cette station.</div>';
    $('#editor-open').disabled = !canEdit(); $('#editor-open').title = canEdit() ? '' : 'Disponible avec le profil Ingénieur';
    renderSynoptic();
  }
  function instanceTable() { const instances = state?.project?.instances || []; if (!instances.length) return ''; return `<div class="instance-list"><span class="section-index">INSTANCES / LIAISONS</span><h3>Objets du projet</h3>${instances.map(instance => `<div><b>${escapeHtml(instance.id)}</b><span>${escapeHtml(instance.type || 'Objet')}</span><small>${escapeHtml(Object.entries(instance.bindings || {}).map(([a,b]) => `${a} → ${b}`).join(' · ') || 'Aucune liaison')}</small></div>`).join('')}</div>`; }
  function renderSynoptic() {
    const shapes = state?.project?.shapes;
    let box = $('#custom-synoptic');
    if (!Array.isArray(shapes) || !shapes.length) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('section'); box.id = 'custom-synoptic'; box.className = 'custom-synoptic'; $('.process-card').after(box); }
    const svg = 'http://www.w3.org/2000/svg'; box.replaceChildren();
    const heading = document.createElement('div'); heading.className = 'custom-heading'; heading.innerHTML = '<div><span class="section-index">VUE PERSONNALISÉE</span><h2>Synoptique du projet</h2></div><span class="section-caption">DESSIN ENREGISTRÉ</span>'; box.append(heading);
    const canvas = document.createElementNS(svg, 'svg'); canvas.setAttribute('viewBox','0 0 960 540'); canvas.setAttribute('role','img'); canvas.setAttribute('aria-label','Synoptique personnalisé');
    for (const s of shapes) { if (!['rect','ellipse','line','text','path'].includes(s.type)) continue; const el = document.createElementNS(svg, s.type); const x = Number(s.x)||0, y = Number(s.y)||0, w = Number(s.w)||0, h = Number(s.h)||0; if(s.type==='rect'){el.setAttribute('x',x);el.setAttribute('y',y);el.setAttribute('width',Math.max(0,w));el.setAttribute('height',Math.max(0,h));} if(s.type==='ellipse'){el.setAttribute('cx',x+w/2);el.setAttribute('cy',y+h/2);el.setAttribute('rx',Math.abs(w/2));el.setAttribute('ry',Math.abs(h/2));} if(s.type==='line'){el.setAttribute('x1',x);el.setAttribute('y1',y);el.setAttribute('x2',x+w);el.setAttribute('y2',y+h);} if(s.type==='path')el.setAttribute('d',s.d||''); if(s.type==='text'){el.setAttribute('x',x);el.setAttribute('y',y);el.textContent=s.binding ? String(value(s.binding, s.text || '—')) : (s.text || '');} el.setAttribute('fill',s.fill || (s.type==='line'?'none':'#8fc5a9')); el.setAttribute('stroke',s.stroke || '#397a64'); el.setAttribute('stroke-width','2'); if(s.binding){const title=document.createElementNS(svg,'title');title.textContent=`${s.binding} : ${value(s.binding)}`;el.append(title);} canvas.append(el); }
    box.append(canvas);
  }
  function showPump(id) { selectedPump = id; dialogRevision = point(`${id}.Consigne`).revision; $('#dialog-title').textContent = `Pompe ${id.replace('P','P-')}`; $('#dialog-subtitle').textContent = `${id === 'P101' ? 'Pompe principale' : 'Pompe secondaire'} · Commande et surveillance en temps réel.`; renderDialog(); if (!$('#pump-dialog').open) $('#pump-dialog').showModal(); }
  function renderDialog(message = '') { if (!selectedPump) return; const id = selectedPump; const on = isOn(`${id}.Marche`); $('#dialog-content').innerHTML = `<div class="dialog-stats"><div class="dialog-stat"><span>ÉTAT</span><b>${on ? 'Marche' : 'Arrêt'}</b></div><div class="dialog-stat"><span>VITESSE</span><b>${escapeHtml(value(`${id}.Vitesse`))} %</b></div><div class="dialog-stat"><span>QUALITÉ</span><b>${displayQuality(`${id}.Vitesse`)}</b></div></div><div class="dialog-actions"><button class="action-button" data-command="${id}.Marche" data-value="${!on}" ${canOperate()?'':'disabled'}>${on ? 'ARRÊTER LA POMPE' : 'DÉMARRER LA POMPE'}</button><button class="action-button secondary" data-demo="${id}.Defaut" ${canOperate()?'':'disabled'}>${isOn(`${id}.Defaut`) ? 'EFFACER LE DÉFAUT SIMULÉ' : 'SIMULER UN DÉFAUT'}</button></div><form class="setpoint" id="setpoint-form"><label for="setpoint-input">CONSIGNE DE VITESSE · %</label><div class="setpoint-row"><input id="setpoint-input" type="number" min="0" max="100" step="any" value="${escapeHtml(value(`${id}.Consigne`, 0))}" ${canOperate()?'':'disabled'} required><button class="action-button" ${canOperate()?'':'disabled'}>APPLIQUER</button></div></form><p class="dialog-message" role="status">${escapeHtml(message)}</p>`; }
  async function command(name, newValue, revision) { if (!canOperate()) return; try { await post('/api/command',{name,value:newValue,revision}); await refresh(); if (selectedPump) { dialogRevision = point(`${selectedPump}.Consigne`).revision; renderDialog('Commande transmise.'); } } catch (e) { if (e.status === 409) { await refresh(); if (selectedPump) { dialogRevision = point(`${selectedPump}.Consigne`).revision; renderDialog('La valeur a changé depuis l’ouverture. Vérifiez la nouvelle consigne avant de réessayer.'); } } else if (selectedPump) $('.dialog-message').textContent = e.message; else notice(e.message,true); } }
  function navigate(page) { $$('.page').forEach(el => el.hidden = el.id !== `${page}-page`); $$('.nav[data-page]').forEach(el => el.classList.toggle('active',el.dataset.page === page)); const labels={overview:['Vue d’ensemble','Surveillez les équipements et l’état de votre installation.'],equipment:['Équipements','Retrouvez les équipements et leurs liaisons.'],alarms:['Alarmes','Suivez et acquittez les alarmes de la station.']}; $('#page-title').innerHTML = `${labels[page][0]}<span>.</span>`; $('#page-subtitle').textContent = labels[page][1]; $('#crumb').textContent = labels[page][0].toUpperCase(); }
  document.addEventListener('click', async e => { const nav=e.target.closest('[data-page], [data-goto]'); if(nav){navigate(nav.dataset.page || nav.dataset.goto);return;} const pump=e.target.closest('[data-pump]'); if(pump){showPump(pump.dataset.pump);return;} const ack=e.target.closest('[data-ack]'); if(ack && canOperate()){try{await post('/api/alarms/ack',{id:ack.dataset.ack});await refresh();}catch(err){notice(err.message,true);}return;} const cmd=e.target.closest('[data-command]'); if(cmd){await command(cmd.dataset.command,cmd.dataset.value==='true',point(cmd.dataset.command).revision);return;} const demo=e.target.closest('[data-demo]'); if(demo && canOperate()){try{await post('/api/demo/toggle',{name:demo.dataset.demo});await refresh();renderDialog('État de démonstration mis à jour.');}catch(err){$('.dialog-message').textContent=err.message;}} });
  document.addEventListener('submit',e=>{if(e.target.id==='setpoint-form'){e.preventDefault();command(`${selectedPump}.Consigne`,Number($('#setpoint-input').value),dialogRevision);}});
  $('#dialog-close').addEventListener('click',()=>$('#pump-dialog').close()); $('#pump-dialog').addEventListener('close',()=>{selectedPump=null;});
  $('#role').addEventListener('change',()=>{render();if(selectedPump)renderDialog();});
  $('#editor-open').addEventListener('click',()=>{if(!canEdit())return;if(typeof window.openEditor==='function')window.openEditor(state,()=>refresh());else notice('L’éditeur est momentanément indisponible.',true);});
  function updateClock(){const now=new Date();$('#clock').textContent=now.toLocaleTimeString('fr-FR');$('#date').textContent=now.toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long',year:'numeric'});} updateClock();setInterval(updateClock,1000); refresh();setInterval(refresh,2000);
})();
