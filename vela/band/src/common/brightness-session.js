// Serialize system brightness calls. Cleanup uses API callbacks, never page timers.
'use strict'

function makeBrightnessSession(api) {
  let wanted = false
  let closed = false
  let token = 0
  let busy = false
  let original = null
  let boosted = false

  function call(method, args, done) {
    let completed = false
    const finish = (ok, result) => {
      if (completed) return
      completed = true
      done(ok, result)
    }
    try {
      api[method](Object.assign({}, args, {
        success: result => finish(true, result),
        fail: () => finish(false)
      }))
    } catch (e) {
      finish(false)
    }
  }

  function pump() {
    if (busy || !api) return
    if (original && (!wanted || closed)) {
      busy = true
      const saved = original
      // Always attempt mode restoration even if restoring the value fails.
      call('setValue', { value: saved.value }, valueOk => {
        call('setMode', { mode: saved.mode }, modeOk => {
          busy = false
          boosted = false
          if (valueOk && modeOk) {
            original = null
            pump()
          }
          // On failure retain the snapshot for another hide/destroy/request.
        })
      })
      return
    }
    if (!wanted || closed || boosted) return
    busy = true
    const session = token
    const alive = () => wanted && !closed && session === token
    const finish = () => { busy = false; pump() }
    const failed = () => {
      wanted = false
      token += 1
      finish()
    }
    const apply = () => {
      if (!alive()) { finish(); return }
      const setValue = () => {
        if (!alive()) { finish(); return }
        call('setValue', { value: 255 }, ok => {
          if (!ok) { failed(); return }
          boosted = true
          finish()
        })
      }
      if (original.mode === 1) {
        call('setMode', { mode: 0 }, ok => {
          if (!ok) { failed(); return }
          setValue()
        })
      } else {
        setValue()
      }
    }
    if (original) { apply(); return }
    call('getMode', {}, (ok, modeRes) => {
      if (!alive()) { finish(); return }
      if (!ok || !modeRes || (modeRes.mode !== 0 && modeRes.mode !== 1)) {
        failed(); return
      }
      call('getValue', {}, (valueOk, res) => {
        if (!alive()) { finish(); return }
        if (!valueOk || !res || typeof res.value !== 'number' ||
            !isFinite(res.value) || res.value < 0 || res.value > 255) {
          failed(); return
        }
        original = { mode: modeRes.mode, value: res.value }
        apply()
      })
    })
  }

  return {
    boost() {
      if (closed) return
      wanted = true
      token += 1
      pump()
    },
    restore() {
      wanted = false
      token += 1
      pump()
    },
    destroy() {
      closed = true
      wanted = false
      token += 1
      pump()
    }
  }
}

module.exports = { makeBrightnessSession }
