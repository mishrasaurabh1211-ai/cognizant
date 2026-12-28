import { messages } from './i18n.js';
import {
  collectEligibilityFields,
  evaluateScheme,
  loadFieldCatalog,
  loadSchemes,
  searchSchemes,
} from './services/scheme-service.js';

const locale = document.querySelector('#locale');
const query = document.querySelector('#query');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
const list = document.querySelector('#schemes');

const form = document.querySelector('#eligibility-form');
const schemeSelect = document.querySelector('#eligibility-scheme');
const fields = document.querySelector('#eligibility-fields');
const feedback = document.querySelector('#eligibility-feedback');
const checkButton = form.querySelector('[type="submit"]');

const resultLabels = {
  eligible: 'Preliminarily eligible',
  not_eligible: 'Preliminarily not eligible',
  unknown: 'Needs more information',
};

let schemes = [];
let fieldCatalog = {};
let loadState = 'loading';
let profile = {};
let checkedProfile = null;

function getSelectedScheme() {
  return schemes.find(scheme => scheme.id === schemeSelect.value);
}

function schemeName(scheme, language) {
  return scheme.localized_names?.[language]
    ?? scheme.localized_names?.en
    ?? scheme.id;
}

function fieldLabel(key, language) {
  const label = fieldCatalog[key]?.label;
  return label?.[language] ?? label?.en ?? key;
}

function renderSchemeOptions() {
  const previousSelection = schemeSelect.value || 'lakshmir_bhandar_v1';

  schemeSelect.replaceChildren(...schemes.map(scheme => new Option(
    schemeName(scheme, locale.value),
    scheme.id
  )));

  if (schemes.some(scheme => scheme.id === previousSelection)) {
    schemeSelect.value = previousSelection;
  }

  schemeSelect.disabled = loadState !== 'ready' || schemes.length === 0;
}

function createFieldInput(field) {
  if (field.value_type === 'number') {
    const input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';

    if (field.min != null) input.min = field.min;
    if (field.max != null) input.max = field.max;

    return input;
  }

  const select = document.createElement('select');
  select.lang = 'en';
  select.add(new Option('Unanswered', ''));

  if (field.value_type === 'boolean') {
    select.add(new Option('Yes', 'true'));
    select.add(new Option('No', 'false'));
  } else {
   for (const value of field.allowed_values) {
  const label = value
    .replaceAll('_', ' ')
    .replace(/\b[a-z]/g, letter => letter.toUpperCase());

  select.add(new Option(label, value));
}
  }

  return select;
}

function renderEligibilityFields() {
  fields.replaceChildren();
  checkButton.disabled = true;

  const scheme = getSelectedScheme();
  if (loadState !== 'ready' || !scheme) return;

  const questions = [];

  for (const key of collectEligibilityFields(scheme.eligibility)) {
    const field = fieldCatalog[key];

    if (!field) {
      const error = document.createElement('p');
      error.lang = 'en';
      error.textContent = 'Questions are unavailable for this scheme.';
      fields.append(error);
      return;
    }

    const label = document.createElement('label');
    label.textContent = fieldLabel(key, locale.value);
    label.lang = field.label?.[locale.value] ? locale.value : 'en';

    const input = createFieldInput(field);
    input.name = key;
    input.value = profile[key] ?? '';

    label.append(input);
    questions.push(label);
  }

  fields.replaceChildren(...questions);
  checkButton.disabled = false;
}

function renderEligibilityResult(container, scheme) {
  container.replaceChildren();
  if (!scheme || checkedProfile === null) return;

  const result = evaluateScheme(scheme, checkedProfile);
  const label = document.createElement('span');
  label.lang = 'en';
  label.textContent = resultLabels[result.status];
  container.append(label);

  if (result.status === 'unknown' && result.missing_fields?.length) {
    const prompt = document.createElement('span');
    prompt.lang = 'en';
    prompt.textContent = '. Missing information: ';
    container.append(prompt);

    for (const [index, key] of result.missing_fields.entries()) {
      if (index > 0) container.append(', ');

      const name = document.createElement('span');
      name.lang = fieldCatalog[key]?.label?.[locale.value]
        ? locale.value
        : 'en';
      name.textContent = fieldLabel(key, locale.value);
      container.append(name);
    }
  }
}

