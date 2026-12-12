// Appended to the local driver bundle and injected into the simulator's main WKWebView.
;(async function playInSimulator(game) {
  const native = window.webkit.messageHandlers.mathariaThrough
  let sequence = 0
  let ended = false
  async function send(event) {
    if (ended) throw new Error('Playthrough has already ended')
    await native.postMessage(JSON.stringify({ ...event, id: game.id, sequence: ++sequence }))
    if (event.type === 'end') ended = true
  }
  // Normalise against the real WKWebView at the moment of interaction, after rotation.
  function point(x, y) {
    if (!(x >= 0 && x < innerWidth && y >= 0 && y < innerHeight)) {
      throw new Error('Off-screen native touch at ' + x + ', ' + y)
    }
    return { x: x / innerWidth, y: y / innerHeight }
  }
  window.mathariaTouch = async (x, y) => send({ type: 'tap', ...point(x, y) })
  window.mathariaDrag = async (x1, y1, x2, y2, seconds) => {
    const end = point(x2, y2)
    return send({ type: 'drag', ...point(x1, y1), x2: end.x, y2: end.y, seconds })
  }
  window.mathariaSelect = async (x, y, label) => send({ type: 'select', ...point(x, y), label })
  window.mathariaRecord = send
  try {
    const until = Date.now() + 45000
    while (location.pathname !== game.route && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    if (location.pathname !== game.route) throw new Error('Expected ' + game.route + ', got ' + location.pathname)
    await window.mathariaRun(game)
    if (!ended) throw new Error('Playthrough returned without an end event')
  } catch (error) {
    if (!ended) await send({
      type: 'end', outcome: 'error', completed: false, shot: true,
      error: String(error), result: '', route: location.pathname,
      viewport: { width: innerWidth, height: innerHeight },
    })
  }
})(window.__mathariaGame)
