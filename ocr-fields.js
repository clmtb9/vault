// Extraction de champs depuis le texte OCR d'un document (CNI, passeport, permis, RIB, carte bancaire, sécu, impôts).
// Le texte OCR est « aplati » (retours à la ligne remplacés par des espaces) : on s'appuie donc sur les libellés
// imprimés sur les documents, et on ne remplit que ce qui est reconnu avec assez de certitude.

const MONTHS_FR = {
  janv: 1, janvier: 1, févr: 2, fevr: 2, février: 2, fevrier: 2, mars: 3, avr: 4, avril: 4, mai: 5, juin: 6,
  juil: 7, juillet: 7, août: 8, aout: 8, sept: 9, septembre: 9, oct: 10, octobre: 10, nov: 11, novembre: 11,
  déc: 12, dec: 12, décembre: 12, decembre: 12
};
const DATE_RE = /\b(\d{1,2})\s?[\/.\-]\s?(\d{1,2})\s?[\/.\-]\s?(\d{4}|\d{2})\b|\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})(?:er)?\s+(janv(?:ier)?|févr(?:ier)?|fevr(?:ier)?|mars|avr(?:il)?|mai|juin|juil(?:let)?|août|aout|sept(?:embre)?|oct(?:obre)?|nov(?:embre)?|déc(?:embre)?|dec(?:embre)?)\.?\s+(\d{4})\b|(?<!\d)(\d{2})\s(\d{2})\s((?:19|20)\d{2})(?!\d)/gi;

export function toIsoDate(y, m, d) {
  if (y < 100) y += 2000;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function findDatesInText(text) {
  const found = [];
  for (const m of text.matchAll(DATE_RE)) {
    let iso = null;
    if (m[1]) iso = toIsoDate(parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10));
    else if (m[4]) iso = toIsoDate(parseInt(m[4], 10), parseInt(m[5], 10), parseInt(m[6], 10));
    else if (m[7]) iso = toIsoDate(parseInt(m[9], 10), MONTHS_FR[m[8].toLowerCase().replace('.', '')], parseInt(m[7], 10));
    else if (m[10]) iso = toIsoDate(parseInt(m[12], 10), parseInt(m[11], 10), parseInt(m[10], 10));
    if (iso) found.push({ index: m.index, iso });
  }
  return found;
}

