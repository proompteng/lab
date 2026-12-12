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

  // Only return a structural selector during an explicit selection. App
  // content, input values, class names and attributes stay inside the frame.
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
  window.addEventListener('message', (event) => {
    const data = event.data
    if (
      event.source !== window.parent ||
      event.origin !== desktopOrigin ||
      data?.channel !== channel ||
      data.sessionId !== sessionId
    )
      return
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
      const path = []
      for (
        let node = target(event.target);
        node && node !== document.body && path.length < 8;
        node = node.parentElement
      ) {
        const name = node.localName
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) break
        let position = 1
        for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
          if (prev.localName === name) position++
        }
        path.unshift(name + ':nth-of-type(' + position + ')')
      }
      finishSelection(path.join(' > '))
    },
    true,
  )

  const notify = (mode) => send({ type: 'navigation', mode, url: window.location.href })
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
  window.addEventListener('pageshow', () => notify('load'))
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
