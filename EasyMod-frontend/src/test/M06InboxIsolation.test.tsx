import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import UnifiedInbox from '@/app/components/UnifiedInbox'
import { apiClient } from '@/api'
import { regenerateAiDraft } from '@/api/domains/conversation'
import { toast } from 'sonner'

/**
 * M06 R7 — inbox request-generation isolation:
 * a regenerate/approval that resolves AFTER the merchant switched thread or
 * shop must never write into the new scope; a 409 DRAFT_SUPERSEDED send
 * failure must refresh exactly the affected thread + list.
 */

const routerState = vi.hoisted(() => ({
  location: { pathname: '/', search: '', hash: '', state: null },
  navigate: vi.fn(),
}))

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  const React = await import('react')
  return {
    ...actual,
    useLocation: () => routerState.location,
    useNavigate: () => routerState.navigate,
    useParams: () => ({}),
    Link: ({ to, children, ...rest }: { to?: string; children?: import('react').ReactNode; [key: string]: unknown }) =>
      React.createElement(
        'a',
        { href: to ?? '#', ...rest } as import('react').AnchorHTMLAttributes<HTMLAnchorElement>,
        children,
      ),
  }
})

vi.mock('@/api', () => ({
  apiClient: {
    getShopAgents: vi.fn(),
    getConversations: vi.fn(),
    getMessages: vi.fn(),
    createMessage: vi.fn(),
    approveAiDraft: vi.fn(),
    dismissAiDraft: vi.fn(),
    markConversationRead: vi.fn(),
    updateConversation: vi.fn(),
    transcribeVoice: vi.fn(),
    getResponseTemplates: vi.fn(),
    createTemplate: vi.fn(),
    updateTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    createAuditLog: vi.fn(),
    getSubscription: vi.fn(),
  },
}))

vi.mock('@/api/domains/conversation', () => ({
  regenerateAiDraft: vi.fn(),
}))

const authMock = vi.hoisted(() => ({
  shopId: 'shop-a' as string | null,
  subscribers: [] as Array<(state: { currentShop: { id: string | null } }) => void>,
}))

vi.mock('@/app/lib/auth', () => ({
  authService: {
    getCurrentShopId: () => authMock.shopId,
    subscribe: (cb: (state: { currentShop: { id: string | null } }) => void) => {
      authMock.subscribers.push(cb)
      return () => {
        authMock.subscribers = authMock.subscribers.filter((s) => s !== cb)
      }
    },
  },
}))

const emitShopSwitch = (shopId: string | null) => {
  authMock.shopId = shopId
  for (const cb of [...authMock.subscribers]) cb({ currentShop: { id: shopId } })
}

vi.mock('@/app/lib/useSubscriptionFeatures', () => ({
  useSubscriptionFeatures: () => ({
    features: { image_understanding: true, advanced_ai: true, priority_support: true, custom_branding: false },
    planName: 'PRO',
    plan: null,
    loading: false,
  }),
}))

vi.mock('@/app/lib/useInboxSSE', () => ({ useInboxSSE: vi.fn() }))
vi.mock('@/api/domains/inbox', () => ({
  getInboxActions: vi.fn().mockResolvedValue({ featureDisabled: true }),
}))
vi.mock('@/api/domains/customer-intelligence', () => ({
  getPilotStatus: vi.fn(async () => ({ customer_intelligence: false, order_confidence_mode: 'off' })),
  getCustomer360: vi.fn(async () => { throw new Error('not mounted in this test') }),
}))
vi.mock('@/api/domains/order', () => ({ getOrders: vi.fn(async () => []) }))
vi.mock('@/api/domains/customer-crm', () => ({
  listCustomerNotes: vi.fn(async () => ({ data: [], total: 0 })),
  listCustomerTags: vi.fn(async () => ({ data: [] })),
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}))

const convA = {
  id: 'conv-a',
  customer_id: 'cust-a',
  customer: { id: 'cust-a', name: 'Alice' },
  channel: 'facebook' as const,
  status: 'active' as const,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
}
const convB = {
  ...convA,
  id: 'conv-b',
  customer_id: 'cust-b',
  customer: { id: 'cust-b', name: 'Bob' },
}

const customerMsg = (convId: string, id: string, content: string) => ({
  id,
  conversation_id: convId,
  content,
  sender: 'customer' as const,
  message_type: 'text' as const,
  created_at: new Date(Date.now() - 60_000).toISOString(),
  updated_at: new Date(Date.now() - 60_000).toISOString(),
})

const draftMsg = (convId: string, id: string, content: string) => ({
  id,
  conversation_id: convId,
  content,
  ai_suggestion: content,
  ai_confidence: 0.9,
  sender: 'ai' as const,
  message_type: 'text' as const,
  delivery_state: 'DRAFT_READY',
  metadata: {
    delivery_state: 'DRAFT_READY',
    delivered: false,
    held_reason: 'draft_mode',
    suggestion_visibility: 'VISIBLE_DRAFT_REVIEW',
  },
  created_at: new Date(Date.now() - 30_000).toISOString(),
  updated_at: new Date(Date.now() - 30_000).toISOString(),
})

