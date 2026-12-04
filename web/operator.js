(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  let state, page = 'overview', timer;
  let diagramSignature = '';
  const val = n => state?.points?.[n]?.value;
  const fmt = n => typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('fr-FR',{maximumFractionDigits:1}) : '—';
  const on = n => val(n) === true || val(n) === 1;
  const level = n => Math.round(Math.max(0, Math.min(100, Number(val(n)) || 0)) * 10) / 10;
  const esc = x => String(x ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function render() {
    for (const [id,n] of [['detail-t101','T101.Niveau'],['detail-t102','T102.Niveau'],['detail-flow','F101.Debit'],['detail-pressure','P101.Pression']]) $("#"+id).textContent=fmt(val(n));
    const signature = JSON.stringify([level('T101.Niveau'), level('T102.Niveau'), fmt(val('F101.Debit')),
      val('XV101.Ouverte'), val('P101.Marche'), val('P101.Defaut'), val('P102.Marche'), val('P102.Defaut')]);
    if (signature !== diagramSignature) {
      diagramSignature = signature;
    const tank=(x,id,label) => `<g><text x="${x+72}" y="77" class="svg-label" text-anchor="middle">${label}</text><text x="${x+72}" y="94" class="svg-id" text-anchor="middle">${id}</text><rect x="${x}" y="110" width="144" height="180" rx="9" fill="#f8fbf9" stroke="#768e87" stroke-width="3"/><rect x="${x+3}" y="${287-level(id.replace('-','')+'.Niveau')*1.74}" width="138" height="${level(id.replace('-','')+'.Niveau')*1.74}" fill="#83bac9"/><path d="M${x+3} ${287-level(id.replace('-','')+'.Niveau')*1.74}h138" stroke="#3585a1" stroke-width="3"/><text x="${x+72}" y="208" class="svg-reading" text-anchor="middle">${fmt(val(id.replace('-','')+'.Niveau'))} %</text><text x="${x+72}" y="315" class="svg-caption" text-anchor="middle">NIVEAU</text></g>`;
    const pump=(y,id) => `<g class="svg-button" data-pump="${id}" tabindex="0" role="button" aria-label="Ouvrir la fiche ${id}"><rect x="410" y="${y-32}" width="70" height="100" fill="transparent" pointer-events="all"/><circle cx="445" cy="${y}" r="28" fill="${on(id+'.Defaut')?'#f2d8d5':on(id+'.Marche')?'#d4e9e7':'#eef2ef'}" stroke="${on(id+'.Defaut')?'#ba3f3c':on(id+'.Marche')?'#3585a1':'#768e87'}" stroke-width="3"/><path d="M435 ${y-13}l22 13-22 13z" fill="${on(id+'.Marche')?'#3585a1':'#768e87'}"/><text x="445" y="${y+48}" text-anchor="middle" class="svg-id">${id.replace('P','P-')}</text><text x="445" y="${y+63}" text-anchor="middle" class="svg-caption">${on(id+'.Defaut')?'DÉFAUT':on(id+'.Marche')?'MARCHE':'ARRÊT'}</text></g>`;
    const synoptic = $('#operator-synoptic');
    const focused = synoptic.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
    synoptic.innerHTML=`<div class="synoptic-bar"><span>SCHÉMA DE PROCÉDÉ <b> / </b> TRANSFERT D’EAU</span><span>STATION 01 · VUE GÉNÉRALE</span></div><svg viewBox="0 0 1000 390" role="img" aria-label="Synoptique de transfert entre deux réservoirs, avec deux pompes et une vanne"><defs><pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="#dbe5df" stroke-width=".6"/></pattern></defs><rect width="1000" height="390" fill="url(#grid)"/><g fill="none" stroke="#768e87" stroke-width="8" stroke-linejoin="round"><path d="M184 248H280V155H417M280 248v42h137M473 155h86v93h82M473 290h86v-42M641 248h116"/></g><g fill="none" stroke="#3585a1" stroke-width="3" opacity=".8"><path d="M184 248H280V155H417M280 248v42h137M473 155h86v93h82M473 290h86v-42M641 248h116"/></g>${tank(40,'T-101','RÉSERVOIR AMONT')}${tank(757,'T-102','RÉSERVOIR AVAL')}${pump(155,'P101')}${pump(290,'P102')}<g class="svg-button" id="valve-node" tabindex="0" role="button" aria-label="Ouvrir la fiche vanne XV-101"><rect x="611" y="192" width="63" height="77" fill="transparent" pointer-events="all"/><path d="M627 231l30 34v-34l-30 34z" fill="${on('XV101.Ouverte')?'#b2d8d5':'#ead6b9'}" stroke="#526d65" stroke-width="2"/><text x="642" y="207" text-anchor="middle" class="svg-id">XV-101</text><text x="642" y="222" text-anchor="middle" class="svg-caption">${val('XV101.Ouverte') == null?'INDISPONIBLE':on('XV101.Ouverte')?'OUVERTE':'FERMÉE'}</text></g><g><rect x="525" y="48" width="135" height="58" rx="3" fill="#fff" stroke="#cbd8d1"/><text x="538" y="67" class="svg-caption">F-101 / DÉBIT</text><text x="538" y="91" class="svg-number">${fmt(val('F101.Debit'))} <tspan class="svg-caption">m³/h</tspan></text><path d="M592 106v49" stroke="#9baea7" stroke-dasharray="3 3"/></g><text x="30" y="370" class="svg-caption">GAÏA / POSTE DE CONDUITE</text><text x="970" y="370" text-anchor="end" class="svg-caption">SÉLECTIONNER UN ÉQUIPEMENT POUR AGIR</text></svg><div class="synoptic-foot"><span><i></i> CONDUITE DE TRANSFERT</span><span>● MARCHE &nbsp; ◯ ARRÊT &nbsp; <b>● DÉFAUT</b></span></div>`;
    if (focused) [...synoptic.querySelectorAll('[role="button"]')]
      .find(button => button.getAttribute('aria-label') === focused)?.focus({preventScroll:true});
    }
    if ($('#valve-dialog').open) {
      const signature = JSON.stringify([val('XV101.Ouverte'), state?.points?.['XV101.Ouverte']?.quality, canOperate()]);
      const body = $('#valve-content');
      if (body.dataset.signature !== signature) {
        const message = body.querySelector('[role="status"]')?.textContent || '';
        const wasFocused = document.activeElement?.id === 'valve-command';
        renderValve(message);
        body.dataset.signature = signature;
        if (wasFocused) $('#valve-command')?.focus({preventScroll:true});
      }
    }
  }
  function canOperate(){return window.gaiaAccess?.mode === 'protected' ? ['operator','engineer','admin'].includes(window.gaiaAccess.role) : $('#role').value !== 'lecture';}
  function renderValve(message='') { const p=state?.points?.['XV101.Ouverte']; const current=on('XV101.Ouverte'); $('#valve-content').innerHTML=`<p class="muted valve-sub">Surveillance et commande de la vanne de transfert.</p><div class="dialog-stats"><div class="dialog-stat"><span>ÉTAT</span><b>${p ? current?'Ouverte':'Fermée':'Indisponible'}</b></div><div class="dialog-stat"><span>QUALITÉ</span><b>${esc(p?.quality || '—')}</b></div></div><div class="dialog-actions"><button id="valve-command" class="action-button" ${!p?.writable || !canOperate()?'disabled':''}>${current?'FERMER LA VANNE':'OUVRIR LA VANNE'}</button></div><p class="dialog-message" role="status">${esc(message)}</p>`; }
  async function loadTrend() {
    const selector = $('#trend-select');
    const chart = $('#trend-chart');
    if (!selector || !chart) return;
    const name = selector.value;
    try {
      const response = await fetch('/api/history?name=' + encodeURIComponent(name) + '&limit=120', {cache:'no-store'});
      if (!response.ok) throw Error('Historique indisponible');
      const {samples = []} = await response.json();
      if (selector.value !== name) return;
      const valid = samples.filter(sample => sample.quality === 'good' && Number.isFinite(sample.value));
      if (!valid.length) { chart.textContent = 'Aucun échantillon valide pour ce point.'; return; }
      const values = valid.map(sample => sample.value);
      const start = samples[0].at;
      const span = Math.max(samples.at(-1).at - start, 1);
      const min = Math.min(...values);
      const max = Math.max(...values);
      let previous = null;
      const commands = [];
      for (const sample of samples) {
        if (sample.quality !== 'good' || !Number.isFinite(sample.value)) { previous = null; continue; }
        const x = 42 + (sample.at - start) / span * 716;
        const y = max === min ? 122.5 : 204 - (sample.value - min) / (max - min) * 164;
        const connected = previous !== null && sample.at - previous <= 15000;
        commands.push((connected ? 'L' : 'M') + x + ' ' + y);
        previous = sample.at;
      }
      chart.innerHTML = '<svg viewBox="0 0 800 245" role="img" aria-label="Historique de ' + esc(name)
        + '"><path d="M42 40H758M42 95H758M42 150H758M42 204H758" stroke="#dbe5df"/><path d="'
        + commands.join(' ') + '" fill="none" stroke="#3585a1" stroke-width="3"/><text x="42" y="230" class="svg-caption">'
        + esc(new Date(start).toLocaleTimeString('fr-CA')) + '</text><text x="758" y="230" text-anchor="end" class="svg-caption">'
        + esc(new Date(samples.at(-1).at).toLocaleTimeString('fr-CA')) + '</text><text x="758" y="26" text-anchor="end" class="svg-caption">MIN '
        + fmt(min) + ' / MAX ' + fmt(max) + '</text></svg>';
    } catch (error) { if (selector.value === name) chart.textContent = error.message; }
  }
  function trendView(){if (!$('#trend-select')) $('#trend-view').innerHTML=`<div class="section-heading"><div><span class="section-index">HISTORIQUE / PROCÉDÉ</span><h2>Tendances</h2></div><label class="trend-label">POINT <select id="trend-select"><option>P101.Pression</option><option>P102.Pression</option><option>T101.Niveau</option><option>T102.Niveau</option><option>F101.Debit</option></select></label></div><div class="trend-card"><div class="detail-head"><span>ÉVOLUTION DES MESURES</span><b>120 DERNIERS ÉCHANTILLONS</b></div><div id="trend-chart"></div></div>`;loadTrend();}
  async function gatewayView(){ $('#gateway-view').innerHTML='<div class="section-heading"><div><span class="section-index">SYSTÈME / COMMUNICATIONS</span><h2>Diagnostic de la passerelle</h2></div></div><div class="empty">Chargement…</div>'; try {const r=await fetch('/api/gateway');if(!r.ok)throw Error(r.status===403?'Diagnostic réservé aux ingénieurs.':'Diagnostic indisponible');const d=await r.json();$('#gateway-view').innerHTML=`<div class="section-heading"><div><span class="section-index">SYSTÈME / COMMUNICATIONS</span><h2>Diagnostic de la passerelle</h2></div><span class="operator-live"><i></i> SERVICE ACCESSIBLE</span></div><div class="gateway-stats">${[['SERVICE',d.service],['VERSION',d.release],['MODE',d.mode],['DURÉE DE SERVICE',`${d.uptime_s ?? '—'} s`],['STOCKAGE',typeof d.storage==='object'?JSON.stringify(d.storage):d.storage],['POINTS',d.points],['ALARMES ACTIVES',d.active_alarms],['VERSION ACTIVE',d.active_version]].map(([a,b])=>`<div><small>${a}</small><strong>${esc(b)}</strong></div>`).join('')}</div><div class="trend-card"><div class="detail-head"><span>ÉQUIPEMENTS CONNECTÉS</span><b>${(d.devices||[]).length} UNITÉS</b></div>${(d.devices||[]).map(x=>`<div class="gateway-row"><strong>${esc(x.name || x.id)}</strong><span>${esc(x.protocol)}</span><span>${esc(x.status)}</span><span>${esc(x.points)} points</span></div>`).join('') || '<div class="empty">Aucun équipement déclaré.</div>'}</div>`;try {const jr=await fetch('/api/journal?limit=40'); if(jr.ok){const j=await jr.json(); const section=document.createElement('div'); section.className='trend-card journal-card'; section.innerHTML=`<div class="detail-head"><span>JOURNAL D’EXPLOITATION</span><b>40 DERNIERS ÉVÉNEMENTS</b></div>${(j.events||[]).map(x=>`<div class="gateway-row"><strong>${esc(x.action)}</strong><span>${esc(x.target)}</span><span>${esc(x.actor)}</span><span>${esc(new Date(x.at).toLocaleString('fr-FR'))}</span></div>`).join('') || '<div class="empty">Aucun événement enregistré.</div>'}`; $('#gateway-view').append(section);}}catch {} }catch(e){$('#gateway-view .empty').textContent=e.message;}}
  window.addEventListener('gaia-state',e=>{state=e.detail.state;render();});window.addEventListener('gaia-page',e=>{page=e.detail;clearInterval(timer);if(page==='trends'){trendView();timer=setInterval(loadTrend,5000);}if(page==='gateway'){gatewayView();timer=setInterval(gatewayView,10000);}});
  document.addEventListener('change',e=>{if(e.target.id==='trend-select')loadTrend();});
  document.addEventListener('click',async e=>{if(e.target.closest('#valve-node')){renderValve();$('#valve-dialog').showModal();}if(e.target.id==='valve-close')$('#valve-dialog').close();if(e.target.id==='valve-command'){const p=state?.points?.['XV101.Ouverte'];if(!p?.writable||!canOperate())return;e.target.disabled=true;try{const r=await fetch('/api/command',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'XV101.Ouverte',value:!on('XV101.Ouverte'),revision:p.revision})});const d=await r.json();if(!r.ok)throw Error(d.error||d.message||'Commande refusée');state=d;render();renderValve('Commande transmise.');}catch(err){renderValve(err.message);}}});
  document.addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ') && e.target.matches('.svg-button')){e.preventDefault();e.target.dispatchEvent(new MouseEvent('click',{bubbles:true}));}});
})();
