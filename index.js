import { createBrowserService } from './browser.js'

export const inject = ['connection']

export function apply(ctx) {
  ctx.effect(() => {
    const relay = createBrowserService()
    // Connection checks Host, Origin, authentication and owner status before dispatch.
    const unregister = ctx.connection.fetch.register({
      path: '/api/local-host-browser', methods: ['POST'], requestBody: 'buffered',
      fetch: relay.fetch,
    })
    return () => { relay.dispose(); return unregister() }
  })
}
