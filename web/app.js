import { messages } from './i18n.js';
import { loadSchemes, searchSchemes } from './services/scheme-service.js';

const locale = document.querySelector('#locale');
const query = document.querySelector('#query');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
const list = document.querySelector('#schemes');
let schemes = [];
let loadState = 'loading';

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
refresh();