function schemeCard(scheme, language, labels) {
  const card = document.createElement('li');
  card.className = 'scheme';

  const heading = document.createElement('h2');
  heading.lang = scheme.localized_names?.[language] ? language : 'en';
  heading.textContent = schemeName(scheme, language);

  const metadata = document.createElement('p');
  metadata.className = 'metadata';
  metadata.textContent = labels[scheme.jurisdiction] ?? scheme.jurisdiction;
  card.append(heading, metadata);

  const localizedSummary = scheme.localized_benefits_summary?.[language];
  const summaryText = localizedSummary
    || scheme.localized_benefits_summary?.en
    || scheme.benefits_summary;

  if (summaryText) {
    if (!localizedSummary && language !== 'en') {
      const note = document.createElement('small');
      note.textContent = labels.english;
      card.append(note);
    }

    const summary = document.createElement('p');
    summary.lang = localizedSummary ? language : 'en';
    summary.textContent = summaryText;
    card.append(summary);
  }

  if (checkedProfile !== null) {
    const result = document.createElement('p');
    result.className = 'eligibility-result';
    renderEligibilityResult(result, scheme);
    card.append(result);
  }

  if (/^https?:\/\//i.test(scheme.sourceUrl ?? '')) {
    const source = document.createElement('a');
    source.href = scheme.sourceUrl;
    source.textContent = labels.source;
    source.setAttribute('aria-label', `${labels.source} — ${heading.textContent}`);
    card.append(source);
  }

  return card;
}

function renderApplicationGuidance() {
  const panel = document.querySelector('#application-guidance');
  const scheme = getSelectedScheme();

  panel.replaceChildren();
  panel.hidden = true;
  if (!scheme) return;

  const mandatory = scheme.documents?.mandatory ?? [];
  const optional = scheme.documents?.optional ?? [];
  const offlineSteps = scheme.offline_steps ?? [];
  const hasApplicationLink = /^https?:\/\//i.test(scheme.application_link ?? '');

  if (!mandatory.length && !optional.length && !offlineSteps.length && !hasApplicationLink) {
    return;
  }

  const heading = document.createElement('h3');
  heading.textContent = 'Documents and how to apply';
  panel.append(heading);

  for (const [title, documents] of [
    ['Required documents', mandatory],
    ['Additional documents', optional],
  ]) {
    if (!documents.length) continue;

    const subheading = document.createElement('h4');
    subheading.textContent = title;
    const checklist = document.createElement('ul');

    for (const documentName of documents) {
      const item = document.createElement('li');
      item.textContent = documentName;
      checklist.append(item);
    }

    panel.append(subheading, checklist);
  }

  if (hasApplicationLink) {
    const link = document.createElement('a');
    link.href = scheme.application_link;
    link.textContent = 'Open official application site';
    panel.append(link);
  }

  if (offlineSteps.length) {
    const subheading = document.createElement('h4');
    subheading.textContent = 'How to apply offline';
    const steps = document.createElement('ol');

    for (const step of offlineSteps) {
      const item = document.createElement('li');
      item.textContent = [step.office_type, step.procedure].filter(Boolean).join(' — ');
      steps.append(item);
    }

    panel.append(subheading, steps);
  }

  panel.hidden = false;
}

function render() {
  const language = locale.value;
  const labels = messages[language];
  document.documentElement.lang = language;

  for (const element of document.querySelectorAll('[data-text]')) {
    element.textContent = labels[element.dataset.text];
  }

  retry.hidden = loadState !== 'error';

  if (loadState === 'ready') {
    const matches = searchSchemes(schemes, query.value);
    status.textContent = matches.length ? labels.count(matches.length) : labels.empty;
    list.replaceChildren(...matches.map(scheme => schemeCard(scheme, language, labels)));
  } else {
    status.textContent = labels[loadState];
    list.replaceChildren();
  }

  renderEligibilityResult(feedback, getSelectedScheme());
  renderApplicationGuidance();
}

async function refresh() {
  loadState = 'loading';
  schemeSelect.disabled = true;
  checkButton.disabled = true;
  render();

  try {
    [schemes, fieldCatalog] = await Promise.all([
      loadSchemes(),
      loadFieldCatalog(),
    ]);
    loadState = 'ready';
  } catch {
    loadState = 'error';
  }

  renderSchemeOptions();
  renderEligibilityFields();
  render();
}

locale.addEventListener('change', () => {
  renderSchemeOptions();
  renderEligibilityFields();
  render();
});

query.addEventListener('input', render);
retry.addEventListener('click', refresh);

schemeSelect.addEventListener('change', () => {
  renderEligibilityFields();
  renderEligibilityResult(feedback, getSelectedScheme());
  renderApplicationGuidance();
});

fields.addEventListener('input', event => {
  const input = event.target;
  const field = fieldCatalog[input.name];
  if (!field) return;

  if (input.value === '' || !input.validity.valid) {
    delete profile[input.name];
  } else if (field.value_type === 'number') {
    profile[input.name] = input.valueAsNumber;
  } else if (field.value_type === 'boolean') {
    profile[input.name] = input.value === 'true';
  } else {
    profile[input.name] = input.value;
  }

  if (checkedProfile !== null) {
    checkedProfile = null;
    render();
  }
});

form.addEventListener('submit', event => {
  event.preventDefault();
  if (checkButton.disabled) return;

  checkedProfile = { ...profile };
  render();
});

form.addEventListener('reset', event => {
  event.preventDefault();
  profile = {};
  checkedProfile = null;
  renderEligibilityFields();
  render();
});

refresh();