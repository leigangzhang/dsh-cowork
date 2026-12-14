/**
 * Test-only Cordis plugin inserted by the plan E2E scenarios.
 *
 * It exposes one loopback route that calls the `coworkPlanRuntime` service the
 * plugin provides behind `Config.superAgent`, so the plan layer can be driven
 * without registering product tools or panel routes before L8/L10. It also
 * holds every host approval request pending: the approval-alert scenario needs
 * a real `approval/asked` event with no decision.
 */
const ROUTE_PATH = '/dsh-cowork/e2e-plan'

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? ''
  const host = String(request.headers?.host ?? '').split(':')[0]
  const loopbackAddress = /^(?:127\.|::1$|::ffff:127\.)/.test(address)
  return loopbackAddress && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]')
}

function runtimeAction(runtime, action, args) {
  switch (action) {
    case 'view':
      return runtime.view()
    case 'list-sessions':
      return runtime.listSessions()
    case 'import-plan':
      return runtime.importPlan({ draft: args.draft })
    case 'approve-plan':
      return runtime.approvePlan(args.planId)
    case 'run-round':
      return runtime.runRound()
    case 'report':
      return runtime.report(args.caller, args.report)
    case 'review':
      return runtime.recordReview(args.taskId, args.verdict, args.note)
    case 'merge':
      return runtime.merge(args.taskId)
    case 'tick':
      return runtime.tick(args.options ?? {})
    default:
      throw new Error(`unknown plan probe action: ${String(action)}`)
  }
}

async function answer(ctx, request, response, body) {
  if (!isLoopback(request)) {
    sendJson(response, 403, { ok: false, error: { message: 'loopback requests only' } })
    return
  }
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST')
    sendJson(response, 405, { ok: false, error: { message: 'method not allowed' } })
    return
  }
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    sendJson(response, 400, { ok: false, error: { message: 'body is not valid JSON' } })
    return
  }
  const runtime = ctx.get('coworkPlanRuntime')
  if (runtime === undefined) {
    sendJson(response, 503, { ok: false, error: { message: 'the plan runtime service is not mounted' } })
    return
  }
  try {
    const result = await runtimeAction(runtime, payload?.action, payload?.args ?? {})
    sendJson(response, 200, { ok: true, result })
  } catch (error) {
    sendJson(response, 500, {
      ok: false,
      error: {
        message: error instanceof Error ? error.message : String(error),
        code: error?.code ?? null,
      },
    })
  }
}

const plugin = {
  name: 'cowork-plan-e2e-probe',
  inject: ['webServer'],
  apply(ctx) {
  // A pending answerer keeps approval/asked open without touching the approval service.
  ctx.on('approval/request', () => new Promise(() => {}))
  const route = {
    kind: 'exact',
    path: ROUTE_PATH,
    handler(request, response) {
      const chunks = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', () => {
        void answer(ctx, request, response, Buffer.concat(chunks).toString('utf8'))
      })
    },
  }
  ctx.effect(() => ctx.webServer.register(route), 'cowork-plan-e2e-probe route')
}
}

export default plugin
