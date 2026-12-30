import { getLocalizedErrorMessage, getLocalizedPiiWarning, sanitizeText } from '../runtime/index.js';
import { renderAgentReply } from './agent-reply.js';
import { messages } from './i18n.js';

export function connectAgentPanel(runtime, revealEligibility) {
  const { agent, controller, schemeAdapter } = runtime;
  const panel = document.querySelector('#agent-panel');
  const settings = panel.querySelector('#agent-settings');
  const provider = panel.querySelector('#agent-provider');
  const key = panel.querySelector('#agent-key');
  const keyStatus = panel.querySelector('#agent-key-status');
  const chat = panel.querySelector('#agent-chat');
  const message = panel.querySelector('#agent-message');
  const send = chat.querySelector('[type="submit"]');
  const log = panel.querySelector('#agent-messages');
  const status = panel.querySelector('#agent-status');
  const conflicts = panel.querySelector('#agent-conflicts');
  const traces = panel.querySelector('#agent-traces');

  let language = controller.getState().uiLocale;
  let activeKey = '';
  let activeProvider = '';
  let sending = false;

  function updateKeyStatus() {
    const labels = messages[language];
    keyStatus.textContent = activeProvider
      ? labels.agentKeyReady(activeProvider)
      : labels.agentKeyMissing;
  }

  function renderTraces() {
    const labels = messages[language];
    const entries = agent.getTraces().slice(-10).reverse();
    traces.replaceChildren(...(entries.length ? entries : [null]).map(trace => {
      const item = document.createElement('li');
      item.textContent = trace ? [
        trace.turnId,
        labels.agentTraceStatuses[trace.status],
        trace.router,
        ...trace.toolsCalled,
        `${trace.durationMs} ms`,
      ].filter(Boolean).join(' · ') : labels.agentNoTraces;
      return item;
    }));
  }

  function renderConflicts(pending) {
    const labels = messages[language];
    const validator = schemeAdapter.getValidator();
    const format = value => typeof value === 'boolean'
      ? (value ? labels.agentYes : labels.agentNo)
      : String(value);

    conflicts.replaceChildren(...pending.map(conflict => {
      const group = document.createElement('div');
      group.className = 'agent-conflict';
      const description = document.createElement('p');
      const field = validator.getFieldLabel(conflict.field, language)?.text ?? conflict.field;
      description.textContent = labels.agentConflict(
        field, format(conflict.currentValue), format(conflict.proposedValue)
      );
      const actions = document.createElement('div');
      actions.className = 'eligibility-actions';

      for (const [decision, label] of [['accept', labels.agentAccept], ['reject', labels.agentReject]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click', () => {
          const result = controller.resolveProfileConflict(conflict.conflictId, decision);
          if (result.ok && decision === 'accept') revealEligibility();
          message.focus();
        });
        actions.append(button);
      }

      group.append(description, actions);
      return group;
    }));
  }

  function addMessage(speaker, text, locale, { assistant = false } = {}) {
    const line = document.createElement('div');
    line.className = 'agent-message';
    const author = document.createElement('strong');
    author.textContent = speaker;
    const content = document.createElement('div');
    content.className = 'agent-message-content';
    content.lang = locale;
    const safeText = sanitizeText(text);
    content.append(assistant ? renderAgentReply(safeText) : safeText);
    line.append(author, content);
    log.append(line);
    if (assistant) {
      if (log.scrollHeight > log.clientHeight) log.tabIndex = 0;
      const offset = line.getBoundingClientRect().top - log.getBoundingClientRect().top;
      // Start at the top of an unusually long answer so the opening stays visible.
      log.scrollTop = Math.min(log.scrollTop + offset, log.scrollHeight - log.clientHeight);
    }
  }

  function setSending(value) {
    sending = value;
    send.disabled = value;
    status.lang = language;
    status.textContent = value ? messages[language].agentWorking : '';
  }

  chat.addEventListener('submit', async event => {
    event.preventDefault();
    const text = message.value.trim();
    if (sending || !text) return;
    if (activeKey && text.includes(activeKey)) {
      status.lang = language;
      status.textContent = getLocalizedPiiWarning(language);
      message.value = '';
      return;
    }

    const generation = controller.getConversationGeneration();
    const isCurrent = () => generation === controller.getConversationGeneration();
    message.value = '';
    setSending(true);
    try {
      const turn = await agent.sendMessage(text);
      if (!isCurrent() || turn.stale) return;
      setSending(false);
      if (turn.ok) {
        addMessage(messages[language].agentYou, text, turn.replyLocale);
        addMessage('Haq Mera AI', turn.reply, turn.replyLocale, { assistant: true });
      } else {
        status.lang = turn.replyLocale;
        status.textContent = turn.reply;
      }
    } catch {
      if (!isCurrent()) return;
      setSending(false);
      status.textContent = getLocalizedErrorMessage('provider_error', language);
    }
  });

  settings.addEventListener('submit', event => {
    event.preventDefault();
    const apiKey = key.value.trim();
    if (!apiKey) return;

    runtime.configureLlm({ provider: provider.value, apiKey });
    activeKey = apiKey;
    activeProvider = provider.selectedOptions[0].text;
    key.value = '';
    controller.resetConversation();
    updateKeyStatus();
  });

  panel.querySelector('#agent-clear-key').addEventListener('click', () => {
    key.value = '';
    runtime.clearLlm();
    activeKey = '';
    activeProvider = '';
    controller.resetConversation();
    updateKeyStatus();
  });

  panel.querySelector('#agent-reset-chat').addEventListener('click', controller.resetConversation);
  panel.querySelector('#agent-reset-session').addEventListener('click', controller.resetSession);
  controller.onCancel(() => {
    log.replaceChildren();
    log.removeAttribute('tabindex');
    message.value = '';
    setSending(false);
    renderTraces();
  });
  controller.subscribe(state => {
    if (language !== state.uiLocale) {
      language = state.uiLocale;
      if (sending) setSending(true);
      updateKeyStatus();
      renderTraces();
    }
    renderConflicts(state.pendingConflicts);
  });
  agent.subscribeTraces(renderTraces);

  updateKeyStatus();
  renderTraces();
  panel.hidden = false;
}
