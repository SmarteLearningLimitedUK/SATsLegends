// Appended to the local driver bundle and injected into the simulator's main WKWebView.
;(async function playInSimulator(game) {
  const native = window.webkit.messageHandlers.mathariaThrough
  const domInput = window.__mathariaDOMInput === true
  let gestures = 0
  let sequence = 0
  let ended = false
  async function send(event) {
    if (ended) throw new Error('Playthrough has already ended')
    const input = domInput ? { input: 'simulator-dom', gestures } : {}
    await native.postMessage(JSON.stringify({ ...event, ...input, id: game.id, sequence: ++sequence }))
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
  if (domInput) {
    // Layout-only fallback. Events remain untrusted. No solver state, React
    // handlers, timers, visibility or game progress are changed by this adapter.
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    const options = { bubbles: true, cancelable: true, composed: true }
    function hit(x, y) {
      point(x, y)
      const el = document.elementFromPoint(x, y)
      if (!el || el.closest(':disabled,[inert],[aria-disabled=true]')) {
        throw new Error('No enabled target at ' + x + ', ' + y)
      }
      return el
    }
    function touch(target, id, type, x, y) {
      const finger = { identifier: id, target, clientX: x, clientY: y, pageX: x + scrollX, pageY: y + scrollY }
      const list = item => ({
        touches: type === 'touchend' ? [] : [item],
        targetTouches: type === 'touchend' ? [] : [item],
        changedTouches: [item],
      })
      let event
      try {
        event = new TouchEvent(type, { ...options, ...list(new Touch(finger)) })
      } catch {
        // Some WebKit builds expose touch listeners without public constructors.
        event = Object.assign(new Event(type, options), list(finger))
      }
      return target.dispatchEvent(event)
    }
    function captureFor(target, id) {
      // Synthetic pointers have no OS capture record. Model only this pointer
      // on the hit path for the gesture and restore the original descriptors.
      let owner = target
      const undo = []
      const funcs = {
        setPointerCapture() { owner = this },
        hasPointerCapture() { return owner === this },
        releasePointerCapture() { if (owner === this) owner = null },
      }
      for (let el = target; el; el = el.parentElement) {
        for (const [name, fn] of Object.entries(funcs)) {
          const original = el[name]
          const descriptor = Object.getOwnPropertyDescriptor(el, name)
          Object.defineProperty(el, name, { configurable: true, value(pointerId) {
            return (pointerId === id ? fn : original).call(this, pointerId)
          } })
          undo.push(() => {
            if (descriptor) Object.defineProperty(el, name, descriptor)
            else delete el[name]
          })
        }
      }
      return {
        current: () => owner?.isConnected ? owner : null,
        restore: () => undo.forEach(restore => restore()),
      }
    }
    async function gesture(x, y, endX = x, endY = y, seconds = 0.3, selectLabel) {
      const target = hit(x, y)
      point(endX, endY)
      const id = 1000000 + ++gestures
      const capture = captureFor(target, id)
      const drag = x !== endX || y !== endY
      function pointer(type, clientX, clientY) {
        const release = type === 'pointerup' || type === 'click'
        const el = capture.current() || hit(clientX, clientY)
        el.dispatchEvent(new PointerEvent(type, {
          ...options, pointerType: 'touch', pointerId: id, isPrimary: true, clientX, clientY,
          button: type === 'pointermove' ? -1 : 0, buttons: release ? 0 : 1, detail: type === 'click' ? 1 : 0,
        }))
      }
      try {
        const began = touch(target, id, 'touchstart', x, y)
        pointer('pointerdown', x, y)
        await wait(32)
        if (drag) {
          const start = performance.now()
          const duration = Math.max(16, seconds * 1000)
          let progress = 0
          while (progress < 1) {
            await wait(16)
            progress = Math.min(1, (performance.now() - start) / duration)
            const px = x + (endX - x) * progress, py = y + (endY - y) * progress
            pointer('pointermove', px, py)
            touch(target, id, 'touchmove', px, py)
          }
        }
        const release = capture.current() || document.elementFromPoint(endX, endY)
        if (!release) throw new Error('No pointer release target')
        pointer('pointerup', endX, endY)
        const endedTouch = touch(release, id, 'touchend', endX, endY)
        if (drag || !began || !endedTouch || !release.isConnected) return
        // Scripted pointer events do not perform WebKit's default field focus.
        // Multi-field number pads choose their destination in the focus listener.
        if (release.matches('input,textarea,select')) release.focus()
        if (target === release && target.matches('input[type=range]')) {
          // WebKit doesn't move the thumb for an untrusted pointer event.
          // Use the hit coordinate only. The input normalises to its own step.
          const {left,width} = target.getBoundingClientRect()
          const low = Number(target.min || '0'), high = Number(target.max || '100')
          const fraction = Math.min(1,Math.max(0,(x - left - 8) / Math.max(1,width - 16)))
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
          set.call(target,String(low + (high - low) * fraction))
          target.dispatchEvent(new Event('input',options))
          target.dispatchEvent(new Event('change',options))
          await wait(100)
        } else if (selectLabel !== undefined) {
          const select = target.closest('select')
          const option = select && Array.from(select.options).find(o => o.label === selectLabel && !o.matches(':disabled'))
          if (!option) throw new Error('No selectable option ' + selectLabel + ' at ' + x + ', ' + y)
          select.selectedIndex = option.index
          select.dispatchEvent(new Event('input', options))
          select.dispatchEvent(new Event('change', options))
        } else if (!release.closest(':disabled,[inert],[aria-disabled=true]')) {
          const start = release.closest('[data-dialog-primary]')
          pointer('click', x, y)
          // A fading briefing can briefly remain mounted after dismissal. Let
          // it leave before the solver looks for the next enabled dialog.
          if (start) {
            const deadline = Date.now() + 8500
            while (start.isConnected && Date.now() < deadline) await wait(110)
          }
        }
      } finally {
        capture.restore()
      }
    }
    window.mathariaTouch = (x, y) => gesture(x, y)
    window.mathariaDrag = (x, y, endX, endY, seconds) => gesture(x, y, endX, endY, seconds)
    window.mathariaSelect = (x, y, label) => gesture(x, y, x, y, 0, label)
  }
  window.mathariaRecord = send
  try {
    const until = Date.now() + 130000
    while (location.pathname !== game.route && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    if (location.pathname !== game.route) throw new Error('Expected ' + game.route + ', got ' + location.pathname)
    // UIKit can briefly report a square viewport and an offscreen dialog
    // before WKWebView finishes applying landscape safe-area insets.
    let stable = 0, previous = ''
    while (Date.now() < until && stable < 4) {
      const dialog = document.querySelector('[role="dialog"] [data-dialog-primary]')
      const bounds = dialog?.getBoundingClientRect()
      const size = [innerWidth, innerHeight, bounds?.x, bounds?.y].join('/')
      const ready = document.querySelector('.screen-gameplay[data-active-game]') &&
        (innerWidth > innerHeight) === (game.orientation === 'landscape') &&
        !document.querySelector('[data-gameplay-orientation-gate]')?.getClientRects().length &&
        (!bounds || bounds.width===0 || (bounds.top>=0 && bounds.bottom<=innerHeight && bounds.right<=innerWidth && bounds.left>=0))
      stable = ready && previous === size ? stable + 1 : 0
      previous = size
      await new Promise(resolve=>setTimeout(resolve,180))
    }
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
