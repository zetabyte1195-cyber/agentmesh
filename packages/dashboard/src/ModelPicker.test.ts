import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentCard from './AgentCard.svelte';
import ModelPicker, { forgetModelLists } from './ModelPicker.svelte';
import { fakeDaemon } from './testing';
import type { AgentSetting } from './types';

beforeEach(() => forgetModelLists());
afterEach(() => vi.unstubAllGlobals());

const claude: AgentSetting = { id: 'claude-1', platform: 'CLAUDE_CODE', model: null, subAgents: false, canChooseModel: true, canUseSubAgents: true };
const gemini: AgentSetting = { id: 'gemini-1', platform: 'ANTIGRAVITY', model: 'gemini-old', subAgents: false, canChooseModel: true, canUseSubAgents: false };
const MODELS = { models: [{ id: 'sonnet', label: 'Sonnet (the latest)' }, { id: 'opus', label: 'Opus (the latest)' }], note: 'These names always mean the latest of each.' };
const select = () => screen.getByLabelText(/Model for/) as HTMLSelectElement;

describe('choosing a model on the agent card', () => {
  it("shows the model now, or the tool's own default, without asking the tool", () => {
    const daemon = fakeDaemon({});
    render(ModelPicker, { setting: claude, onChanged: vi.fn() });
    expect(screen.getByText("the tool's own default")).toBeTruthy();
    expect(daemon.calls).toEqual([]);
  });

  it('offers the listed models and saves the one chosen, for the next run', async () => {
    const onChanged = vi.fn();
    const daemon = fakeDaemon({ '/api/models': MODELS, '/api/agents/settings': { id: 'claude-1', model: 'opus', subAgents: false } });
    render(ModelPicker, { setting: claude, onChanged });
    await fireEvent.click(screen.getByRole('button', { name: "Change claude-1's model" }));
    await waitFor(() => expect(select().disabled).toBe(false));
    expect([...select().options].map((o) => o.textContent)).toEqual(["The tool's own default", 'Sonnet (the latest) (sonnet)', 'Opus (the latest) (opus)', 'Other (type a name)…']);
    expect(screen.getByText(/always mean the latest/)).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    await fireEvent.change(select(), { target: { value: 'opus' } });
    await fireEvent.click(save);
    expect((await screen.findByRole('status')).textContent).toMatch(/applies from its next run/);
    expect(daemon.posts('/api/agents/settings')[0]!.body).toEqual({ agentId: 'claude-1', model: 'opus' });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('keeps a model that is set but not listed, takes a typed name, and goes back to the default', async () => {
    const daemon = fakeDaemon({ '/api/models': { models: [{ id: 'gemini-new', label: 'Gemini New' }], note: '' }, '/api/agents/settings': {} });
    render(ModelPicker, { setting: gemini, onChanged: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    await waitFor(() => expect(select().disabled).toBe(false));
    expect(select().value).toBe('gemini-old');
    await fireEvent.change(select(), { target: { value: '__other__' } });
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing typed yet
    await fireEvent.input(screen.getByLabelText('Model name'), { target: { value: ' gemini-x ' } });
    await fireEvent.click(save);
    await screen.findByRole('status');
    await fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    await fireEvent.change(select(), { target: { value: '' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(daemon.posts('/api/agents/settings')).toHaveLength(2));
    expect(daemon.posts('/api/agents/settings').map((c) => c.body)).toEqual([{ agentId: 'gemini-1', model: 'gemini-x' }, { agentId: 'gemini-1', model: null }]);
    expect(daemon.posts('/api/models')).toHaveLength(1); // the tool is asked once
  });

  it('says why a name was refused, and still lets one be typed when the list cannot be read', async () => {
    fakeDaemon({ '/api/models': { status: 500, body: { error: 'agy did not answer' } }, '/api/agents/settings': { status: 400, body: { error: '"a b" is not a model name.' } } });
    render(ModelPicker, { setting: claude, onChanged: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not read the list of models: agy did not answer/);
    await fireEvent.change(select(), { target: { value: '__other__' } });
    await fireEvent.input(screen.getByLabelText('Model name'), { target: { value: 'a b' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/is not a model name/));
  });

  it('asks for the list again after it could not be read', async () => {
    let fail = true;
    const daemon = fakeDaemon({ '/api/models': () => (fail ? { status: 500, body: { error: 'agy did not answer' } } : MODELS) });
    render(ModelPicker, { setting: claude, onChanged: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    await screen.findByRole('alert');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fail = false;
    await fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    await waitFor(() => expect([...select().options].some((o) => o.value === 'opus')).toBe(true));
    expect(daemon.posts('/api/models')).toHaveLength(2);
  });

  it('is on the agent card, and not there for a tool defined by hand', () => {
    fakeDaemon({});
    const agent = { id: 'claude-1', name: 'Claude', platform: 'CLAUDE_CODE', status: 'IDLE', currentTaskId: null, doing: null };
    const { unmount } = render(AgentCard, { agent, onStop: vi.fn(), setting: { ...claude, model: 'opus' } });
    expect(screen.getByText('opus')).toBeTruthy();
    unmount();
    render(AgentCard, { agent: { ...agent, id: 'fake-1', platform: 'FAKE' }, onStop: vi.fn(), setting: { ...claude, id: 'fake-1', platform: 'FAKE', canChooseModel: false } });
    expect(screen.queryByRole('button', { name: /Change/ })).toBeNull();
  });
});
