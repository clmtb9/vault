const API_URL = 'https://vaultns4fnm0pvd-vault-auth.functions.fnc.fr-par.scw.cloud';
const RP_ID = 'clmtb9.github.io';

let sessionToken = null;
let masterKey = null;
let vaultIndex = [];
let webauthnLib = null;

async function getWebAuthn() {
  if (!webauthnLib) {
    webauthnLib = await import('https://esm.sh/@simplewebauthn/browser@10.0.0');
  }
  return webauthnLib;
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/vault/sw.js').catch(() => {});
}

const bufToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const bufToB64Url = (buf) => bufToB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64ToBuf = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

async function deriveWrappingKey(prfOutput) {
  const keyMaterial = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('coffre-prf-salt'), info: new Uint8Array() },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptData(key, arrayBuffer) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return combined.buffer;
}

async function decryptData(key, combinedBuffer) {
  const data = new Uint8Array(combinedBuffer);
  const iv = data.slice(0, 12);
  const ciphertext = data.slice(12);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
}

async function apiCall(payload) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {})
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Erreur serveur');
  return res.json();
}

async function s3Upload(fileKey, arrayBuffer) {
  const { url } = await apiCall({ action: 'presign', operation: 'put', fileKey });
  const res = await fetch(url, { method: 'PUT', body: arrayBuffer });
  if (!res.ok) throw new Error('Échec upload S3');
}

async function s3Download(fileKey) {
  const { url } = await apiCall({ action: 'presign', operation: 'get', fileKey });
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Échec téléchargement S3');
  return res.arrayBuffer();
}

// Navigation immédiate entre les vues
document.getElementById('btn-show-setup').onclick = () => {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('setup-view').classList.remove('hidden');
};

document.getElementById('btn-back-login').onclick = () => {
  document.getElementById('setup-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
};

document.getElementById('btn-gen-master').onclick = async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const raw = await crypto.subtle.exportKey('raw', key);
  document.getElementById('master-key-input').value = bufToB64(raw);
};

document.getElementById('btn-unlock').onclick = async () => {
  const status = document.getElementById('login-status');
  try {
    status.textContent = '0/5 Chargement module biométrique...';
    const { startAuthentication } = await getWebAuthn();

    status.textContent = '1/5 Demande de défi...';
    const { options, challengeToken } = await apiCall({ action: 'auth-challenge' });

    status.textContent = '2/5 Attente empreinte + PRF...';
    options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
    const credential = await startAuthentication(options);
    const prfResult = credential.clientExtensionResults?.prf?.results?.first;
    if (!prfResult) throw new Error('Votre navigateur/appareil ne supporte pas WebAuthn PRF.');

    status.textContent = '3/5 Vérification signature serveur...';
    const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
    sessionToken = authRes.sessionToken;

    status.textContent = '4/5 Téléchargement de votre Clé Maître...';
    const wrappingKey = await deriveWrappingKey(prfResult);
    const wrappedMasterBuf = await s3Download(`keys/${credential.id}.enc`);
    if (!wrappedMasterBuf) throw new Error('Clé Maître introuvable pour cet appareil. Passez par "Initialiser".');

    status.textContent = '5/5 Déchiffrement du coffre...';
    const rawMasterKey = await decryptData(wrappingKey, wrappedMasterBuf);
    masterKey = await crypto.subtle.importKey('raw', rawMasterKey, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

    await loadVault();
    status.textContent = '';
    document.getElementById('login-view').classList.add('hidden');
    document.getElementById('vault-view').classList.remove('hidden');
  } catch (e) {
    status.textContent += ' -> ÉCHEC : ' + e.message;
  }
};

document.getElementById('btn-register-passkey').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    status.textContent = 'Chargement module biométrique...';
    const { startRegistration } = await getWebAuthn();

    const name = document.getElementById('setup-username').value || 'Clément';
    const challenge = bufToB64Url(crypto.getRandomValues(new Uint8Array(32)));
    const reg = await startRegistration({
      challenge,
      rp: { name: 'Vault Clmtb9', id: RP_ID },
      user: { id: bufToB64Url(crypto.getRandomValues(new Uint8Array(16))), name, displayName: name },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
      extensions: { prf: {} }
    });

    const { userEntry } = await apiCall({ action: 'reg-verify', challenge, credential: reg });
    document.getElementById('setup-output').classList.remove('hidden');
    document.getElementById('public-key-json').value = JSON.stringify(userEntry);
    status.textContent = 'Passkey enregistrée ! Copiez le JSON ci-dessus dans Scaleway.';
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
};

