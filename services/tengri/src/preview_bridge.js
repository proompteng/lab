;(() => {
  const channel = 'tengri-preview-v1'
  const desktopOrigin = __TENGRI_DESKTOP_ORIGIN_JSON__
  const sessionId = window.location.hostname.match(/^tengri-([a-z0-9]{24})\./)?.[1]
  if (!sessionId || window.parent === window) return
  const send = (message) => window.parent.postMessage({ channel, sessionId, ...message }, desktopOrigin)
  if (document.querySelector('meta[name="tengri-app-unavailable"]')) {
    send({ type: 'unavailable' })
    return
  }

  // A missing local entry point can leave only unstyled HTML. Keep the
  // page interactive and report just the failure, never an asset URL.
  let missingAsset = false
  const local = (url) => url && URL.parse(url)?.origin === window.location.origin
  window.addEventListener(
    'error',
    (event) => {
      const node = event.target
      if (missingAsset || !event.isTrusted) return
      if (
        (node instanceof HTMLScriptElement && local(node.src)) ||
        (node instanceof HTMLLinkElement && node.relList.contains('stylesheet') && local(node.href))
      ) {
        missingAsset = true
        send({ type: 'missing-asset' })
      }
    },
    true,
  )
  // The bridge is injected at the end of the head. Blocking stylesheets
  // earlier in the head may already have failed before it ran.
  window.addEventListener(
    'load',
    () => {
      if (missingAsset) return
      for (const sheet of document.querySelectorAll('link[rel~="stylesheet"]')) {
        if (
          local(sheet.href) &&
          !sheet.sheet &&
          !sheet.disabled &&
          !sheet.media &&
          !sheet.relList.contains('alternate')
        ) {
          missingAsset = true
          send({ type: 'missing-asset' })
          break
        }
      }
    },
    { once: true },
  )

  // Quick selection attaches only a structural selector.
  let selection = ''
  let highlight = null
  const clearHighlight = () => {
    highlight?.remove()
    highlight = null
  }
  const finishSelection = (selector = '') => {
    clearHighlight()
    send({ type: 'selection', nonce: selection, selector })
    selection = ''
  }
  const target = (element) =>
    element instanceof Element ? (element.closest('button,a,select,textarea,[role="button"]') ?? element) : null
  const selectorFor = (element) => {
    const path = []
    for (let node = element; node && node !== document.body && path.length < 8; node = node.parentElement) {
      const name = node.localName
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) break
      let position = 1
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === name) position++
      }
      path.unshift(name + ':nth-of-type(' + position + ')')
    }
    return path.join(' > ')
  }

  // Comment mode runs in the trusted desktop. Hover returns geometry only.
  // Never send field values, document text, URLs, IDs or class names.
  const locate = (data) => {
    const { x, y, nonce } = data
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return
    const element = target(document.elementFromPoint(x, y))
    if (!element) return
    const bounds = element.getBoundingClientRect()
    const rect = [bounds.left, bounds.top, bounds.width, bounds.height].map(Math.round)
    if (!data.details) {
      send({ type: 'location', nonce, rect })
      return
    }
    let label = ''
    if (element instanceof HTMLCanvasElement) {
      // Opt-in picking for WebGL, diagrams and other non-DOM surfaces.
      const detail = { clientX: x, clientY: y, label: '' }
      element.dispatchEvent(new CustomEvent('tengri:pick', { detail }))
      if (typeof detail.label === 'string') label = detail.label.slice(0, 64)
    } else if (
      element.matches('button,a,h1,h2,h3,h4,h5,h6,[role="button"]') &&
      !element.closest('[contenteditable]') &&
      !element.querySelector('input,textarea,select,[contenteditable]')
    ) {
      label = (element.getAttribute('aria-label') || element.innerText || '').trim().slice(0, 64)
    }
    send({
      type: 'location',
      nonce,
      rect,
      selector: selectorFor(element),
      label,
      scroll: [Math.round(scrollX), Math.round(scrollY)],
    })
  }
  // Use only same-origin entries in this frame. Never traverse the outer
  // desktop's joint history or revisit a gateway bootstrap.
  function adjacent(step) {
    const nav = window.navigation
    if (!nav?.currentEntry) return null
    const entry = nav.entries()[nav.currentEntry.index + step]
    if (!entry?.url) return null
    const url = new URL(entry.url)
    return url.origin === location.origin && !url.pathname.startsWith('/_tengri/') ? entry : null
  }
  window.addEventListener('message', (event) => {
    const data = event.data
    if (
      event.source !== window.parent ||
      event.origin !== desktopOrigin ||
      data?.channel !== channel ||
      data.sessionId !== sessionId
    )
      return
    if (data.type === 'traverse' && (data.step === -1 || data.step === 1)) {
      const entry = adjacent(data.step)
      if (entry) {
        const traversal = window.navigation.traverseTo(entry.key)
        traversal.committed.catch(() => notify('cancel'))
        traversal.finished.catch(() => notify('cancel'))
      }
      return
    }
    if (data.type === 'locate' && typeof data.nonce === 'string') {
      locate(data)
      return
    }
    if (data.type === 'inspect' && typeof data.nonce === 'string') {
      clearHighlight()
      selection = data.nonce
    }
  })
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!selection || !event.isTrusted) return
      const element = target(event.target)
      if (!element) return
      const bounds = element.getBoundingClientRect()
      if (!highlight) {
        highlight = document.createElement('div')
        highlight.setAttribute('aria-hidden', 'true')
        Object.assign(highlight.style, {
          position: 'fixed',
          pointerEvents: 'none',
          zIndex: '2147483647',
          borderRadius: '3px',
          boxShadow: 'inset 0 0 0 2px #3894ff',
          background: 'rgba(56,148,255,0.12)',
        })
        document.documentElement.appendChild(highlight)
      }
      Object.assign(highlight.style, {
        top: bounds.top + 'px',
        left: bounds.left + 'px',
        width: bounds.width + 'px',
        height: bounds.height + 'px',
      })
    },
    true,
  )
  window.addEventListener('scroll', clearHighlight, true)
  window.addEventListener('mouseout', (event) => {
    if (!event.relatedTarget) clearHighlight()
  })
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isTrusted) return
      send({ type: 'focus' })
      send({ type: 'activity' })
      if (selection) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    },
    true,
  )
  window.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted) return
      send({ type: 'activity' })
      if (!selection) return
      event.preventDefault()
      event.stopImmediatePropagation()
      finishSelection(selectorFor(target(event.target)))
    },
    true,
  )

  const notify = (mode) =>
    send({
      type: 'navigation',
      mode,
      missingAsset,
      url: window.location.href,
      canGoBack: Boolean(adjacent(-1)),
      canGoForward: Boolean(adjacent(1)),
    })
  for (const [method, mode] of [
    ['pushState', 'push'],
    ['replaceState', 'replace'],
  ]) {
    const original = window.history[method]
    window.history[method] = function (...args) {
      const result = Reflect.apply(original, this, args)
      queueMicrotask(() => notify(mode))
      return result
    }
  }
  // The document can be interactive while images or other assets are still
  // loading. Only a back/forward cache restore skips DOMContentLoaded.
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () => notify('load'), { once: true })
  else notify('load')
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) notify('load')
  })
  window.addEventListener('popstate', () => notify('load'))
  window.addEventListener('hashchange', () => notify('load'))
  window.addEventListener(
    'keydown',
    (event) => {
      if (!event.isTrusted) return
      if (!event.repeat) send({ type: 'activity' })
      if (selection && event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        finishSelection()
        return
      }
      const key = event.key.toLowerCase()
      if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || !['l', 'r', 'w'].includes(key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      send({ type: 'shortcut', key })
    },
    true,
  )
})()