const formatDateFr = (iso) => { const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// Première date située juste après un libellé (ex: « Date de naissance 12 03 1985 »)
function dateAfter(text, labelRe, window = 50) {
  const re = new RegExp(labelRe.source, labelRe.flags.includes('g') ? labelRe.flags : labelRe.flags + 'g');
  const dates = findDatesInText(text);
  let best = null;
  for (const m of text.matchAll(re)) {
    const end = m.index + m[0].length;
    const next = dates.find((d) => d.index >= end - 1 && d.index - end <= window);
    if (next && (!best || end < best.end)) best = { end, iso: next.iso };
  }
  return best ? formatDateFr(best.iso) : null;
}

// --- Noms ---
const NAME_STOP = /^(?:sexe|sex|nationalit[ée]?|nationality|date|n[ée]e?|n°|no|taille|height|signature|lieu|place|valable|expir\w*|adresse|domicile|d[ée]livr\w*|autorit[ée]|authority|pr[ée]noms?(?:\(s\))?|given|names?|nom|surname|r[ée]publique|fran[çc]aise?|carte|passeport|passport|iban|bic|swift|domiciliation|rib|compte|code|banque|agence|guichet|cl[ée]|identit[ée]|of|de|du|la|le|and|et)$/i;
const CIVILITY = /^(?:m|mr|mme|mlle|monsieur|madame|mademoiselle)\.?$/i;

function takeWords(str, max = 4, { allowParticles = false } = {}) {
  const out = [];
  for (const raw of str.trim().split(' ')) {
    if (!raw) continue;
    const token = raw.replace(/,$/, '');
    if (CIVILITY.test(token)) continue;
    if (allowParticles && /^(?:de|du|des|la|le|van|von|ben|el|al)$/i.test(token) && out.length > 0) { out.push(token); continue; }
    if (NAME_STOP.test(token) || /[\d:\/]/.test(token) || !/^[A-Za-zÀ-ÿ'’\-]+$/.test(token)) break;
    out.push(token);
    if (out.length >= max) break;
  }
  return out;
}

function wordsAfter(text, labelRe, max, opts) {
  const m = labelRe.exec(text);
  if (!m) return [];
  return takeWords(text.slice(m.index + m[0].length), max, opts);
}

const SURNAME_RE = /(?<![A-Za-zÀ-ÿ])(?:nom|surname)(?:\s+d['’]usage)?(?:\s*\/\s*(?:surname|nom))?\s*:?\s*/i;
const GIVEN_RE = /(?<![A-Za-zÀ-ÿ])pr[ée]noms?(?:\s*\(s\))?(?:\s*\/\s*given\s+names?(?:\s*\(s\))?)?\s*:?\s*|(?<![A-Za-zÀ-ÿ])given\s+names?(?:\s*\(s\))?\s*:?\s*/i;

function extractPersonName(text) {
  const surname = wordsAfter(text, SURNAME_RE, 3, { allowParticles: true });
  const given = wordsAfter(text, GIVEN_RE, 4);
  const full = [...given, ...surname].join(' ').trim();
  return full || null;
}

const BIRTH_RE = /date\s+de\s+naiss(?:ance)?|n[ée]e?\s+le|date\s+of\s+birth|birth\s+date/i;
const ISSUED_RE = /date\s+(?:de\s+)?d[ée]livrance|d[ée]livr[ée]e?\s+le|date\s+of\s+issue|date\s+d['’]?[ée]mission|date\s+de\s+d[ée]livr/i;
const EXPIRES_RE = /date\s+d['’]?\s*expiration|date\s+of\s+expiry|expiry\s+date|valable\s+jusqu|valid\s+until|expire\w*/i;

function commonIdentity(text) {
  return {
    name: extractPersonName(text),
    birth: dateAfter(text, BIRTH_RE),
    issued: dateAfter(text, ISSUED_RE),
    expires: dateAfter(text, EXPIRES_RE)
  };
}

// --- Banques ---
const BANKS = [
  'BNP Paribas', 'Crédit Agricole', 'Société Générale', 'LCL', 'Caisse d’Epargne', 'Caisse d\'Epargne', 'Banque Populaire',
  'CIC', 'Crédit Mutuel', 'La Banque Postale', 'Banque Postale', 'Boursorama', 'Fortuneo', 'Hello bank', 'ING', 'Revolut',
  'N26', 'Qonto', 'Shine', 'Monabanq', 'Orange Bank', 'Nickel', 'HSBC', 'Crédit Coopératif', 'Banque Palatine', 'Arkéa',
  'Crédit du Nord', 'Banque Populaire', 'Trade Republic', 'Wise'
];

export function findBank(text) {
  const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, "'");
  const hay = norm(text);
  let best = null;
  for (const bank of BANKS) {
    const idx = hay.search(new RegExp(`(?<![a-z])${norm(bank).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`));
    if (idx !== -1 && (!best || idx < best.idx)) best = { idx, bank };
  }
  return best ? best.bank.replace('\'', '’') : null;
}

// --- RIB ---
function ibanValid(compact) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

function findIban(text) {
  const upper = text.toUpperCase();
  for (const m of upper.matchAll(/\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,3})?)\b/g)) {
    const compact = m[1].replace(/\s/g, '');
    for (let len = Math.min(34, compact.length); len >= 15; len--) {
      if (ibanValid(compact.slice(0, len))) return compact.slice(0, len);
    }
  }
  // IBAN français lu avec une erreur d'OCR : on le propose tout de même (l'utilisateur vérifie)
  const loose = upper.match(/\bFR\d{2}(?:\s?[A-Z0-9]{4}){5}\s?[A-Z0-9]{3}\b/);
  return loose ? loose[0].replace(/\s/g, '') : null;
}

const formatIban = (iban) => iban.replace(/(.{4})/g, '$1 ').trim();

function findBic(text, ibanCountry) {
  const upper = text.toUpperCase();
  const labeled = upper.match(/(?:BIC|SWIFT)(?:\s*\/\s*SWIFT)?(?:\s+CODE)?\s*:?\s*([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/);
  if (labeled) return labeled[1];
  if (ibanCountry) {
    const bare = upper.match(new RegExp(`\\b[A-Z]{4}${ibanCountry}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\\b`));
    if (bare) return bare[0];
  }
  return null;
}

function extractRib(text) {
  const iban = findIban(text);
  const holder = wordsAfter(text, /(?:titulaire(?:\s+du\s+compte)?|intitul[ée]\s+du\s+compte|nom\s+du\s+titulaire)\s*:?\s*/i, 4, { allowParticles: true });
  return {
    holder: holder.length >= 2 ? holder.join(' ') : null,
    iban: iban ? formatIban(iban) : null,
    bic: findBic(text, iban ? iban.slice(0, 2) : null),
    bank: findBank(text)
  };
}

// --- Carte bancaire ---
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

const CARD_STOP = /^(?:carte|visa|mastercard|master|cb|banque|debit|d[ée]bit|credit|cr[ée]dit|valid|thru|valable|jusqu|end|premier|classic|gold|platinum|contactless|electron|maestro|paiement)$/i;

function extractCard(text) {
  let number = null;
  let numberEnd = 0;
  for (const m of text.matchAll(/\b(\d{4})[ -]?(\d{4})[ -]?(\d{4})[ -]?(\d{4})\b/g)) {
    const digits = m.slice(1, 5).join('');
    if (luhn(digits)) { number = m.slice(1, 5).join(' '); numberEnd = m.index + m[0].length; break; }
  }
  if (!number) return {};

  const expiryRe = /(?<!\d)(0[1-9]|1[0-2])\s?[\/-]\s?(\d{2})(?!\d)/g;
  let expiry = null;
  let expiryEnd = numberEnd;
  for (const m of text.matchAll(expiryRe)) {
    if (m.index >= numberEnd - 1 || !expiry) {
      expiry = `${m[1]}/${m[2]}`;
      expiryEnd = m.index + m[0].length;
      if (m.index >= numberEnd - 1) break;
    }
  }

  const holderTokens = [];
  for (const raw of text.slice(expiryEnd).trim().split(' ')) {
    if (CIVILITY.test(raw)) continue;
    if (!/^[A-ZÀ-Ý][A-ZÀ-Ý'’\-]+$/.test(raw) || CARD_STOP.test(raw)) break;
    holderTokens.push(raw);
    if (holderTokens.length >= 4) break;
  }

  const cvv = text.match(/(?:cvv2?|cvc2?|cryptogramme|code\s+de\s+s[ée]curit[ée])\D{0,12}(\d{3,4})(?!\d)/i);
  return {
    number,
    expiry,
    holder: holderTokens.length >= 2 ? holderTokens.join(' ') : null,
    cvv: cvv ? cvv[1] : null,
    bank: findBank(text)
  };
}

// --- Pièces d'identité ---
function extractCni(text) {
  const id = commonIdentity(text);
  let number = null;
  const labeled = text.match(/(?:n°|num[ée]ro|(?<![A-Za-z])no\.?|document\s+n[o°]\.?)\s*(?:du\s+document\s*|de\s+la\s+carte\s*)?:?\s*([A-Z0-9]{9,12})\b/i);
  if (labeled && (labeled[1].match(/\d/g) || []).length >= 6) number = labeled[1].toUpperCase();
  if (!number) {
    const twelve = text.match(/(?<![\d])(\d{12})(?![\d])/);
    if (twelve) number = twelve[1];
  }
  return { number, ...id };
}

function extractPassport(text) {
  const id = commonIdentity(text);
  const number = (text.toUpperCase().match(/\b(\d{2}[A-Z]{2}\d{5})\b/) || [])[1]
    || ((text.match(/(?:passeport|passport)\s*(?:n[o°]\.?|num[ée]ro)\s*:?\s*([A-Z0-9]{8,9})\b/i) || [])[1] || null);
  const place = wordsAfter(text, /(?:lieu\s+de\s+naissance|place\s+of\s+birth)(?:\s*\/\s*place\s+of\s+birth)?\s*:?\s*/i, 3, { allowParticles: true });
  return { number, ...id, birthPlace: place.length ? place.join(' ') : null };
}

function extractPermis(rawText) {
  const id = commonIdentity(rawText);
  const out = { ...id };
  // Les repères numérotés du permis (« 3. 12/03/1985 ») se confondent avec des dates : on les transforme en « 3: »
  const text = rawText.replace(/(^|\s)(\d{1,2}[ab]?)\.\s+/gi, '$1$2: ');
  const num = text.match(/(?:^|\s)5:\s*([0-9A-Z]{9,15})\b/);
  if (num && /\d{6}/.test(num[1])) out.number = num[1];

  const names = text.match(/(?:^|\s)1:\s*([A-Za-zÀ-ÿ'’\- ]{2,40}?)\s+2:\s*([A-Za-zÀ-ÿ'’\- ,]{2,40}?)\s+3:/);
  if (names) out.name = `${names[2].split(',')[0].trim()} ${names[1].trim()}`;

  const birth = dateAfter(text, /(?:^|\s)3:\s*/, 30);
  const issued = dateAfter(text, /(?:^|\s)4a:\s*/i, 30);
  const expires = dateAfter(text, /(?:^|\s)4b:\s*/i, 30);
  if (birth) out.birth = birth;
  if (issued) out.issued = issued;
  if (expires) out.expires = expires;
  return out;
}

function extractSecu(text) {
  const out = { name: extractPersonName(text), birth: dateAfter(text, BIRTH_RE) };
  const m = text.match(/(?<!\d)([12])\s?(\d{2})\s?(0[1-9]|1[0-2]|[2-9]\d)\s?(\d{2}|2[AB])\s?(\d{3})\s?(\d{3})(?:\s?(\d{2}))?(?!\d)/i);
  if (m) {
    out.number = `${m[1]} ${m[2]} ${m[3]} ${m[4].toUpperCase()} ${m[5]} ${m[6]}`;
    if (m[7]) out.key = m[7];
  }
  return out;
}

function extractImpots(text) {
  const out = {};
  const labeled = text.match(/(?:num[ée]ro\s+fiscal|n°\s*fiscal|identifiant\s+fiscal|\bSPI\b)\D{0,25}(\d{13})(?!\d)/i);
  if (labeled) out.number = labeled[1];
  else if (/imp[ôo]ts?|DGFIP|avis\s+d['’]imposition/i.test(text)) {
    const bare = text.match(/(?<!\d)(\d{13})(?!\d)/);
    if (bare) out.number = bare[1];
  }
  const rfr = text.match(/revenu\s+fiscal\s+de\s+r[ée]f[ée]rence\D{0,25}?(\d[\d\s]{2,11}\d)\s*(?:€|euros?)?/i);
  if (rfr) out.rfr = rfr[1].replace(/\s/g, ' ').trim();
  return out;
}

// Libellés des champs des modèles de fiche (NOTE_TEMPLATES) correspondant à chaque information extraite
const TEMPLATE_FIELDS = {
  rib: {
    extract: extractRib,
    labels: { holder: 'Titulaire du compte', iban: 'IBAN', bic: 'Code BIC / SWIFT', bank: 'Nom de la banque' }
  },
  cb: {
    extract: extractCard,
    labels: { holder: 'Nom du titulaire', number: 'Numéro de carte', cvv: 'Code de sécurité (CVV)', expiry: 'Date d’expiration (MM/AA)', bank: 'Banque émettrice' }
  },
  cni: {
    extract: extractCni,
    labels: { number: 'Numéro d’identification', name: 'Prénom et nom', birth: 'Date de naissance (JJ/MM/AAAA)', issued: 'Date d’émission', expires: 'Date d’expiration' }
  },
  passeport: {
    extract: extractPassport,
    labels: { number: 'Numéro de passeport', name: 'Prénom et nom', birth: 'Date de naissance', birthPlace: 'Lieu de naissance', issued: 'Date d’émission', expires: 'Date d’expiration' }
  },
  permis: {
    extract: extractPermis,
    labels: { number: 'Numéro de permis', name: 'Prénom et nom', birth: 'Date de naissance', issued: 'Date d’émission', expires: 'Date d’expiration' }
  },
  secu: {
    extract: extractSecu,
    labels: { number: 'Numéro de sécurité sociale', key: 'Clé (2 chiffres)', name: 'Prénom et nom', birth: 'Date de naissance' }
  },
  impots: {
    extract: extractImpots,
    labels: { number: 'Numéro fiscal (13 chiffres)', rfr: 'Revenu Fiscal de Référence (RFR)' }
  }
};

export function supportsOcrFill(templateId) {
  return Boolean(TEMPLATE_FIELDS[templateId]);
}

export const OCR_FILL_LABELS = Object.fromEntries(
  Object.entries(TEMPLATE_FIELDS).map(([id, def]) => [id, Object.values(def.labels)])
);

// Retourne { libellé du champ de la fiche: valeur } pour les informations reconnues
export function extractTemplateFields(templateId, text) {
  const def = TEMPLATE_FIELDS[templateId];
  const source = flat(text);
  if (!def || !source) return {};
  const raw = def.extract(source);
  const out = {};
  for (const [key, label] of Object.entries(def.labels)) {
    const value = raw[key];
    if (value) out[label] = String(value).trim();
  }
  return out;
}
