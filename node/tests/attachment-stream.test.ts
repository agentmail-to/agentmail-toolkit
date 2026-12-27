import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMailClient } from 'agentmail'
import JSZip from 'jszip'

import { getAttachment } from '../src/functions.js'
import { attachmentResponse } from './fixtures.js'

const cap = Math.floor(5.95 * 1024 * 1024)
const attachment = attachmentResponse()
const client = { inboxes: { threads: { getAttachment: async () => attachment } } } as unknown as AgentMailClient
const download = () => getAttachment(client, { inboxId: 'i', threadId: 't', attachmentId: 'att_1' })

// No prefetch, so every pull corresponds to an application read.
function serve(chunks: Uint8Array[], init?: ResponseInit, cancel = vi.fn()) {
    let index = 0
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        if (index === chunks.length) controller.close()
        else controller.enqueue(chunks[index++])
    })
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
    vi.stubGlobal('fetch', async () => new Response(body, init))
    return { body, pull, cancel }
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('streaming attachment downloads', () => {
    it.each([undefined, '12'])('stops on the first byte over the cap with content-length %s', async (length) => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const bytes = new Uint8Array(cap)
        bytes.set(new TextEncoder().encode('%PDF'))
        const { body, pull, cancel } = serve([bytes, new Uint8Array(1), new Uint8Array(100)], { headers: length ? { 'content-length': length } : {} })
        expect(await download()).toEqual(attachment)
        expect(pull).toHaveBeenCalledTimes(2)
        expect(cancel).toHaveBeenCalledOnce()
        expect(body.locked).toBe(false)
    })

    it('stops as soon as a split signature rules out both formats', async () => {
        const { pull, cancel } = serve([new Uint8Array(0), new Uint8Array([0x50, 0x4b]), new Uint8Array([0, 0]), new Uint8Array(200)])
        expect(await download()).toEqual(attachment)
        expect(pull).toHaveBeenCalledTimes(3)
        expect(cancel).toHaveBeenCalledOnce()
    })

    it('extracts a DOCX exactly at the cap with a split signature', async () => {
        const zip = new JSZip()
        zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>hello</w:t></w:r></w:p></w:body></w:document>')
        zip.file('padding', new Uint8Array(0))
        const overhead = (await zip.generateAsync({ type: 'uint8array' })).length
        zip.file('padding', new Uint8Array(cap - overhead))
        const bytes = await zip.generateAsync({ type: 'uint8array' })
        expect(bytes.length).toBe(cap)
        const { body, cancel } = serve([bytes.slice(0, 1), bytes.slice(1, 3), bytes.slice(3, 512), bytes.slice(512)])
        expect(await download()).toMatchObject({ text: expect.stringContaining('hello') })
        expect(cancel).not.toHaveBeenCalled()
        expect(body.locked).toBe(false)
    })

    it.each([200, 503])('cancels unused HTTP %i bodies even if cleanup rejects', async (status) => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const cancel = vi.fn(async () => {
            throw new Error('cleanup')
        })
        const { pull } = serve([], { status, headers: { 'content-length': String(cap + 1) } }, cancel)
        if (status === 200) expect(await download()).toEqual(attachment)
        else await expect(download()).rejects.toThrow('HTTP 503')
        expect(pull).not.toHaveBeenCalled()
        expect(cancel).toHaveBeenCalledOnce()
    })

    it('propagates errors while reading a supported file and releases the lock', async () => {
        const body = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(new TextEncoder().encode('%PDF'))
            },
            pull(c) {
                c.error(new Error('connection lost'))
            },
        })
        vi.stubGlobal('fetch', async () => new Response(body))
        await expect(download()).rejects.toThrow('connection lost')
        expect(body.locked).toBe(false)
    })
})

it('does not wait for a slow cancellation to settle before returning metadata', async () => {
    const { body, cancel } = serve(
        [new Uint8Array(4)],
        {},
        vi.fn(() => new Promise<void>(() => {}))
    )
    expect(await download()).toEqual(attachment)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
})

it('returns metadata for an empty response without a body', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }))
    expect(await download()).toEqual(attachment)
})
