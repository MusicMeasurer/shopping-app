import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import nodemailer from 'npm:nodemailer@10.6.1'

interface MailJob {
  id: string
  kind: 'code' | 'reminder'
  email: string
  code: string | null
}

async function equalSecrets(candidate: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const hashes = await Promise.all([candidate, expected].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))))
  const [left, right] = hashes.map(hash => new Uint8Array(hash))
  let difference = 0
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i]
  return difference === 0
}

Deno.serve(async request => {
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  const cronKey = Deno.env.get('ACCOUNT_DELETION_WORKER_KEY')
  if (!cronKey || cronKey.length < 32 ||
      !await equalSecrets(request.headers.get('authorization') ?? '', 'Bearer ' + cronKey))
    return new Response(null, { status: 401 })

  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) return new Response(null, { status: 503 })
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error } = await client.rpc('process_account_deletions')
  if (error) return new Response(null, { status: 503 })

  const sender = Deno.env.get('ACCOUNT_DELETION_SMTP_USER')
  const password = Deno.env.get('ACCOUNT_DELETION_SMTP_APP_PASSWORD')
  if (!sender || !password) return new Response(null, { status: 503 })
  const smtp = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: sender, pass: password },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
  })
  const lease = crypto.randomUUID()
  const { data, error: claimError } = await client.rpc('claim_account_deletion_mail', { p_lease: lease })
  if (claimError || !Array.isArray(data)) return new Response(null, { status: 503 })

  // Claim without holding a database transaction across SMTP. The plaintext
  // registration code exists only in this delivery attempt.
  async function sendRegistrationMail() {
    const { data: job, error } = await client.rpc('claim_private_registration_mail')
    if (error) throw new Error('Registration mail claim failed')
    if (!job) return
    const text = job.kind === 'code'
      ? 'Код подтверждения регистрации ShoppingApp: ' + job.code + '. Введите его в приложении.'
      : job.kind === 'existing'
        ? 'Аккаунт ShoppingApp уже зарегистрирован. Если забыли пароль, воспользуйтесь восстановлением в приложении. Вводить код не требуется.'
        : 'Регистрация ShoppingApp временно недоступна. Повторная регистрация возможна через 24 часа после завершения удаления предыдущего аккаунта. Вводить код не требуется.'
    await smtp.sendMail({
      from: { name: 'ShoppingApp', address: sender },
      to: job.email,
      subject: 'Запрос регистрации ShoppingApp',
      text: text + ' Если вы не запрашивали регистрацию, действий не требуется.',
    })
  }
  const registrationDelivery = Deno.env.get('PRIVATE_REGISTRATION_TRUST_PROXY') === 'true'
    ? Promise.allSettled(Array.from({ length: 4 }, () => sendRegistrationMail()))
    : Promise.resolve([])

  // Old DBs may still return reminder jobs until the reviewed cutover.
  // Never send them. Registration and deletion codes keep their old path.
  const deliveries = await Promise.allSettled((data as MailJob[]).filter(job => job.kind === 'code').map(async job => {
    if (typeof job.code !== 'string' || !/^\d{6}$/.test(job.code)) throw new Error('Invalid deletion code mail')
    await smtp.sendMail({
      from: { name: 'ShoppingApp', address: sender },
      to: job.email,
      messageId: '<shoppingapp-deletion-' + job.id + '@gmail.com>',
      subject: 'Код удаления аккаунта ShoppingApp',
      text: 'Код подтверждения удаления аккаунта: ' + job.code + '. Он действует 10 минут. Если вы не запрашивали удаление, проигнорируйте письмо.',
    })
    const result = await client.rpc('complete_account_deletion_mail', { p_job: job.id, p_lease: lease })
    if (result.error) throw new Error('Mail acknowledgment failed')
  }))
  const outcomes = deliveries.concat(await registrationDelivery)
  return new Response(null, { status: outcomes.some(outcome => outcome.status === 'rejected') ? 503 : 204 })
})
