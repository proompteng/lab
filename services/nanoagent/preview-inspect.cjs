// Launched by inspect_app only. No browser profile, desktop bridge or user credentials.
const { chromium } = require(process.argv[1])
const options = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
const origin = 'http://127.0.0.1:' + options.port

async function inspect() {
  const browser = await chromium.launch({
    executablePath: process.argv[2],
    chromiumSandbox: true,
    headless: true,
    timeout: 12000,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  })
  try {
    const context = await browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: options.deviceScaleFactor,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
    })
    let blocked = 0
    let failed = 0
    const errors = []
    await context.routeWebSocket('**/*', (socket) => socket.close())
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        !['GET', 'HEAD'].includes(request.method()) ||
        url.pathname.startsWith('/_tengri/')
      ) {
        blocked++
        return route.abort()
      }
      // Do not let redirects escape the allowlist, even during navigation.
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 8000 })
        if (response.status() >= 300 && response.status() < 400) {
          blocked++
          return route.abort()
        }
        if (response.status() >= 400) failed++
        return route.fulfill({ response })
      } catch {
        failed++
        return route.abort()
      }
    })
    const page = await context.newPage()
    page.setDefaultTimeout(9000)
    page.on('pageerror', (error) => {
      if (errors.length < 5) errors.push(/^[A-Za-z]+Error$/.test(error.name) ? error.name : 'Error')
    })
    let consoleErrors = 0
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors++
    })
    const response = await page.goto(origin + options.path, { waitUntil: 'load', timeout: 15000 })
    if (!response?.ok() || new URL(page.url()).origin !== origin) return { error: 'the local page could not be loaded' }
    // A local app can mount well after load. Use the same CSS semantics as
    // the measurement below and keep zero matches useful for diagnostics.
    if (options.selector) {
      try {
        await page.waitForFunction(
          (selector) => {
            try {
              return Boolean(document.querySelector(selector)?.getClientRects().length)
            } catch {
              return true // Report invalid CSS during measurement.
            }
          },
          options.selector,
          { timeout: 3500 },
        )
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error
      }
      if (new URL(page.url()).origin !== origin) return { error: 'the local page could not be loaded' }
    }
    await page.evaluate(async (scrollY) => {
      await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1250))])
      if (scrollY) window.scrollTo({ top: scrollY, behavior: 'instant' })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, options.scrollY)
    const data = await page.evaluate(({ selector, x, y }) => {
      function path(element) {
        const parts = []
        for (let node = element; node && node !== document.body && parts.length < 8; node = node.parentElement) {
          const name = node.localName
          if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) break
          let n = 1
          for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling)
            if (prev.localName === name) n++
          parts.unshift(name + ':nth-of-type(' + n + ')')
        }
        return parts.join(' > ')
      }
      function describe(el) {
        const rect = el.getBoundingClientRect()
        const box = [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * 10) / 10)
        const tag = el.localName.slice(0, 40)
        const sensitive =
          el.closest('input,textarea,select,[contenteditable]') ||
          el.querySelector('input,textarea,select,[contenteditable]')
        const label = sensitive
          ? ''
          : (el.getAttribute('aria-label') || (el.matches('button,a,h1,h2,h3,h4,[role=button]') && el.innerText) || '')
              .trim()
              .slice(0, 80)
        return { tag, box, label }
      }
      let selected
      let matches = 0
      if (selector) {
        let elements
        try {
          elements = document.querySelectorAll(selector)
        } catch {
          return { error: 'invalid CSS selector' }
        }
        matches = elements.length
        selected = elements[0]
      }
      if (x !== null && y !== null) selected = document.elementFromPoint(x, y)
      let target
      if (selected) {
        const style = getComputedStyle(selected)
        target = {
          ...describe(selected),
          selector: path(selected),
          styles: Object.fromEntries(
            [
              'display',
              'position',
              'color',
              'backgroundColor',
              'backdropFilter',
              'boxShadow',
              'cursor',
              'fontFamily',
              'fontSize',
              'lineHeight',
              'padding',
              'textAlign',
              'alignItems',
              'justifyContent',
              'gap',
              'borderRadius',
              'overflow',
            ].map((name) => [name, style[name].slice(0, 90)]),
          ),
        }
        const before = getComputedStyle(selected, '::before')
        if (before.content !== 'none' && before.backdropFilter && before.backdropFilter !== 'none')
          target.styles.beforeBackdropFilter = before.backdropFilter.slice(0, 90)
        if (x === null) {
          selected.style?.setProperty('outline', '2px solid #2890fd', 'important')
          selected.style?.setProperty('outline-offset', '-2px', 'important')
        }
        if (selected instanceof HTMLCanvasElement && x !== null && y !== null) {
          const detail = { clientX: x, clientY: y, label: '' }
          selected.dispatchEvent(new CustomEvent('tengri:pick', { detail }))
          if (typeof detail.label === 'string' && detail.label) target.hit = detail.label.slice(0, 64)
        }
      }
      const visible = []
      for (const element of document.querySelectorAll(
        'h1,h2,h3,nav,button,[role=button],a[href],input,textarea,select,canvas,dialog,img',
      )) {
        const r = element.getBoundingClientRect()
        if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || r.left >= innerWidth || r.right < 0)
          continue
        visible.push(describe(element))
        if (visible.length === 36) break
      }
      return {
        viewport: [innerWidth, innerHeight],
        deviceScaleFactor: devicePixelRatio,
        scroll: [scrollX, scrollY],
        documentSize: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
        matches,
        target,
        visible,
      }
    }, options)
    if (data.error) return { error: data.error }
    const image = await page.screenshot({
      type: 'jpeg',
      quality: 83,
      timeout: 7000,
      mask: [page.locator('input,textarea,select,[contenteditable]')],
      maskColor: '#757575',
    })
    return { details: { ...data, errors, consoleErrors, blocked, failed }, image: image.toString('base64') }
  } finally {
    await browser.close()
  }
}
inspect()
  .catch((error) => ({
    error: error.name === 'TimeoutError' ? 'render timed out' : 'could not start the isolated browser or load the page',
  }))
  .then((result) => process.stdout.write(JSON.stringify(result)))
