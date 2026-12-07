import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createOperationAdmission, verifiedAccountId, checkVerifiedAccountId, verifySessionUser } from './verified-account'

const id = '123e4567-e89b-42d3-a456-426614174000'
const other = '223e4567-e89b-42d3-a456-426614174001'

function clientWithUser(userId: string | null, getUserFails = false) {
  const getUser = vi.fn(async () => {
    if (getUserFails) throw new Error('offline')
    return { data: { user: userId ? { id: userId } : null }, error: null }
  })
  const client = {
    auth: {
      getSession: vi.fn(async () => ({
        data: { session: { user: { id }, access_token: 'token' } },
        error: null,
      })),
      getUser,
    },
  } as unknown as Pick<SupabaseClient, 'auth'>
  return { client, getUser }
}

describe('server-verified account identity', () => {
  it('accepts a matching server identity', async () => {
    const { client, getUser } = clientWithUser(id)
    expect(await verifiedAccountId(client)).toBe(id)
    expect(getUser).toHaveBeenCalledWith('token')
  })
  it('rejects a different user returned by the server', async () => {
    const { client } = clientWithUser(other)
    expect(await verifiedAccountId(client)).toBeNull()
  })
  it('fails closed if server identity cannot be checked', async () => {
    const { client } = clientWithUser(id, true)
    expect(await verifiedAccountId(client)).toBeNull()
  })
  it('does not request identity without a session', async () => {
    const { client, getUser } = clientWithUser(id)
    vi.spyOn(client.auth, 'getSession').mockResolvedValue({ data: { session: null }, error: null } as never)
    expect(await verifiedAccountId(client)).toBeNull()
    expect(getUser).not.toHaveBeenCalled()
  })
})


it('AR-6 applies one deadline to direct verification and retries without joining an expired proof',async()=>{
  vi.useFakeTimers()
  try{
    const {client,getUser}=clientWithUser(id)
    let finishRead!: (value:Awaited<ReturnType<typeof client.auth.getSession>>)=>void
    let finishProof!: (value:{data:{user:{id:string}|null};error:null})=>void
    vi.mocked(client.auth.getSession).mockImplementationOnce(()=>new Promise(resolve=>{finishRead=resolve}))
    getUser.mockImplementationOnce(()=>new Promise(resolve=>{finishProof=resolve}))
    const pending=expect(checkVerifiedAccountId(client)).rejects.toMatchObject({name:'TimeoutError'})
    await vi.advanceTimersByTimeAsync(12_000)
    finishRead({data:{session:{user:{id},access_token:'token'}},error:null} as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(getUser).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3_000)
    await pending
    await expect(checkVerifiedAccountId(client)).resolves.toBe(id)
    finishProof({data:{user:null},error:null})
    await vi.advanceTimersByTimeAsync(0)
    expect(getUser).toHaveBeenCalledTimes(2)
  }finally{vi.useRealTimers()}
})

it('AR-6 distinguishes revoked session from temporary transport error',async()=>{
  const {client,getUser}=clientWithUser(id)
  vi.mocked(client.auth.getSession).mockResolvedValueOnce({data:{session:null},error:{message:'unavailable',status:503}} as never)
  await expect(checkVerifiedAccountId(client)).rejects.toMatchObject({status:503})
  vi.mocked(client.auth.getSession).mockResolvedValueOnce({data:{session:null},error:{message:'revoked',code:'refresh_token_not_found'}} as never)
  await expect(checkVerifiedAccountId(client)).resolves.toBeNull()
  expect(getUser).not.toHaveBeenCalled()
})


it('AR-8.1 carries only the server-confirmed identity and email for the exact candidate', async () => {
  const {client} = clientWithUser(id)
  const getUser = vi.spyOn(client.auth,'getUser').mockResolvedValue({data:{user:{id,email:'verified@example.test'}},error:null} as never)
  const candidate = {user:{id,email:'untrusted-local@example.test'},access_token:'token'}
  const result = await verifySessionUser(client,candidate)
  expect(result).toEqual({id,email:'verified@example.test'})
  expect(getUser).toHaveBeenCalledExactlyOnceWith('token')
  getUser.mockResolvedValueOnce({data:{user:{id:other,email:'other@example.test'}},error:null} as never)
  expect(await verifySessionUser(client,candidate)).toBeNull()
})

it('AR-9.3 shares confirmation inside one operation, renews a fresh barrier and rejects token replacement', async () => {
  const {client,getUser} = clientWithUser(id)
  const candidate = {user:{id},access_token:'token',expires_at:Math.floor(Date.now()/1000)+3600}
  const read = vi.mocked(client.auth.getSession)
  read.mockResolvedValue({data:{session:candidate},error:null} as never)
  let active = true
  const admit = createOperationAdmission(client,id,candidate,()=>active)
  expect(await admit()).toBe(true)
  expect(await admit()).toBe(true)
  expect(getUser).toHaveBeenCalledOnce()
  expect(await admit(true)).toBe(true)
  expect(getUser).toHaveBeenCalledTimes(2)
  read.mockResolvedValue({data:{session:{...candidate,access_token:'replacement'}},error:null} as never)
  expect(await admit(true)).toBe(false)
  read.mockResolvedValue({data:{session:candidate},error:null} as never)
  active = false
  expect(await admit()).toBe(false)
  expect(getUser).toHaveBeenCalledTimes(2)
})
