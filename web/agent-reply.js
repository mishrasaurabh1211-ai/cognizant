function appendInline(parent, text) {
  const emphasis = /\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`/g;
  let offset = 0;

  for (const match of text.matchAll(emphasis)) {
    const element = document.createElement(match[1] ? 'strong' : match[2] ? 'em' : 'code');
    element.textContent = match[1] ?? match[2] ?? match[3];
    parent.append(text.slice(offset, match.index), element);
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}

function tableCells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/)
    .map(cell => cell.trim().replaceAll('\\|', '|'));
}

function appendRow(section, cells, header = false) {
  const row = section.insertRow();
  for (const text of cells) {
    const cell = document.createElement(header ? 'th' : 'td');
    if (header) cell.scope = 'col';
    appendInline(cell, text);
    row.append(cell);
  }
}

// Render common reply formatting with DOM nodes and text. Treat provider HTML as text.
export function renderAgentReply(text) {
  const reply = document.createDocumentFragment();
  const lines = text.split(/\r\n?|\n/);
  let paragraph;
  let list;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = /^(?:(\d+)[.)]|[-+*])\s+(.+)$/.exec(line);
    const cells = tableCells(line);
    const divider = tableCells(lines[index + 1] ?? '');

    if (cells.length > 1 && cells.length === divider.length &&
        divider.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const wrapper = document.createElement('div');
      wrapper.className = 'agent-reply-table';
      const table = document.createElement('table');
      appendRow(table.createTHead(), cells, true);
      const body = table.createTBody();

      index += 1;
      while (index + 1 < lines.length) {
        const row = tableCells(lines[index + 1]);
        if (row.length !== cells.length) break;
        appendRow(body, row);
        index += 1;
      }
      wrapper.append(table);
      reply.append(wrapper);
      paragraph = list = null;
    } else if (item) {
      const tag = item[1] ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = document.createElement(tag);
        if (item[1]) list.start = Number(item[1]);
        reply.append(list);
      }
      const entry = document.createElement('li');
      appendInline(entry, item[2]);
      list.append(entry);
      paragraph = null;
    } else if (!line || heading || /^-{3,}$/.test(line)) {
      if (heading) {
        const title = document.createElement('h3');
        appendInline(title, heading[1]);
        reply.append(title);
      } else if (line) {
        reply.append(document.createElement('hr'));
      }
      paragraph = list = null;
    } else {
      if (paragraph) {
        paragraph.append('\n');
      } else {
        paragraph = document.createElement('p');
        reply.append(paragraph);
      }
      appendInline(paragraph, line);
      list = null;
    }
  }
  return reply;
}
