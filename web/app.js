import { messages } from './i18n.js';
import {
  evaluateScheme,
  loadSchemes,
  searchSchemes,
} from './services/scheme-service.js';

const locale = document.querySelector('#locale');
const query = document.querySelector('#query');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
const list = document.querySelector('#schemes');
let schemes = [];
let loadState = 'loading';
const lakshmirBhandarId = 'lakshmir_bhandar_v1';
const eligibilityForm = document.querySelector('#eligibility-form');
const eligibilityFeedback = document.querySelector('#eligibility-feedback');
const checkButton = eligibilityForm.querySelector('[type="submit"]');

const fieldNames = {
  state: 'State of residence',
  gender: 'Gender',
  age: 'Age',
  swasthya_sathi_enrolled: 'Swasthya Sathi enrolment',
  govt_employee_or_pensioner: 'Government employment or pension status',
};

const resultLabels = {
  eligible: 'Preliminarily eligible',
  not_eligible: 'Preliminarily not eligible',
  unknown: 'Needs more information',
};

let checkedProfile = null;

function readEligibilityProfile(form) {
  const profile = {};

  for (const [field, value] of new FormData(form)) {
    if (value === '') continue;

    if (field === 'age') {
      profile[field] = Number(value);
    } else if (value === 'true' || value === 'false') {
      profile[field] = value === 'true';
    } else {
      profile[field] = value;
    }
  }

  return profile;
}

function formatEligibility(result) {
  const label = resultLabels[result.status];

  if (result.status === 'unknown' && result.missing_fields?.length) {
    const fields = result.missing_fields.map(field => fieldNames[field] ?? field);
    return `${label}. Please provide ${fields.join(', ')}.`;
  }

  return label;
}

function schemeCard(scheme, language, labels) {
  const card = document.createElement('li');
  card.className = 'scheme';
  const heading = document.createElement('h2');
  const localizedName = scheme.localized_names[language];
  heading.lang = localizedName ? language : 'en';
  heading.textContent = localizedName || scheme.localized_names.en || scheme.id;
  const metadata = document.createElement('p');
  metadata.className = 'metadata';
  metadata.textContent = labels[scheme.jurisdiction] ?? scheme.jurisdiction;
  card.append(heading, metadata);

  if (scheme.benefits_summary) {
    const summary = document.createElement('p');
    summary.lang = 'en';
    summary.textContent = scheme.benefits_summary;
    if (language !== 'en') {
      const note = document.createElement('small');
      note.textContent = labels.english;
      card.append(note);
    }
    card.append(summary);
  }

  if (/^https?:\/\//i.test(scheme.sourceUrl ?? '')) {
    const source = document.createElement('a');
    source.href = scheme.sourceUrl;
    source.textContent = labels.source;
    source.setAttribute('aria-label', `${labels.source} — ${heading.textContent}`);
    card.append(source);
  }
  if (scheme.id === lakshmirBhandarId && checkedProfile !== null) {
  const result = document.createElement('p');
  result.lang = 'en';
  result.className = 'eligibility-result';
  result.textContent = formatEligibility(evaluateScheme(scheme, checkedProfile));
  card.append(result);}
  return card;
}

function render() {
  const language = locale.value;
  const labels = messages[language];
  const matches = searchSchemes(schemes, query.value);
  document.documentElement.lang = language;
  for (const element of document.querySelectorAll('[data-text]')) {
    element.textContent = labels[element.dataset.text];
  }
  retry.hidden = loadState !== 'error';
  status.textContent = loadState === 'ready'
    ? (matches.length ? labels.count(matches.length) : labels.empty)
    : labels[loadState];
  list.replaceChildren(...matches.map(scheme => schemeCard(scheme, language, labels)));
  const target = schemes.find(scheme => scheme.id === lakshmirBhandarId);
checkButton.disabled = loadState !== 'ready' || !target;

eligibilityFeedback.textContent = target && checkedProfile !== null
  ? formatEligibility(evaluateScheme(target, checkedProfile))
  : '';
}

async function refresh() {
  loadState = 'loading';
  render();
  try {
    schemes = await loadSchemes();
    loadState = 'ready';
  } catch {
    loadState = 'error';
  }
  render();
}

locale.addEventListener('change', render);
query.addEventListener('input', render);
retry.addEventListener('click', refresh);
eligibilityForm.addEventListener('submit', event => {
  event.preventDefault();
  checkedProfile = readEligibilityProfile(eligibilityForm);
  render();
});

function clearEligibilityResult() {
  checkedProfile = null;
  render();
}

eligibilityForm.addEventListener('input', clearEligibilityResult);
eligibilityForm.addEventListener('reset', clearEligibilityResult);
refresh();
