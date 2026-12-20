import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import Tools, { type Inventory } from './Tools.svelte';

const inv: Inventory = {
  generatedAt: '2026-12-20T10:00:00.000Z',
  tools: [
    { id: 'CLAUDE_CODE', label: 'Claude Code', sources: [{ path: '~/.claude.json', what: 'MCP servers', found: true }, { path: 'P/.claude/settings.json', what: "The project's settings", found: false }] },
    { id: 'ANTIGRAVITY', label: 'Antigravity', sources: [{ path: '~/.gemini/antigravity-ide/mcp_config.json', what: 'Your MCP servers', found: true, problem: 'Could not read it: bad JSON' }] },
  ],
  mcpServers: [
    { tool: 'CLAUDE_CODE', name: 'supabase', scope: 'user', source: '~/.claude.json', transport: 'stdio', command: 'npx', args: ['-y', 'supabase-mcp', '--access-token', '••••'], envNames: [], headerNames: [], enabled: true },
    { tool: 'CLAUDE_CODE', name: 'shared', scope: 'project', source: 'P/.mcp.json', transport: 'http', url: 'http://127.0.0.1:8934/mcp', envNames: [], headerNames: ['Authorization'], enabled: null, note: 'Claude Code asks you before it uses a server from the project.' },
    { tool: 'ANTIGRAVITY', name: 'dart', scope: 'user', source: '~/.gemini/antigravity/mcp_config.json', transport: 'stdio', command: 'dart', args: ['mcp-server'], envNames: ['DART_HOME'], headerNames: [], enabled: false, alsoIn: ['~/.gemini/antigravity-ide/mcp_config.json'] },
  ],
  plugins: [{ tool: 'CLAUDE_CODE', id: 'helper@mkt', name: 'helper', description: 'Helps with things.', version: '1.0.0', marketplace: 'mkt', enabled: true, source: '~/.claude/plugins/helper', skills: 2, mcpServers: 1 }],
  skills: [
    ...Array.from({ length: 160 }, (_, i) => ({ tool: 'ANTIGRAVITY' as const, name: `skill-${String(i).padStart(3, '0')}`, description: i === 7 ? 'Draws diagrams' : 'Does a thing', scope: 'user' as const, sources: ['~/.gemini/antigravity/skills/x', '~/.gemini/antigravity-ide/skills/x'] })),
    { tool: 'CLAUDE_CODE', name: 'reviewer', description: 'Reviews code', scope: 'plugin', plugin: 'helper', sources: ['~/.claude/plugins/helper/skills/reviewer'] },
  ],
};

describe('Tools page', () => {
  it('shows each tool with its counts, and a tool\'s MCP servers with their state, scope and hidden secrets', async () => {
    render(Tools, { load: vi.fn().mockResolvedValue(inv) });
    const tab = await screen.findByRole('tab', { name: /Claude Code/ });
    expect(tab.textContent).toMatch(/2 MCP · 1 plugins · 1 skills/);
    expect(screen.getByRole('tab', { name: /Antigravity/ }).textContent).toMatch(/1 MCP · 0 plugins · 160 skills/);
    expect(screen.getByText('npx -y supabase-mcp --access-token ••••')).toBeTruthy();
    expect(screen.getByText('On')).toBeTruthy();
    expect(screen.getByText('Asks first')).toBeTruthy();
    expect(screen.getByText('Headers: Authorization')).toBeTruthy();
    expect(screen.getByText(/asks you before it uses/)).toBeTruthy();
  });

  it('switches tool and section, searches, and shows skills a page at a time', async () => {
    render(Tools, { load: vi.fn().mockResolvedValue(inv) });
    await fireEvent.click(await screen.findByRole('tab', { name: /Antigravity/ }));
    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.getByText(/Also in ~\/.gemini\/antigravity-ide/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /Skills \(160\)/ }));
    expect(screen.getAllByRole('listitem').filter((li) => li.textContent?.includes('skill-')).length).toBe(150);
    await fireEvent.click(screen.getByRole('button', { name: /Show more \(10 left\)/ }));
    expect(screen.getAllByRole('listitem').filter((li) => li.textContent?.includes('skill-')).length).toBe(160);
    await fireEvent.input(screen.getByPlaceholderText(/Search/), { target: { value: 'diagram' } });
    expect(screen.getByRole('button', { name: /Skills \(1\)/ })).toBeTruthy();
    expect(screen.getByText('skill-007')).toBeTruthy();
    expect(screen.getByText(/and 1 more/)).toBeTruthy();
  });

  it('lists plugins, and where the tool keeps its settings, with problems', async () => {
    render(Tools, { load: vi.fn().mockResolvedValue(inv) });
    await fireEvent.click(await screen.findByRole('button', { name: /Plugins \(1\)/ }));
    expect(screen.getByText('Helps with things.')).toBeTruthy();
    expect(screen.getByText(/2 skills · 1 MCP servers/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('tab', { name: /Antigravity/ }));
    expect(screen.getByText(/with problems/)).toBeTruthy();
    expect(screen.getByText('Could not read it: bad JSON')).toBeTruthy();
  });

  it('says so when the tools cannot be read, and reads again on request', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(inv);
    render(Tools, { load });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not read the tools: boom/);
    await fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: /Claude Code/ })).toBeTruthy());
    expect(load).toHaveBeenCalledTimes(2);
  });
});
