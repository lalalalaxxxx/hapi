import {
    AssistantRuntimeProvider,
    type ChatModelAdapter,
    useLocalRuntime,
} from '@assistant-ui/react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { HappyComposer } from './HappyComposer'

let mockIsTouch = false

vi.mock('@/components/AssistantChat/ComposerButtons', () => ({
    ComposerButtons: () => null,
    UnifiedButton: () => null,
    DictationButton: () => null,
    isComposerPrimaryFillHeight: () => true,
}))

vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        isTelegram: false,
        isTouch: mockIsTouch,
        haptic: {
            impact: () => {},
            notification: () => {},
            selection: () => {},
        },
    }),
}))
vi.mock('@/hooks/usePWAInstall', () => ({
    usePWAInstall: () => ({
        installState: 'idle',
        canInstall: false,
        canInstallIOS: false,
        isStandalone: false,
        isIOS: false,
        promptInstall: async () => false,
        dismissInstall: () => {},
    }),
}))

function ComposerHarness(props: {
    onRun?: (text: string) => void
    autocompleteSuggestions?: (query: string) => Promise<Array<{ key: string; text: string; label: string }>>
}) {
    const adapter: ChatModelAdapter = {
        async *run({ messages }) {
            const last = messages[messages.length - 1]
            const text = last?.content
                ?.map((part) => (part.type === 'text' ? part.text : ''))
                .join('') ?? ''
            props.onRun?.(text)
            yield { content: [] }
        },
    }
    const runtime = useLocalRuntime(adapter)
    return (
        <I18nProvider>
            <AssistantRuntimeProvider runtime={runtime}>
                <HappyComposer
                    active
                    autocompleteSuggestions={props.autocompleteSuggestions}
                />
            </AssistantRuntimeProvider>
        </I18nProvider>
    )
}

describe('HappyComposer mobile Pinyin IME behavior', () => {
    beforeEach(() => {
        localStorage.clear()
        mockIsTouch = false
    })

    it('uses a native textarea on touch devices, ignores IME keyCode 229 Enter, and sends cleanly after commit', async () => {
        mockIsTouch = true
        const onRun = vi.fn()
        render(<ComposerHarness onRun={onRun} />)

        expect(screen.queryByTestId('rich-composer-input')).not.toBeInTheDocument()
        const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
        expect(textarea.tagName).toBe('TEXTAREA')

        fireEvent.change(textarea, { target: { value: 'nihao', selectionStart: 5, selectionEnd: 5 } })

        // Android/mobile IME Enter confirmation often reports keyCode 229 with isComposing=false:
        // must NOT preventDefault and must NOT clear or submit the draft.
        const imeEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            keyCode: 229,
            bubbles: true,
            cancelable: true,
        })
        fireEvent(textarea, imeEnter)
        await Promise.resolve()
        expect(imeEnter.defaultPrevented).toBe(false)
        expect(textarea.value).toBe('nihao')
        expect(onRun).not.toHaveBeenCalled()

        // After committing the Chinese candidate, an ordinary Enter sends exactly once.
        fireEvent.change(textarea, { target: { value: '你好', selectionStart: 2, selectionEnd: 2 } })
        fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 13, isComposing: false })
        await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1))
        expect(onRun).toHaveBeenCalledWith('你好')
    })

    it('supports @ suggestion selection on touch devices using the native textarea path', async () => {
        mockIsTouch = true
        const originalScrollIntoView = Element.prototype.scrollIntoView
        Element.prototype.scrollIntoView = vi.fn()
        try {
            const suggestions = vi.fn(async () => [
                { key: 'session:s1', text: '[Other](/sessions/s1)', label: '@Other' }
            ])
            render(<ComposerHarness autocompleteSuggestions={suggestions} />)

            const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
            fireEvent.change(textarea, { target: { value: '@oth', selectionStart: 4, selectionEnd: 4 } })

            const option = await screen.findByText('@Other')
            fireEvent.click(option)

            await waitFor(() => expect(textarea.value).toContain('[Other](/sessions/s1)'))
        } finally {
            Element.prototype.scrollIntoView = originalScrollIntoView
        }
    })

    it('keeps RichComposerInput on fine-pointer desktop devices', () => {
        mockIsTouch = false
        render(<ComposerHarness />)

        expect(screen.getByTestId('rich-composer-input')).toBeInTheDocument()
    })
})
