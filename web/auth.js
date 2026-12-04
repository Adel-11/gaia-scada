(() => {
  'use strict';

  const header = document.querySelector('.top-actions');
  const profile = document.querySelector('.role-label');
  const control = document.createElement('button');
  const dialog = document.createElement('dialog');
  const roleLabels = { viewer:'Lecture', operator:'Opérateur', engineer:'Ingénieur', admin:'Administrateur' };
  const access = () => window.gaiaAccess;
  control.type = 'button';
  control.className = 'gaia-session-button';
  control.hidden = true;
  header.append(control);
  dialog.className = 'gaia-access';
  dialog.setAttribute('aria-label', 'Accès Gaia');
  document.body.append(dialog);

  function node(tag, text) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    return el;
  }

  function button(text, handler, parent) {
    const el = node('button', text);
    el.type = 'button';
    el.addEventListener('click', handler);
    parent.append(el);
    return el;
  }

  async function call(path, method = 'GET', body) {
    const options = { method, cache: 'no-store' };
    if (body !== undefined) {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(body);
    }
    const response = await fetch('/api/auth/' + path, options);
    const payload = response.status === 204 ? {} : await response.json();
    if (!response.ok) throw new Error(payload.error || 'Service d’accès indisponible.');
    return payload;
  }

  function setAccess(data) {
    const before = JSON.stringify(access());
    window.gaiaAccess = data;
    const protectedMode = data.mode === 'protected';
    control.hidden = !protectedMode;
    profile.hidden = protectedMode;
    document.documentElement.classList.toggle('gaia-locked', protectedMode && !data.authenticated);
    control.textContent = data.authenticated ? data.username : 'Connexion';
    if (before !== JSON.stringify(data)) document.dispatchEvent(new CustomEvent('gaia:access'));
  }

  function field(form, name, text, attrs) {
    const label = node('label', text);
    const input = node('input');
    input.name = name;
    Object.assign(input, attrs);
    label.append(input);
    form.append(label);
  }

  function options(form, name, selected) {
    const label = node('label', 'Rôle');
    const select = node('select');
    select.name = name;
    for (const [key, text] of Object.entries(roleLabels)) {
      const option = node('option', text);
      option.value = key;
      option.selected = key === selected;
      select.append(option);
    }
    label.append(select);
    form.append(label);
  }

  function submit(form, label, run) {
    const submit = node('button', label);
    submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      tell('');
      try { await run(Object.fromEntries(new FormData(form))); }
      catch (error) { tell(error.message); }
      finally { submit.disabled = false; }
    });
  }

  function tell(message) {
    const status = dialog.querySelector('[role="status"]');
    if (status) status.textContent = message;
  }

  function begin(title) {
    const heading = node('header');
    heading.append(node('h2', title));
    button('Fermer', () => dialog.close(), heading);
    const status = node('p');
    status.setAttribute('role', 'status');
    dialog.replaceChildren(heading, status);
    if (!dialog.open) dialog.showModal();
  }

  function login() {
    begin('Connexion à Gaia');
    const form = node('form');
    field(form, 'username', 'Compte', { required:true, autocomplete:'username', maxLength:64 });
    field(form, 'password', 'Mot de passe', { required:true, autocomplete:'current-password', type:'password' });
    submit(form, 'Se connecter', async data => {
      setAccess(await call('login', 'POST', data));
      dialog.close();
    });
    dialog.append(form);
    form.elements.username.focus();
  }

  async function accounts() {
    begin('Comptes de conduite');
    try {
      const reply = await call('users');
      const entries = Array.isArray(reply) ? reply : reply.users || [];
      const list = node('div');
      list.className = 'gaia-account-list';
      for (const account of entries) {
        const row = node('form');
        row.append(node('strong', account.username));
        options(row, 'role', account.role);
        field(row, 'enabled', 'Actif', { type:'checkbox', checked:account.enabled });
        submit(row, 'Appliquer', async data => {
          await call('users/' + encodeURIComponent(account.username), 'PATCH', { role:data.role, enabled:data.enabled === 'on' });
          await accounts();
          tell('Compte modifié.');
        });
        list.append(row);
      }
      const create = node('form');
      create.append(node('h3', 'Ajouter un compte'));
      field(create, 'username', 'Nom du compte', { required:true, maxLength:64 });
      field(create, 'password', 'Mot de passe initial', { required:true, type:'password', minLength:12, autocomplete:'new-password' });
      options(create, 'role', 'viewer');
      submit(create, 'Créer le compte', async data => {
        await call('users', 'POST', data);
        await accounts();
        tell('Compte créé.');
      });
      dialog.append(list, create);
    } catch (error) { tell(error.message); }
  }

  function session() {
    if (!access()?.authenticated) { login(); return; }
    begin(access().username);
    dialog.append(node('p', roleLabels[access().role]));
    if (access().role === 'admin') button('Gérer les comptes', accounts, dialog);
    button('Se déconnecter', async () => {
      try {
        await call('logout', 'POST');
        setAccess(await call('me'));
        dialog.close();
      } catch (error) { tell(error.message); }
    }, dialog);
    const form = node('form');
    form.append(node('h3', 'Modifier mon mot de passe'));
    field(form, 'current_password', 'Mot de passe actuel', { required:true, type:'password', autocomplete:'current-password' });
    field(form, 'new_password', 'Nouveau mot de passe', { required:true, type:'password', minLength:12, autocomplete:'new-password' });
    submit(form, 'Modifier', async data => {
      await call('password', 'POST', data);
      setAccess(await call('me'));
      login();
      tell('Mot de passe modifié. Connectez-vous de nouveau.');
    });
    dialog.append(form);
  }

  control.addEventListener('click', session);
  async function refresh() {
    try { setAccess(await call('me')); }
    catch (error) { if (dialog.open) tell(error.message); }
  }
  document.addEventListener('gaia:session-expired', refresh);
  refresh();
})();
