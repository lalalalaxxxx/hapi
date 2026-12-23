import { afterEach, describe, expect, test, vi } from 'vitest';
import { getAgentAvailability } from '@/agent/agentAvailability';

const listCursorModelsMock = vi.hoisted(() => vi.fn());

vi.mock('@/agent/agentAvailability', () => ({
    getAgentAvailability: vi.fn(() => ({ agent: 'cursor', available: true }))
}));

vi.mock('./cursorModels', () => ({
    listCursorModels: listCursorModelsMock
}));

import { scheduleCursorModelsPrewarm } from './cursorModelsPrewarm';

afterEach(() => {
    vi.mocked(getAgentAvailability).mockReset();
    listCursorModelsMock.mockReset();
});

describe('scheduleCursorModelsPrewarm', () => {
    test('skips the startup probe when the Cursor CLI is missing', () => {
        vi.mocked(getAgentAvailability).mockReturnValueOnce({
            agent: 'cursor', available: false, reason: 'not_found'
        });
        listCursorModelsMock.mockResolvedValue({ success: false });

        scheduleCursorModelsPrewarm();

        expect(getAgentAvailability).toHaveBeenCalledWith('cursor');
        expect(listCursorModelsMock).not.toHaveBeenCalled();
    });

    test('starts a background listCursorModels call', async () => {
        listCursorModelsMock.mockResolvedValue({
            success: true,
            availableModels: [],
            currentModelId: null
        });

        scheduleCursorModelsPrewarm();

        await Promise.resolve();

        expect(listCursorModelsMock).toHaveBeenCalledTimes(1);
    });

    test('swallows listCursorModels failures', async () => {
        listCursorModelsMock.mockRejectedValue(new Error('agent missing'));

        scheduleCursorModelsPrewarm();

        await Promise.resolve();

        expect(listCursorModelsMock).toHaveBeenCalledTimes(1);
    });
});
