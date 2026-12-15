const label = document.querySelector<HTMLElement>('[data-board-label]');
const button = document.querySelector<HTMLButtonElement>('[data-new-board]');
const dispatcherLinks = document.querySelectorAll<HTMLAnchorElement>('[data-dispatcher-link]');

function render(boardId: string): void {
  const url = `${location.origin}${boardId === 'demo' ? '/mcp' : `/boards/${boardId}/mcp`}`;
  const page = boardId === 'demo' ? '/' : `/boards/${boardId}`;
  const snippets: Record<string, string> = {
    claude: `claude mcp add --transport http cad-mcp ${url} --header "X-Agent-Name: my-agent"`,
    json: JSON.stringify(
      { mcpServers: { 'cad-mcp': { type: 'http', url, headers: { 'X-Agent-Name': 'my-agent' } } } },
      null,
      2,
    ),
    curl: [
      `curl -s ${url} \\`,
      `  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \\`,
      `  -H 'mcp-protocol-version: 2025-06-18' -H 'x-agent-name: curl' \\`,
      `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_board","arguments":{}}}'`,
    ].join('\n'),
  };
  for (const node of document.querySelectorAll<HTMLElement>('[data-snippet]')) {
    node.textContent = snippets[node.dataset.snippet ?? ''] ?? '';
  }
  for (const link of dispatcherLinks) link.href = page;
  if (label) {
    label.replaceChildren(
      boardId === 'demo' ? 'Using the shared ' : 'Using private board ',
      Object.assign(document.createElement('code'), { textContent: boardId }),
      boardId === 'demo' ? ' board. ' : '. ',
      Object.assign(document.createElement('a'), { href: page, textContent: 'Open its dispatcher view' }),
      '.',
    );
  }
}

button?.addEventListener('click', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const id = `b-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  history.replaceState(null, '', `?board=${id}`);
  render(id);
});

const requested = new URLSearchParams(location.search).get('board');
render(requested && /^[a-z0-9][a-z0-9-]{0,39}$/.test(requested) ? requested : 'demo');
