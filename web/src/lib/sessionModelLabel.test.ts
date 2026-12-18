import { describe, expect, it } from 'vitest'
import { getSessionModelLabel } from './sessionModelLabel'

describe('getSessionModelLabel', () => {
    it('prefers the explicit session model', () => {
        expect(getSessionModelLabel({ model: 'gpt-5.4' })).toEqual({
            key: 'session.item.model',
            value: 'gpt-5.4'
        })
    })

    it('renders friendly labels for known Claude aliases', () => {
        expect(getSessionModelLabel({ model: 'opus' })).toEqual({
            key: 'session.item.model',
            value: 'Opus'
        })
    })

    it('falls back to observed runtime model when session model is absent or default/auto', () => {
        expect(getSessionModelLabel({}, 'claude-opus-4-6')).toEqual({
            key: 'session.item.model',
            value: 'claude-opus-4-6'
        })
        expect(getSessionModelLabel({ model: 'default' }, 'gpt-5.4')).toEqual({
            key: 'session.item.model',
            value: 'gpt-5.4'
        })
        expect(getSessionModelLabel({ model: 'auto' }, 'opus')).toEqual({
            key: 'session.item.model',
            value: 'Opus'
        })
    })

    it('returns null when no model is available', () => {
        expect(getSessionModelLabel({})).toBeNull()
    })
})
