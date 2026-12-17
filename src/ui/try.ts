import {
  BOARD_ID,
  boardExists,
  boardPath,
  createBoard,
  forgetBoard,
  mcpUrlFor,
  rememberBoard,
  rememberedBoard,
} from './boards';

const label = document.querySelector<HTMLElement>('[data-board-label]');
const button = document.querySelector<HTMLButtonElement>('[data-new-board]');
const dispatcherLinks = document.querySelectorAll<HTMLAnchorElement>('[data-dispatcher-link]');

function render(boardId: string): void {
  const url = mcpUrlFor(boardId);
  const page = boardPath(boardId);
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
  label?.replaceChildren(
    'Your board is ',
    Object.assign(document.createElement('code'), { textContent: boardId }),
    '. ',
    Object.assign(document.createElement('a'), { href: page, textContent: 'Open its dispatcher view' }),
    '.',
  );
}

function fail(message: string): void {
  label?.replaceChildren(message);
  for (const node of document.querySelectorAll<HTMLElement>('[data-snippet]')) node.textContent = '';
}

async function useNewBoard(): Promise<void> {
  label?.replaceChildren('Opening a board…');
  const created = await createBoard();
  if (!created.ok) return fail(created.message);
  history.replaceState(null, '', `?board=${created.id}`);
  render(created.id);
}

button?.addEventListener('click', () => void useNewBoard());

async function start(): Promise<void> {
  const requested = new URLSearchParams(location.search).get('board');
  const id = requested && BOARD_ID.test(requested) ? requested : rememberedBoard();
  if (id && (await boardExists(id))) {
    rememberBoard(id);
    return render(id);
  }
  if (id) forgetBoard(id);
  await useNewBoard();
}

void start();
