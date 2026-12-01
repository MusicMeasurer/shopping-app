// One-off bounded observation; exact application source, synthetic HTTP and Realtime.
// Kept outside the working branch and normal acceptance suite.
import { expect,test,type Page } from '@playwright/test'
import { UI_TIMEOUT } from '../test-timeouts'
const project = 'account-email-test.supabase.co'
const fixturePath = '/__account-email-fixture'
test.use({ serviceWorkers: 'block' })
const email = 'registration@example.test'
const password = 'Test8765'
const emailCode = '012345'
const accountId = '1fc6fe3b-1eab-456c-939f-3e2f0da33528'
const user = { id: accountId, email, aud: 'authenticated', role: 'authenticated',
  app_metadata: {}, user_metadata: {}, created_at: '2026-11-19T00:00:00Z' }
const token = (body: object) => Buffer.from(JSON.stringify(body)).toString('base64url')
const session = { access_token: token({ alg: 'HS256', typ: 'JWT' }) + '.' +
    token({ sub: accountId, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.test',
  refresh_token: 'test-refresh', expires_in: 3600, token_type: 'bearer', user }

async function mockCloud(page: Page, duplicate = false, deletion = { removed: false }) {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = []
  // Route fake Auth calls to a local endpoint before the browser does DNS.
  // WebKit can resolve a cross-origin hostname before Playwright intercepts it.
  await page.addInitScript(({ project, fixturePath }) => {
    const fetchFromBrowser = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
      if (url.hostname !== project) return fetchFromBrowser(input, init)
      const localUrl = window.location.origin + fixturePath + url.pathname + url.search
      return fetchFromBrowser(input instanceof Request ? new Request(localUrl, input) : localUrl, init)
    }
  }, { project, fixturePath })
  await page.route(`**${fixturePath}/**`, async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice(fixturePath.length)
    const method = request.method()
    const body = request.postDataJSON() ?? {}
    calls.push({ method, path, body })
    const respond = (json: object, status = 200) => route.fulfill({
      status, json, headers: { 'x-supabase-api-version': '2024-01-01' },
    })
    if (path === '/functions/v1/private-registration') {
      await respond({ result: body.action === 'request' ? 'accepted'
        : body.code === emailCode && !duplicate ? 'created' : 'invalid' })
    } else if (path === '/auth/v1/verify') {
      await (body.token === emailCode ? respond(session) : respond({ code: 'otp_expired', msg: 'Invalid code' }, 403))
    } else if (path === '/auth/v1/token') {
      if (body.password === 'invalid-password') {
        await respond({ code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400)
      } else if (body.password === 'simulate-network-error') {
        await route.abort('failed')
      } else {
        await respond(session)
      }
    } else if (path === '/auth/v1/user') {
      await respond(user)
    } else if (path === '/auth/v1/recover' || path === '/auth/v1/resend' || path === '/auth/v1/logout') {
      await respond({})
    } else if (path === '/rest/v1/rpc/account_deletion_installation_status') {
      await route.fulfill({ json: deletion.removed && body.p_account === accountId ? 'deleted' : 'active' })
    } else if (path === '/rest/v1/rpc/register_account_deletion_installation' || path === '/rest/v1/rpc/acknowledge_account_deletion_installation') {
      await route.fulfill({ json: true })
    } else if (path === '/rest/v1/rpc/request_account_deletion') {
      await respond({ status: 'requested', id: 'deletion-challenge', expiresAt: '2026-11-23T02:00:00Z' })
    } else if (path === '/rest/v1/rpc/confirm_account_deletion') {
      if (body.p_code !== emailCode) await route.fulfill({ json: 'invalid' })
      else {
        deletion.removed = true
        await route.abort('failed')
      }
    } else if (path === '/rest/v1/rpc/snapshot_e4_account_changes') {
      await respond({ code: 'PGRST202', message: 'Function not found' }, 404)
    } else if (path.startsWith('/rest/v1/')) {
      await respond([])
    } else {
      await respond({}, 404)
    }
  })
  return calls
}

const itemSyncList = '46000000-0000-4000-8000-000000000101'
const syncMilk = '46000000-0000-4000-8000-000000000201'
const syncBread = '46000000-0000-4000-8000-000000000202'
const syncCreated = '2026-11-27T03:00:00Z'
const syncSnapshot = {
  position: '3', lists: [{ id:itemSyncList, owner_id:accountId, name:'Проверка товаров',
    kind:'permanent', position:0, revision:2 }],
  items: [
    { id:syncMilk,list_id:itemSyncList,name:'Молоко',purchased:false,quantity:1,unit:'л',version:1,created_at:syncCreated },
    { id:syncBread,list_id:itemSyncList,name:'Хлеб',purchased:false,quantity:null,unit:null,version:1,created_at:syncCreated },
  ],
}

async function observe(page:Page,connected:boolean){
  const calls=await mockCloud(page)
  const timing:{method:string;t:number}[]=[]
  let joins=0
  await page.routeWebSocket('**/realtime/v1/websocket**',ws=>{
    ws.onMessage(message=>{
      try{
        const m=JSON.parse(String(message)),array=Array.isArray(m)
        const [joinRef,ref,topic,event]=array?m:[m.join_ref,m.ref,m.topic,m.event]
        if(event==='phx_join')joins++
        if(event==='phx_join'||event==='heartbeat'||event==='phx_leave'){
          const payload={status:event==='phx_join'&&!connected?'error':'ok',response:{}}
          ws.send(JSON.stringify(array?[joinRef,ref,topic,'phx_reply',payload]:{join_ref:joinRef,ref,topic,event:'phx_reply',payload}))
        }
      }catch{ /* no real server connection */ }
    })
  })
  await page.route(`**${fixturePath}/rest/v1/rpc/snapshot_e4_account_changes**`,route=>{
    timing.push({method:'snapshot',t:Date.now()})
    return route.fulfill({json:syncSnapshot})
  })
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes_v2**`,route=>{
    const body=route.request().postDataJSON()
    expect(body.p_after).toBe(syncSnapshot.position)
    timing.push({method:'pull',t:Date.now()})
    return route.fulfill({json:{head:syncSnapshot.position,through:syncSnapshot.position,events:[]}})
  })
  await page.route(`**${fixturePath}/rest/v1/rpc/capture_e4_list_origin_v2**`,route=>{
    expect(route.request().postDataJSON().p_list).toBe(itemSyncList)
    timing.push({method:'prime',t:Date.now()})
    return route.fulfill({json:{owner_id:accountId,list_id:itemSyncList,
      marker:'46000000-0000-4000-8000-000000000301',issued_at:new Date().toISOString(),
      snapshot:{name:syncSnapshot.lists[0].name,kind:'permanent',revision:2,items:syncSnapshot.items}}})
  })
  await page.goto('/shopping-app/')
  const profile=page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email',{exact:true}).fill(email)
  await page.getByLabel('Пароль',{exact:true}).fill(password)
  await page.getByRole('button',{name:'Войти',exact:true}).click()
  await page.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud')
  await page.getByRole('button',{name:'Проверка товаров',exact:true}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled({timeout:UI_TIMEOUT})
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  await expect.poll(()=>timing.filter(x=>x.method==='prime').length).toBeGreaterThan(0)
  await expect.poll(()=>joins).toBeGreaterThan(0)
  // Exclude initial auth, snapshot and prime; observe a settled visible workspace.
  await page.waitForTimeout(2000)
  const t0=Date.now(),before=timing.length,initial=timing.map(x=>x.method)
  const authBefore=calls.filter(x=>x.path==='/auth/v1/user').length
  await page.waitForTimeout(126000)
  const elapsed=Date.now()-t0,rows=timing.slice(before)
  const pulls=rows.filter(x=>x.method==='pull').map(x=>x.t-t0)
  console.log('IDLE_OBSERVATION '+JSON.stringify({connected,elapsed,initial,joins,pulls,
    other:rows.filter(x=>x.method!=='pull').map(x=>x.method),
    authRequests:calls.filter(x=>x.path==='/auth/v1/user').length-authBefore}))
  expect(rows.filter(x=>x.method!=='pull')).toEqual([])
  expect(pulls.length).toBe(connected?1:2)
  if(!connected)expect(pulls[1]-pulls[0]).toBeGreaterThanOrEqual(44000)
  expect(pulls[0]).toBeGreaterThan(connected?100000:30000)
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
}
test('bounded idle frequency: actual WebKit application with controlled transport',async({browser})=>{
  test.setTimeout(180000)
  const contexts=await Promise.all([browser.newContext({serviceWorkers:'block'}),browser.newContext({serviceWorkers:'block'})])
  try{await Promise.all(contexts.map(async(context,i)=>observe(await context.newPage(),i===1)))}
  finally{await Promise.all(contexts.map(context=>context.close()))}
})