const setInboxData = (messagesByConv: Record<string, unknown[]>) => {
  ;(apiClient.getConversations as any).mockResolvedValue({
    data: [convA, convB],
    ai_reply_mode: 'DRAFT',
    pagination: { page: 1, totalPages: 1 },
  })
  ;(apiClient.getMessages as any).mockImplementation((convId: string) =>
    Promise.resolve({
      messages: messagesByConv[convId] ?? [],
      pagination: { page: 1, totalPages: 1 },
    }))
}

beforeEach(() => {
  vi.clearAllMocks()
  authMock.shopId = 'shop-a'
  authMock.subscribers = []
  ;(apiClient.getResponseTemplates as any).mockResolvedValue([])
  ;(apiClient.getShopAgents as any).mockResolvedValue([])
  ;(apiClient.markConversationRead as any).mockResolvedValue({ ...convA, unreadCount: 0 })
  ;(apiClient.updateConversation as any).mockResolvedValue({ ...convA, status: 'active' })
})

describe('M06 R7 — regenerate resolution is scoped to its request generation', () => {
  it('a regenerate resolving after a thread switch never writes into the new thread', async () => {
    let resolveRegenerate!: (value: unknown) => void
    ;(regenerateAiDraft as any).mockImplementation(() => new Promise((resolve) => { resolveRegenerate = resolve }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question'), draftMsg('conv-b', 'db-1', 'Bob draft')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalledWith('conv-a', 'da-1'))

    // Switch threads while the regeneration is still in flight.
    fireEvent.click(screen.getAllByText('Bob')[0])
    await waitFor(() => expect(screen.getByText('Bob question')).toBeInTheDocument())

    await act(async () => {
      resolveRegenerate(draftMsg('conv-a', 'da-2', 'STALE-A-REGENERATED'))
    })

    expect(screen.queryByText(/STALE-A-REGENERATED/)).not.toBeInTheDocument()
    expect(screen.getByText(/Bob draft/)).toBeInTheDocument()
  })

  it('a regenerate resolving after a shop switch is dropped', async () => {
    let resolveRegenerate!: (value: unknown) => void
    ;(regenerateAiDraft as any).mockImplementation(() => new Promise((resolve) => { resolveRegenerate = resolve }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalled())

    await act(async () => {
      emitShopSwitch('shop-b')
    })

    await act(async () => {
      resolveRegenerate(draftMsg('conv-a', 'da-2', 'STALE-SHOP-REGENERATED'))
    })

    expect(screen.queryByText(/STALE-SHOP-REGENERATED/)).not.toBeInTheDocument()
  })

  it('a regenerate resolving in the SAME scope still lands (positive control)', async () => {
    ;(regenerateAiDraft as any).mockResolvedValue(draftMsg('conv-a', 'da-2', 'FRESH-A-REGENERATED'))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    expect(await screen.findByText(/FRESH-A-REGENERATED/)).toBeInTheDocument()
  })
})

describe('M06 R7 — 409 DRAFT_SUPERSEDED send failure recovery', () => {
  it('refreshes the affected thread and the conversation list on 409', async () => {
    ;(apiClient.approveAiDraft as any).mockRejectedValue({ status: 409, code: 'DRAFT_SUPERSEDED' })
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    const messagesCallsBefore = (apiClient.getMessages as any).mock.calls.length
    const conversationsCallsBefore = (apiClient.getConversations as any).mock.calls.length

    const sendDraft = await screen.findByTestId('inbox-send')
    await waitFor(() => expect(sendDraft).toBeEnabled())
    fireEvent.click(sendDraft)

    await waitFor(() => {
      expect((apiClient.getMessages as any).mock.calls.length).toBeGreaterThan(messagesCallsBefore)
      expect((apiClient.getConversations as any).mock.calls.length).toBeGreaterThan(conversationsCallsBefore)
    })
  })

  it('does NOT trigger the supersession refresh on an ordinary 500', async () => {
    ;(apiClient.approveAiDraft as any).mockRejectedValue({ status: 500, message: 'server error' })
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())

    const sendDraft = await screen.findByTestId('inbox-send')
    await waitFor(() => expect(sendDraft).toBeEnabled())
    fireEvent.click(sendDraft)
    await waitFor(() => expect(apiClient.approveAiDraft).toHaveBeenCalled())
    // Give any (incorrect) refresh a chance to fire, then assert it did not.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const messageCallsForConvA = (apiClient.getMessages as any).mock.calls
      .filter((call: unknown[]) => call[0] === 'conv-a').length
    expect(messageCallsForConvA).toBe(1)
  })

  it('the 409 recovery reload targets the originating thread (conv-a) specifically', async () => {
    ;(apiClient.approveAiDraft as any).mockRejectedValue({ status: 409, code: 'DRAFT_SUPERSEDED' })
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    const sendDraft = await screen.findByTestId('inbox-send')
    await waitFor(() => expect(sendDraft).toBeEnabled())
    fireEvent.click(sendDraft)

    await waitFor(() => {
      const convACalls = (apiClient.getMessages as any).mock.calls.filter((c: unknown[]) => c[0] === 'conv-a')
      expect(convACalls.length).toBeGreaterThan(1)
      expect(convACalls[convACalls.length - 1][0]).toBe('conv-a')
    })
  })
})

describe('M06 R7 — pending-action thread interleavings (review #9)', () => {
  it('a regenerate REJECTION after A→B does not toast into thread B', async () => {
    let rejectRegenerate!: (e: unknown) => void
    ;(regenerateAiDraft as any).mockImplementation(() => new Promise((_, rej) => { rejectRegenerate = rej }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalledWith('conv-a', 'da-1'))

    fireEvent.click(screen.getAllByText('Bob')[0])
    await waitFor(() => expect(screen.getByText('Bob question')).toBeInTheDocument())

    await act(async () => { rejectRegenerate(new Error('model unavailable')) })

    // The failure belongs to thread A; it must not surface a toast while B is open.
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByText(/STALE-A/)).not.toBeInTheDocument()
  })

  it('an approval 409 after A→B neither reloads B nor toasts into B', async () => {
    let rejectApprove!: (e: unknown) => void
    ;(apiClient.approveAiDraft as any).mockImplementation(() => new Promise((_, rej) => { rejectApprove = rej }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    const sendDraft = await screen.findByTestId('inbox-send')
    await waitFor(() => expect(sendDraft).toBeEnabled())
    fireEvent.click(sendDraft)
    await waitFor(() => expect(apiClient.approveAiDraft).toHaveBeenCalled())

    fireEvent.click(screen.getAllByText('Bob')[0])
    await waitFor(() => expect(screen.getByText('Bob question')).toBeInTheDocument())
    const convBCallsBefore = (apiClient.getMessages as any).mock.calls.filter((c: unknown[]) => c[0] === 'conv-b').length

    await act(async () => { rejectApprove({ status: 409, code: 'DRAFT_SUPERSEDED' }) })

    // The list projection refresh is always safe …
    await waitFor(() => expect(apiClient.getConversations).toHaveBeenCalled())
    // … but A's failure must not reload the innocent thread B, nor toast into it.
    const convBCallsAfter = (apiClient.getMessages as any).mock.calls.filter((c: unknown[]) => c[0] === 'conv-b').length
    expect(convBCallsAfter).toBe(convBCallsBefore)
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByText('Bob question')).toBeInTheDocument()
  })

  it('A→B→A while regenerate pending: the draft lands in A on return, never in B', async () => {
    let resolveRegenerate!: (v: unknown) => void
    ;(regenerateAiDraft as any).mockImplementation(() => new Promise((res) => { resolveRegenerate = res }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalledWith('conv-a', 'da-1'))

    fireEvent.click(screen.getAllByText('Bob')[0])
    await waitFor(() => expect(screen.getByText('Bob question')).toBeInTheDocument())
    expect(screen.queryByText(/FRESH-A/)).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByText('Alice')[0])
    await waitFor(() => expect(screen.getByText(/Alice draft/)).toBeInTheDocument())

    await act(async () => { resolveRegenerate(draftMsg('conv-a', 'da-2', 'FRESH-A-REGENERATED')) })

    // Back in scope (A) → the regenerate result lands in A.
    expect(await screen.findByText(/FRESH-A-REGENERATED/)).toBeInTheDocument()
  })

  it('busy flag is single-flight: B regenerate disabled while A in flight, cleared after finalize', async () => {
    let resolveRegenerate!: (v: unknown) => void
    ;(regenerateAiDraft as any).mockImplementation(() => new Promise((res) => { resolveRegenerate = res }))
    setInboxData({
      'conv-a': [customerMsg('conv-a', 'ca-1', 'Alice question'), draftMsg('conv-a', 'da-1', 'Alice draft')],
      'conv-b': [customerMsg('conv-b', 'cb-1', 'Bob question'), draftMsg('conv-b', 'db-1', 'Bob draft')],
    })

    render(<UnifiedInbox />)
    await waitFor(() => expect(screen.getByText('Alice question')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('regenerate-draft-button'))
    await waitFor(() => expect(regenerateAiDraft).toHaveBeenCalledWith('conv-a', 'da-1'))

    fireEvent.click(screen.getAllByText('Bob')[0])
    await waitFor(() => expect(screen.getByText('Bob question')).toBeInTheDocument())
    expect(await screen.findByTestId('regenerate-draft-button')).toBeDisabled()

    await act(async () => { resolveRegenerate(draftMsg('conv-a', 'da-2', 'FRESH-A-REGENERATED')) })

    // A's regenerate finalizes (dropped for B by the scope guard) → busy flag clears.
    await waitFor(() => expect(screen.getByTestId('regenerate-draft-button')).not.toBeDisabled())
  })
})