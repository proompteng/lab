// Appended to the authenticated Chrome viewer module by the gateway. Use
// the same ordered keyboard stream as the viewer. No other frame may send
// input and the address never enters a ticket, log, or clipboard.
;(() => {
  const desktopOrigin = __TENGRI_DESKTOP_ORIGIN_JSON__
  let lastId
  window.addEventListener('message', (event) => {
    const message = event.data
    if (
      event.source !== parent ||
      event.origin !== desktopOrigin ||
      !message ||
      message.channel !== channel ||
      message.sessionId !== sessionId ||
      message.type !== 'open-url' ||
      typeof message.id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(message.id) ||
      message.id === lastId ||
      typeof message.url !== 'string' ||
      message.url.length > 4096 ||
      !/^[!-~]+$/.test(message.url)
    )
      return
    const url = URL.parse(message.url)
    if (!url || url.href !== message.url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
      return
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      /^\d+(\.\d+){3}$/.test(host) ||
      host.startsWith('[')
    )
      return
    if (closed || screen.dataset.connected !== 'true') return
    lastId = message.id
    rfb.sendKey(0xffe3, 'ControlLeft', true)
    rfb.sendKey(0x74, 'KeyT')
    rfb.sendKey(0xffe3, 'ControlLeft', false)
    for (const character of url.href) rfb.sendKey(character.charCodeAt(0))
    rfb.sendKey(0xff0d, 'Enter')
    parent.postMessage({ channel, sessionId, type: 'url-submitted', id: message.id }, desktopOrigin)
  })
})()