document.getElementById('btn-bind-master').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    const masterB64 = document.getElementById('master-key-input').value.trim();
    if (!masterB64) throw new Error('Renseignez la Clé Maître.');

    status.textContent = '0/5 Chargement module biométrique...';
    const { startAuthentication } = await getWebAuthn();

    status.textContent = '1/5 Demande de défi...';
    const { options, challengeToken } = await apiCall({ action: 'auth-challenge' });

    status.textContent = '2/5 Attente empreinte + PRF...';
    options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
    const credential = await startAuthentication(options);

    const prfOutput = credential.clientExtensionResults?.prf?.results?.first;
    if (!prfOutput) throw new Error('Extension PRF absente (navigateur ou clé non compatible PRF).');

    status.textContent = '3/5 Vérification signature serveur...';
    const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
    sessionToken = authRes.sessionToken;

    status.textContent = '4/5 Chiffrement Clé Maître...';
    const wrappingKey = await deriveWrappingKey(prfOutput);
    const wrappedMaster = await encryptData(wrappingKey, b64ToBuf(masterB64));

    status.textContent = '5/5 Envoi vers S3...';
    await s3Upload(`keys/${credential.id}.enc`, wrappedMaster);

    status.textContent = 'Appareil lié avec succès ! Vous pouvez revenir et déverrouiller.';
  } catch (e) {
    status.textContent += ' -> ÉCHEC : ' + e.message;
  }
};

async function loadVault() {
  const encIndex = await s3Download('index.json.enc');
  if (encIndex) {
    const decIndex = await decryptData(masterKey, encIndex);
    vaultIndex = JSON.parse(new TextDecoder().decode(decIndex));
  } else {
    vaultIndex = [];
  }
  renderFiles();
}

async function saveIndex() {
  const encoded = new TextEncoder().encode(JSON.stringify(vaultIndex));
  const encrypted = await encryptData(masterKey, encoded);
  await s3Upload('index.json.enc', encrypted);
}

document.getElementById('btn-add-file').onclick = () => document.getElementById('file-input').click();

document.getElementById('file-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = `Chiffrement et envoi de ${file.name}...`;
    const buffer = await file.arrayBuffer();
    const encrypted = await encryptData(masterKey, buffer);
    const fileId = crypto.randomUUID();

    await s3Upload(`files/${fileId}.enc`, encrypted);
    await loadVault();
    vaultIndex.push({ id: fileId, name: file.name, type: file.type, size: file.size, date: new Date().toLocaleDateString('fr-FR') });
    await saveIndex();
    renderFiles();
    status.textContent = 'Document chiffré et synchronisé.';
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  }
};

function renderFiles() {
  const list = document.getElementById('file-list');
  document.getElementById('file-count').textContent = vaultIndex.length;
  list.innerHTML = '';
  vaultIndex.forEach((f) => {
    const div = document.createElement('div');
    div.className = 'file-item';
    div.innerHTML = `<div><strong>${f.name}</strong><br><small style="color:#94a3b8">${f.date} • ${(f.size/1024).toFixed(1)} Ko</small></div>`;
    const actions = document.createElement('div');

    const btnDl = document.createElement('button');
    btnDl.textContent = 'Ouvrir';
    btnDl.style.width = 'auto';
    btnDl.style.marginRight = '6px';
    btnDl.onclick = async () => {
      const enc = await s3Download(`files/${f.id}.enc`);
      const dec = await decryptData(masterKey, enc);
      const blob = new Blob([dec], { type: f.type || 'application/octet-stream' });
      window.open(URL.createObjectURL(blob), '_blank');
    };

    const btnDel = document.createElement('button');
    btnDel.textContent = '✕';
    btnDel.className = 'danger';
    btnDel.onclick = async () => {
      if (!confirm(`Supprimer ${f.name} ?`)) return;
      await apiCall({ action: 'presign', operation: 'delete', fileKey: `files/${f.id}.enc` }).then(r => fetch(r.url, { method: 'DELETE' }));
      vaultIndex = vaultIndex.filter(item => item.id !== f.id);
      await saveIndex();
      renderFiles();
    };

    actions.append(btnDl, btnDel);
    div.appendChild(actions);
    list.appendChild(div);
  });
}

document.getElementById('btn-share-key').onclick = async () => {
  const raw = await crypto.subtle.exportKey('raw', masterKey);
  prompt('Copiez cette Clé Maître et transmettez-la de manière sécurisée au 2e utilisateur :', bufToB64(raw));
};
